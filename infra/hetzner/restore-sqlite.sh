#!/usr/bin/env bash
set -Eeuo pipefail
: "${BACKUP_OBJECT_URI:?Set BACKUP_OBJECT_URI (the s3://bucket/prefix containing backups)}"
: "${BACKUP_NAME:?Set BACKUP_NAME to the .db.gz object name}"
: "${RESTORE_DB_PATH:?Set RESTORE_DB_PATH to a new destination path}"
command -v aws >/dev/null || { echo 'aws CLI is required' >&2; exit 1; }
command -v sqlite3 >/dev/null || { echo 'sqlite3 is required' >&2; exit 1; }
tmpdir="$(mktemp -d)"; trap 'rm -rf "${tmpdir}"' EXIT
base="${BACKUP_OBJECT_URI%/}/${BACKUP_NAME}"
aws s3 cp "${base}" "${tmpdir}/backup.db.gz"
aws s3 cp "${base}.sha256" "${tmpdir}/backup.db.gz.sha256"
(cd "${tmpdir}" && sha256sum --check backup.db.gz.sha256)
gzip -dc "${tmpdir}/backup.db.gz" >"${tmpdir}/restored.db"
[[ ! -e "${RESTORE_DB_PATH}" ]] || { echo "refusing to overwrite ${RESTORE_DB_PATH}" >&2; exit 1; }
sqlite3 "${tmpdir}/restored.db" 'PRAGMA integrity_check;' | grep -Fx 'ok'
install -m 0600 "${tmpdir}/restored.db" "${RESTORE_DB_PATH}"
sqlite3 "${RESTORE_DB_PATH}" 'PRAGMA integrity_check;' | grep -Fx 'ok'
echo "restored and verified ${RESTORE_DB_PATH}"
