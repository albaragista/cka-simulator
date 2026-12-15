# Hetzner Cloud Ubuntu 24.04 host

This is a reviewable host recipe; it does not create a Hetzner server, volume,
DNS record, certificate, or object-storage bucket. Start with a fresh Ubuntu
24.04 server and run `sudo ADMIN_CIDR=x.x.x.x/32 infra/hetzner/bootstrap-ubuntu.sh`.
Replace every `YOUR_HOSTNAME.example` placeholder before enabling Nginx.

The bootstrap installs Docker/Compose, kind, kubectl, Node.js 22, and creates
the unprivileged `cka` service account. The firewall defaults to deny inbound,
permits public TCP 80 and 443, and permits SSH only from `ADMIN_CIDR`; it does
not expose Docker 2375/2376 or Kubernetes control-plane ports. The API binds to
127.0.0.1 and Nginx is the HTTPS reverse proxy. The example environment enables
`CKA_PUBLIC_MODE=true` for this proxy deployment; it does not make the backend
publicly bindable. Enable the unit with:

```sh
sudo install -m 0644 infra/hetzner/cka-simulator.service /etc/systemd/system/
sudo install -m 0600 infra/hetzner/cka.env.example /etc/cka-simulator/cka.env
sudo systemctl daemon-reload && sudo systemctl enable --now cka-simulator
curl --fail https://YOUR_HOSTNAME.example/api/health
sudo systemctl is-active cka-simulator
```

Set all values in `cka.env` before starting. `GOOGLE_REDIRECT_URI` must exactly
match the Google OAuth web-client callback and `CKA_ALLOWED_ORIGINS` must contain
the HTTPS origin (no path). The host URL, Google client values, and email
allowlist values remain deployment inputs. Generate the token key with
`openssl rand -hex 32`. `CKA_AUTH_ALLOWED_EMAILS` is included for forward
configuration only: current auth code does not read or enforce it, so access is
not restricted by that variable today. Do not claim an email allowlist is active
until the application implements and tests it.

SQLite lives at `CKA_DB_PATH` and lab data at `CKA_WORK_DIR`, both on the
persistent host filesystem. Schedule `backup-sqlite.sh` from a protected root
timer and provide `BACKUP_OBJECT_URI`; it uses SQLite's online `.backup`, then
uploads the compressed copy to object storage. Configure object-storage
credentials via an instance role or secret store, never this repository. Test a
restore with `sqlite3 restored.db 'PRAGMA integrity_check;'` before relying on it.
Hetzner Volumes are intentionally excluded from server snapshots and backups;
back up their contents separately if one is attached.

Before handoff, run `nginx -t`, `bash -n infra/hetzner/bootstrap-ubuntu.sh`,
`bash -n infra/hetzner/backup-sqlite.sh`, and `systemd-analyze verify` on the
installed unit. No secrets belong in Git.

The bootstrap fails closed unless `NODE_SOURCE_SETUP_SHA256` is supplied for
the reviewed `NODE_SOURCE_SETUP_VERSION` script and `HELM_SHA256` is supplied
for the pinned `HELM_VERSION` tarball. Obtain both digests from vendor release
artifacts during review and pass them only through the protected invocation
environment; do not commit them or use floating installer scripts.

Backups are API-host-only: they cover the SQLite database on this host, not
frontend assets, DNS, TLS state, or lab-volume contents. Frontend hosting, DNS, TLS termination, and SPA
routing are separate deployment responsibilities and are not configured here.
Create the private backup bucket outside this repository with versioning,
default encryption, a retention lifecycle, and a deny-delete policy for the
backup identity. Grant that least-privilege identity only object put/get/list
on the backup prefix; keep bucket administration separate. The backup script
uploads a SHA-256 sidecar. A restore must download both objects, run
`sha256sum --check`, then run `sqlite3 restored.db 'PRAGMA integrity_check;'`.
Perform and record restore tests before production use and after retention or
key-policy changes. Credentials and `BACKUP_OBJECT_URI` belong in the
protected timer environment or instance role, never in Git.
