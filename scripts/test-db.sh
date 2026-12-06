#!/usr/bin/env bash
# Disposable Postgres 17 for database tests.
# scripts/test-db.sh up: start the container on a free port and print the owner URL.
# scripts/test-db.sh down: remove the container.
# Use DESKVOICE_TEST_DB_CONTAINER for distinct containers when running tests in parallel.
set -euo pipefail
# Git Bash no Windows reescreve /var/lib/... como C:/Program Files/Git/var/... e o Docker recusa.
export MSYS_NO_PATHCONV=1

name="${DESKVOICE_TEST_DB_CONTAINER:-deskvoice-test-db}"

case "${1:-}" in
  up)
    docker rm -f "$name" >/dev/null 2>&1 || true
    # Let Docker choose an available host port. tmpfs keeps data only for this container's lifetime.
    docker run -d --name "$name" \
      -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=deskvoice_test \
      -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data \
      postgres:17.12-alpine@sha256:a77aa70e641402a21411b92b721c58d10f23b50ae5fdd2333efd22d166e1e5f7 >/dev/null
    # Use TCP for readiness. During initialization, the image starts a temporary server that only
    # listens on its local socket.
    for _ in $(seq 1 120); do
      if docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres -d deskvoice_test 2>/dev/null; then
        port="$(docker port "$name" 5432/tcp | head -n 1 | sed 's/.*://')"
        echo "postgres://postgres:postgres@127.0.0.1:${port}/deskvoice_test"
        exit 0
      fi
      sleep 0.5
    done
    echo "test-db: Postgres did not become ready in 60s" >&2
    docker logs "$name" >&2 || true
    docker rm -f "$name" >/dev/null 2>&1 || true
    exit 1
    ;;
  down)
    docker rm -f "$name" >/dev/null 2>&1 || true
    ;;
  *)
    echo "usage: $0 up|down" >&2
    exit 2
    ;;
esac
