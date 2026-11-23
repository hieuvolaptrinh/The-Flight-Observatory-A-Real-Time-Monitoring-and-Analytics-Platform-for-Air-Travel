#!/usr/bin/env bash
# Executed over SSH by .github/workflows/ci-cd.yml.
set -Eeuo pipefail

release_id=${1:?Usage: deploy-production.sh SHA-RUN_ID-ATTEMPT}
[[ "$release_id" =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ ]] || { echo 'Invalid release ID'; exit 1; }
root="$HOME/flight-observatory"
release="$root/releases/$release_id"
archive="$HOME/flight-observatory-$release_id.tar.gz"
# Keep this name identical to the existing stack to reuse database/model volumes.
compose=(docker compose --project-name flight-delay-backend --env-file "$release/backend/.env"
  -f "$release/backend/docker-compose.yml"
  -f "$release/backend/docker-compose.edge.yml"
  -f "$release/backend/docker-compose.source.yml")

prepare_release() {
  test -s "$root/shared/backend.env" || { echo "Missing $root/shared/backend.env" >&2; return 1; }
  test -f "$archive"
  mkdir "$release"
  tar -xzf "$archive" -C "$release"
  ln -s "$root/shared/backend.env" "$release/backend/.env"
  if [[ -f "$root/shared/analytics.env" ]]; then
    ln -s "$root/shared/analytics.env" "$release/backend/analytics/.env"
  fi
}

deploy_stack() {
  "${compose[@]}" config --quiet
  bash "$release/backend/scripts/build-images.sh"
  # The new release path changes backend bind mounts, so Compose recreates them
  # and Uvicorn imports the new code without --reload.
  if ! "${compose[@]}" up -d --no-build --wait --wait-timeout 300; then
    "${compose[@]}" ps
    echo 'Container startup failed. Inspect service logs on the server.' >&2
    return 1
  fi
}

verify_health() {
  local path
  for path in / /api/ingestion/health /api/analytics/health /api/clustering/health /api/prediction/health; do
    echo "[health] $path"
    curl --fail --silent --show-error --retry 5 --retry-delay 3 --retry-connrefused \
      --max-time 20 --output /dev/null "http://127.0.0.1:3000$path"
  done
}

activate_release() {
  ln -sfn "$release" "$root/current.next"
  mv -Tf "$root/current.next" "$root/current"
  rm -f "$archive"
  echo "Deployed $release_id"
}

mkdir -p "$root/releases"
# Serialize Actions and manual deployments against this stack.
exec 9>"$root/deploy.lock"
flock -w 2400 9
trap 'echo "Deployment failed; current was not advanced. Containers may need manual recovery." >&2' ERR

prepare_release
deploy_stack
verify_health
activate_release
