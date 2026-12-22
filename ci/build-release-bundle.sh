#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

# Builds a deterministic, platform-independent release bundle (.tar.gz) from the
# pinned GIT_COMMIT checkout (excluding .git, .env*, and node_modules so aarch64
# Jenkins builds deploy cleanly to x86_64 EC2) and emits the exact 2-key
# provenance JSON required by ci/deploy-ssm.sh (SSM-DEPLOY-04).

: "${GIT_COMMIT:?GIT_COMMIT is required}"
[[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo 'ERROR: GIT_COMMIT must be a 40-char lowercase hex SHA.' >&2; exit 2; }

REPO_ROOT="${RELEASE_REPO_ROOT:-$(pwd)}"
BUNDLE_OUT="${RELEASE_BUNDLE_FILE:-.ci/release-bundle.tar.gz}"
PROVENANCE_OUT="${ARTIFACT_PROVENANCE_FILE:-.ci/release-provenance.json}"
COMMIT_SHA_FILE="${COMMIT_SHA_FILE:-.ci/commit-sha.txt}"

command -v python3 >/dev/null 2>&1 || { echo 'ERROR: python3 is required.' >&2; exit 1; }

mkdir -p "$(dirname "$BUNDLE_OUT")" "$(dirname "$PROVENANCE_OUT")" "$(dirname "$COMMIT_SHA_FILE")"
printf '%s\n' "$GIT_COMMIT" > "$COMMIT_SHA_FILE"
chmod 0600 "$COMMIT_SHA_FILE"

python3 - "$REPO_ROOT" "$BUNDLE_OUT" "$PROVENANCE_OUT" "$COMMIT_SHA_FILE" "$GIT_COMMIT" <<'PY'
import gzip
import hashlib
import json
import os
import stat
import sys
import tarfile

repo_root, bundle_out, prov_out, commit_sha_file, git_commit = sys.argv[1:6]
repo_root = os.path.realpath(repo_root)

# Fail closed if any .env* file (other than .env.example) exists in repo root
for entry in os.listdir(repo_root):
    if entry.startswith(".env") and entry != ".env.example":
        sys.stderr.write(f"ERROR: Refusing to package workspace containing secret file '{entry}'.\n")
        sys.exit(1)

required_paths = [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "packages/backend",
    "apps/web/package.json",
    "apps/web/dist",
]
optional_paths = [
    "packages/content",
    "content",
    "vendor",
    "CHANGELOG.md",
    "udemy-cka.json",
]

for rel in required_paths:
    full = os.path.join(repo_root, rel)
    if not os.path.exists(full):
        sys.stderr.write(f"ERROR: Required runtime artifact path missing: {rel}\n")
        sys.exit(1)

# Collect deterministic sorted list of (arcname, fullpath) excluding .git, node_modules, .env*
collected = []

def should_skip_name(name):
    if name in (".git", ".gitmodules", "node_modules", ".DS_Store"):
        return True
    if name.startswith(".env") and name != ".env.example":
        return True
    return False

def add_path(rel_path):
    full = os.path.join(repo_root, rel_path)
    if not os.path.exists(full):
        return
    st = os.lstat(full)
    if stat.S_ISLNK(st.st_mode):
        sys.stderr.write(f"ERROR: Refusing symlink in release bundle: {rel_path}\n")
        sys.exit(1)
    if stat.S_ISREG(st.st_mode):
        collected.append((rel_path, full))
        return
    if stat.S_ISDIR(st.st_mode):
        for dirpath, dirnames, filenames in os.walk(full, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if not should_skip_name(d))
            for fname in sorted(filenames):
                if should_skip_name(fname):
                    continue
                fpath = os.path.join(dirpath, fname)
                fst = os.lstat(fpath)
                if stat.S_ISLNK(fst.st_mode):
                    # Skip nested symlinks (e.g., inside submodules) rather than shipping unsafe symlinks
                    continue
                if not stat.S_ISREG(fst.st_mode):
                    continue
                arc = os.path.relpath(fpath, repo_root).replace(os.sep, "/")
                collected.append((arc, fpath))

for rel in required_paths + optional_paths:
    add_path(rel)

# Embed .ci/commit-sha.txt explicitly
collected.append((".ci/commit-sha.txt", os.path.realpath(commit_sha_file)))

# Deduplicate & sort by arcname for deterministic SHA-256
seen = {}
for arc, fpath in collected:
    seen[arc] = fpath
ordered = sorted(seen.items(), key=lambda kv: kv[0])

tmp_bundle = f"{bundle_out}.tmp.{os.getpid()}"
with open(tmp_bundle, "wb") as raw_fh:
    with gzip.GzipFile(filename="", mode="wb", fileobj=raw_fh, mtime=0) as gz_fh:
        with tarfile.open(fileobj=gz_fh, mode="w", format=tarfile.PAX_FORMAT) as tf:
            for arc, fpath in ordered:
                st = os.stat(fpath)
                ti = tarfile.TarInfo(name=arc)
                ti.size = st.st_size
                ti.mtime = 0
                ti.uid = 0
                ti.gid = 0
                ti.uname = "root"
                ti.gname = "root"
                # Strip setuid/setgid/sticky bits; keep executable bit only where present
                ti.mode = 0o755 if (st.st_mode & 0o111) else 0o644
                with open(fpath, "rb") as src_fh:
                    tf.addfile(ti, src_fh)

os.chmod(tmp_bundle, 0o600)
os.replace(tmp_bundle, bundle_out)

h = hashlib.sha256()
with open(bundle_out, "rb") as fh:
    for chunk in iter(lambda: fh.read(65536), b""):
        h.update(chunk)
digest = f"sha256:{h.hexdigest()}"

tmp_prov = f"{prov_out}.tmp.{os.getpid()}"
prov_payload = {"artifactDigest": digest, "commitSha": git_commit}
with open(tmp_prov, "w", encoding="utf-8") as fh:
    fh.write(json.dumps(prov_payload, separators=(",", ":")) + "\n")
os.chmod(tmp_prov, 0o600)
os.replace(tmp_prov, prov_out)

print(f"Built immutable release bundle: {bundle_out} ({len(ordered)} files, {digest})")
PY
