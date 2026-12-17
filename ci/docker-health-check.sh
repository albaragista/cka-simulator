#!/usr/bin/env bash
set -euo pipefail
image="${1:?usage: $0 IMAGE}"
name="cka-health-${BUILD_TAG:-$$}"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run --detach --name "$name" --publish 127.0.0.1::5174 "$image" >/dev/null
port="$(docker port "$name" 5174/tcp | sed -E 's/.*:([0-9]+)$/\1/')"
for _ in $(seq 1 30); do
  if curl --fail --silent "http://127.0.0.1:${port}/api/health" >/dev/null; then
    echo 'Backend health check passed.'
    exit 0
  fi
  sleep 1
done
docker logs "$name"
exit 1
