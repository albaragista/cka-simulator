#!/usr/bin/env bash
set -Eeuo pipefail
: "${CKA_DB_PATH:?Set CKA_DB_PATH}"
: "${BACKUP_OBJECT_URI:?Set BACKUP_OBJECT_URI (for example s3://bucket/prefix)}"
tmpdir="$(mktemp -d)"
trap 'rm -rf "${tmpdir}"' EXIT
sqlite3 "${CKA_DB_PATH}" ".backup '${tmpdir}/simulator.db'"
gzip -9 "${tmpdir}/simulator.db"
sha256sum "${tmpdir}/simulator.db.gz" >"${tmpdir}/simulator.db.gz.sha256"
# Configure AWS credentials through the host's secret store/instance role.
backup_name="simulator-$(date -u +%Y%m%dT%H%M%SZ).db.gz"
aws s3 cp "${tmpdir}/simulator.db.gz" "${BACKUP_OBJECT_URI%/}/${backup_name}" --sse AES256
aws s3 cp "${tmpdir}/simulator.db.gz.sha256" "${BACKUP_OBJECT_URI%/}/${backup_name}.sha256" --sse AES256
