#!/usr/bin/env bash
# Build only images whose effective build inputs changed on this server.
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
fingerprint_label=io.flight-observatory.build-inputs
force_rebuild=false
if [[ $# -eq 1 && "${1:-}" == --force ]]; then
  force_rebuild=true
elif [[ $# -gt 0 ]]; then
  echo 'Usage: build-images.sh [--force]' >&2
  exit 1
fi

build_inputs() {
  local service=$1
  case "$service" in
    frontend)
      # Mirror fe/.dockerignore; deployment releases contain committed files only.
      find . -type d \( -name node_modules -o -name '.next' -o -name '.next-*' -o -name .git \) -prune -o \
        -type f ! -name '.env*' ! -name '*.log' -print0
      ;;
    gateway)
      printf '%s\0' Dockerfile .dockerignore default.conf.template docs.html
      ;;
    *)
      # Python code and ingestion SQL are bind-mounted; dependencies stay in images.
      printf '%s\0' Dockerfile requirements.txt .dockerignore
      if [[ "$service" == clustering ]]; then
        find models -type f -print0
      fi
      ;;
  esac
}

ensure_image() {
  local service=$1 context image fingerprint existing
  context="$repo_root/backend/$service"
  image="flight-delay-backend-$service:latest"
  if [[ "$service" == frontend ]]; then
    context="$repo_root/fe"
    image=flight-observatory-frontend:latest
  fi

  fingerprint=$(
    cd "$context"
    build_inputs "$service" | sort -z | xargs -0 sha256sum | sha256sum | cut -d ' ' -f 1
  )
  existing=$(docker image inspect --format "{{ index .Config.Labels \"$fingerprint_label\" }}" "$image" 2>/dev/null || true)
  if [[ "$force_rebuild" == false && "$existing" == "$fingerprint" ]]; then
    echo "[reuse] $service: build inputs unchanged"
    return
  fi

  echo "[build] $service: missing image, changed inputs or forced rebuild"
  docker build --pull --label "$fingerprint_label=$fingerprint" --tag "$image" "$context"
}

docker info > /dev/null
for service in ingestion analytics clustering prediction frontend gateway; do
  ensure_image "$service"
done
