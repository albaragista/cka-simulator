#!/usr/bin/env bash
set -euo pipefail
umask 077

# Fail-closed AWS SSM Parameter Store -> tmpfs env renderer for CKA Simulator Production.
# Fetches SecureString/String parameters under /cka-simulator/production (--with-decryption,
# handling --next-token pagination), validates strict key/value hygiene without shell eval,
# verifies target directories are RAM-backed tmpfs, and atomically writes 0400 root:root
# env files under 0700 root:root directories. Zero secret values are ever printed.

TARGET="all"
AWS_REGION="${AWS_REGION:-ap-southeast-2}"
SSM_PATH="${SSM_PATH:-/cka-simulator/production}"
RUN_ROOT="${CKA_SSM_RUN_ROOT:-/run}"
AWS_BIN="${AWS_CLI_BIN:-aws}"

usage() {
  cat <<'EOF'
Usage: render-ssm-env.sh [--target cka-simulator|cka-alloy|all] [--region <region>] [--ssm-path <path>] [--run-root <dir>]
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ $# -ge 2 ]] || { echo "ERROR: --target requires a value" >&2; exit 2; }
      TARGET="$2"
      shift 2
      ;;
    --region)
      [[ $# -ge 2 ]] || { echo "ERROR: --region requires a value" >&2; exit 2; }
      AWS_REGION="$2"
      shift 2
      ;;
    --ssm-path)
      [[ $# -ge 2 ]] || { echo "ERROR: --ssm-path requires a value" >&2; exit 2; }
      SSM_PATH="$2"
      shift 2
      ;;
    --run-root)
      [[ $# -ge 2 ]] || { echo "ERROR: --run-root requires a value" >&2; exit 2; }
      RUN_ROOT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$TARGET" in
  cka-simulator|cka-alloy|all) ;;
  *)
    echo "ERROR: invalid --target '$TARGET' (expected cka-simulator, cka-alloy, or all)" >&2
    exit 2
    ;;
esac

if [[ ! "$AWS_REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]]; then
  echo "ERROR: invalid AWS region format: $AWS_REGION" >&2
  exit 2
fi

if [[ ! "$SSM_PATH" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "ERROR: invalid SSM path format: $SSM_PATH" >&2
  exit 2
fi

if [[ "$(id -u)" -ne 0 && "${CKA_SSM_ALLOW_NON_ROOT_TEST:-0}" != "1" ]]; then
  echo "ERROR: render-ssm-env.sh must run as root." >&2
  exit 1
fi

command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 is required." >&2; exit 1; }
command -v "$AWS_BIN" >/dev/null 2>&1 || { echo "ERROR: AWS CLI ('$AWS_BIN') is required." >&2; exit 1; }

detect_fstype() {
  local dir="$1"
  local fstype=""
  if command -v findmnt >/dev/null 2>&1; then
    fstype="$(findmnt -no FSTYPE --target "$dir" 2>/dev/null | head -n1 | tr -d '[:space:]')" || true
  fi
  if [[ -z "$fstype" ]]; then
    # GNU stat fallback (Linux); BSD stat rejects -c and returns non-zero.
    fstype="$(stat -f -c '%T' "$dir" 2>/dev/null | head -n1 | tr -d '[:space:]')" || true
  fi
  printf '%s' "$fstype"
}

prepare_and_verify_tmpfs_dir() {
  local dir="$1"
  local file="$2"

  if [[ ! -d "$RUN_ROOT" ]]; then
    echo "ERROR: run root directory does not exist: $RUN_ROOT" >&2
    exit 1
  fi
  if [[ -L "$dir" ]]; then
    echo "ERROR: refusing symlink target directory: $dir" >&2
    exit 1
  fi
  mkdir -p "$dir"
  if [[ -L "$dir" || ! -d "$dir" ]]; then
    echo "ERROR: target path is not a real directory: $dir" >&2
    exit 1
  fi
  if [[ -L "$file" ]]; then
    echo "ERROR: refusing symlink target file: $file" >&2
    exit 1
  fi

  chmod 0700 "$dir"
  if [[ "$(id -u)" -eq 0 ]]; then
    chown 0:0 "$dir"
  fi

  local fstype
  fstype="$(detect_fstype "$dir")"
  if [[ "$fstype" != "tmpfs" ]]; then
    echo "ERROR: refusing to write secrets to non-tmpfs directory '$dir' (detected fstype: '${fstype:-unknown}')" >&2
    exit 1
  fi
}

if [[ "$TARGET" == "cka-simulator" || "$TARGET" == "all" ]]; then
  prepare_and_verify_tmpfs_dir "${RUN_ROOT%/}/cka-simulator" "${RUN_ROOT%/}/cka-simulator/cka.env"
fi
if [[ "$TARGET" == "cka-alloy" || "$TARGET" == "all" ]]; then
  prepare_and_verify_tmpfs_dir "${RUN_ROOT%/}/cka-alloy" "${RUN_ROOT%/}/cka-alloy/alloy.env"
fi

exec python3 - "$TARGET" "$AWS_REGION" "$SSM_PATH" "$RUN_ROOT" "$AWS_BIN" <<'PY'
import json
import os
import re
import secrets
import stat
import subprocess
import sys

KEY_RE = re.compile(r"^[A-Z_][A-Z0-9_]*$")
SAFE_BARE_VAL_RE = re.compile(r"^[A-Za-z0-9_./:@,+=?-]+$")
SENSITIVE_KEY_RE = re.compile(
    r"(?:SECRET|TOKEN|KEY|PASSWORD|PASSPHRASE|HASH|DATABASE_URL|DSN)"
)

REQUIRED_CKA_SIMULATOR_KEYS = (
    "CKA_ALLOWED_ORIGINS",
    "CKA_AUTH_ALLOWED_EMAILS",
    "CKA_CALLBACK_SIGNING_SECRET",
    "CKA_DB_PATH",
    "CKA_ENVIRONMENT",
    "CKA_KUBECTL",
    "CKA_LOCKSCREEN_ENABLED",
    "CKA_LOCKSCREEN_PASSPHRASE_HASH",
    "CKA_LOCKSCREEN_SIGNING_SECRET",
    "CKA_PRODUCTION_BOUNDARY",
    "CKA_PUBLIC_MODE",
    "CKA_RUNNER_SIGNING_SECRET",
    "CKA_STORAGE_ADAPTER",
    "CKA_TOKEN_ENCRYPTION_KEY",
    "CKA_WORK_DIR",
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "GOOGLE_REDIRECT_URI",
    "HOST",
    "NEON_AUTH_BASE_URL",
    "NEON_DATABASE_URL_PRODUCTION",
    "NEON_AUTH_JWKS_URL",
    "NODE_ENV",
    "PORT",
    "RESEND_API_KEY",
    "RESEND_FROM_EMAIL",
)

PRODUCTION_SAFETY_INVARIANTS = (
    ("CKA_ENVIRONMENT", "production"),
    ("CKA_PRODUCTION_BOUNDARY", "true"),
    ("CKA_PUBLIC_MODE", "true"),
    ("CKA_STORAGE_ADAPTER", "neon"),
    ("NODE_ENV", "production"),
    ("CKA_LOCKSCREEN_ENABLED", "true"),
    ("HOST", "127.0.0.1"),
)

ALLOY_ONLY_KEYS = frozenset(
    {
        "GRAFANA_LOKI_URL",
        "GRAFANA_LOKI_USER",
        "GRAFANA_PROMETHEUS_URL",
        "GRAFANA_PROMETHEUS_USER",
        "GRAFANA_API_KEY",
    }
)

REQUIRED_ALLOY_KEYS = (
    "GRAFANA_LOKI_URL",
    "GRAFANA_LOKI_USER",
    "GRAFANA_PROMETHEUS_URL",
    "GRAFANA_PROMETHEUS_USER",
    "GRAFANA_API_KEY",
    "CKA_METRICS_BEARER_TOKEN",
)


def fail(msg: str) -> None:
    sys.stderr.write(f"ERROR: {msg}\n")
    sys.exit(1)


def sanitize_aws_error(stderr_bytes: bytes) -> str:
    """Extract only safe AWS error code without ever echoing parameter values."""
    text = stderr_bytes.decode("utf-8", errors="replace")
    match = re.search(r"\(([A-Za-z0-9_.-]+(?:Exception|Error|Denied))\)", text)
    if match:
        return match.group(1)
    return "SSMCommandFailed"


def fetch_ssm_parameters(aws_bin: str, region: str, ssm_path: str) -> dict[str, tuple[str, str]]:
    normalized_prefix = ssm_path.rstrip("/") + "/"
    params: dict[str, tuple[str, str]] = {}
    next_token: str | None = None
    seen_tokens: set[str] = set()
    page_count = 0

    while True:
        page_count += 1
        if page_count > 100:
            fail("exceeded maximum SSM pagination limit (100 pages)")

        cmd = [
            aws_bin,
            "ssm",
            "get-parameters-by-path",
            "--region",
            region,
            "--path",
            normalized_prefix,
            "--with-decryption",
            "--max-results",
            "10",
            "--output",
            "json",
        ]
        if next_token is not None:
            cmd.extend(["--next-token", next_token])

        proc = subprocess.run(cmd, capture_output=True, check=False)
        if proc.returncode != 0:
            err_code = sanitize_aws_error(proc.stderr)
            fail(
                f"aws ssm get-parameters-by-path failed on page {page_count} "
                f"(exit={proc.returncode}, code={err_code})"
            )

        try:
            payload = json.loads(proc.stdout.decode("utf-8"))
        except Exception:
            fail(f"failed to parse SSM JSON response on page {page_count}")

        if not isinstance(payload, dict) or not isinstance(payload.get("Parameters"), list):
            fail(f"unexpected SSM response shape on page {page_count}")

        for entry in payload["Parameters"]:
            if not isinstance(entry, dict):
                fail("malformed parameter entry in SSM response")
            name = entry.get("Name")
            value = entry.get("Value")
            ptype = entry.get("Type")

            if not isinstance(name, str) or not name.startswith(normalized_prefix):
                fail("SSM parameter path mismatch (outside expected prefix)")
            key = name[len(normalized_prefix) :]
            if "/" in key or not KEY_RE.fullmatch(key):
                fail(f"invalid SSM parameter key name: {key!r}")

            if key in params:
                fail(f"duplicate SSM parameter key returned: {key}")

            if ptype not in ("SecureString", "String"):
                fail(f"unsupported SSM parameter type '{ptype}' for key {key}")

            if SENSITIVE_KEY_RE.search(key) and ptype != "SecureString":
                fail(f"sensitive parameter {key} must be stored as SSM SecureString (got {ptype})")

            if not isinstance(value, str):
                fail(f"non-string SSM parameter value for key {key}")

            if "\r" in value or "\n" in value or "\x00" in value:
                fail(f"parameter {key} contains forbidden control character (CR/LF/NUL)")

            params[key] = (value, ptype)

        token = payload.get("NextToken")
        if token is None or token == "":
            break
        if not isinstance(token, str):
            fail("invalid NextToken type in SSM response")
        if token in seen_tokens:
            fail("detected duplicate NextToken loop in SSM pagination")
        seen_tokens.add(token)
        next_token = token

    return params


def format_systemd_env_line(key: str, value: str) -> str:
    # Already validated: key matches ^[A-Z_][A-Z0-9_]*$ and value has no CR/LF/NUL.
    if value == "":
        return f"{key}=\n"
    if SAFE_BARE_VAL_RE.fullmatch(value):
        return f"{key}={value}\n"
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'{key}="{escaped}"\n'


def write_env_atomic(target_dir: str, dest_file: str, kv_pairs: list[tuple[str, str]]) -> None:
    if os.path.islink(target_dir) or not os.path.isdir(target_dir):
        fail(f"target directory invalid before write: {target_dir}")
    if os.path.islink(dest_file):
        fail(f"refusing to overwrite symlink destination: {dest_file}")

    content = "".join(format_systemd_env_line(k, v) for k, v in kv_pairs).encode("utf-8")
    tmp_name = f".{os.path.basename(dest_file)}.tmp.{os.getpid()}.{secrets.token_hex(8)}"
    tmp_path = os.path.join(target_dir, tmp_name)
    is_root = os.geteuid() == 0

    fd = -1
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        fd = os.open(tmp_path, flags, 0o400)
        os.fchmod(fd, 0o400)
        if is_root:
            os.fchown(fd, 0, 0)
        view = memoryview(content)
        written = 0
        while written < len(view):
            n = os.write(fd, view[written:])
            if n <= 0:
                fail(f"short write while creating {dest_file}")
            written += n
        os.fsync(fd)
        os.close(fd)
        fd = -1

        os.replace(tmp_path, dest_file)
        st = os.lstat(dest_file)
        if not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o400:
            fail(f"post-write mode verification failed for {dest_file}")
        if is_root and (st.st_uid != 0 or st.st_gid != 0):
            fail(f"post-write ownership verification failed for {dest_file}")
    except SystemExit:
        raise
    except Exception as exc:
        fail(f"atomic write failed for {dest_file}: {type(exc).__name__}")
    finally:
        if fd != -1:
            try:
                os.close(fd)
            except OSError:
                pass
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def validate_required(params: dict[str, tuple[str, str]], required: tuple[str, ...], label: str) -> None:
    missing = [k for k in required if k not in params or params[k][0] == ""]
    if missing:
        fail(f"missing or empty required SSM parameters for {label}: {', '.join(missing)}")


def validate_production_invariants(params: dict[str, tuple[str, str]]) -> None:
    violations = [
        f"{key} (expected '{expected}')"
        for key, expected in PRODUCTION_SAFETY_INVARIANTS
        if params.get(key, ("", ""))[0] != expected
    ]
    if violations:
        fail(f"production safety invariant violation for cka-simulator: {', '.join(violations)}")


def main() -> None:
    target, region, ssm_path, run_root, aws_bin = sys.argv[1:6]
    params = fetch_ssm_parameters(aws_bin, region, ssm_path)
    if not params:
        fail(f"no SSM parameters returned under {ssm_path}")

    if target in ("cka-simulator", "all"):
        validate_required(params, REQUIRED_CKA_SIMULATOR_KEYS, "cka-simulator")
        validate_production_invariants(params)
        cka_pairs = sorted(
            (k, v) for k, (v, _) in params.items() if k not in ALLOY_ONLY_KEYS
        )
        cka_dir = os.path.join(run_root.rstrip("/"), "cka-simulator")
        cka_file = os.path.join(cka_dir, "cka.env")
        write_env_atomic(cka_dir, cka_file, cka_pairs)
        sys.stdout.write(
            f"Rendered {len(cka_pairs)} parameters to {cka_file} (tmpfs, mode 0400).\n"
        )

    if target in ("cka-alloy", "all"):
        validate_required(params, REQUIRED_ALLOY_KEYS, "cka-alloy")
        alloy_pairs = sorted(
            (k, params[k][0]) for k in REQUIRED_ALLOY_KEYS
        )
        alloy_dir = os.path.join(run_root.rstrip("/"), "cka-alloy")
        alloy_file = os.path.join(alloy_dir, "alloy.env")
        write_env_atomic(alloy_dir, alloy_file, alloy_pairs)
        sys.stdout.write(
            f"Rendered {len(alloy_pairs)} parameters to {alloy_file} (tmpfs, mode 0400).\n"
        )


if __name__ == "__main__":
    main()
PY
