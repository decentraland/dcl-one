#!/usr/bin/env bash
# Pulls Docker official images from Docker Hub, or all from ECR Public's copy of the same digests when
# Docker Hub refuses one, and prints the registry that served them. Each argument is an image
# (busybox:1.36.1@sha256:...) or a Dockerfile, whose FROM ${REGISTRY}/ images are pulled.
set -euo pipefail
images=()
for arg in "$@"; do
  if [ -f "$arg" ]; then
    images+=($(sed -n 's|^FROM \${REGISTRY}/\([^ ]*\).*|\1|p' "$arg"))
  else
    case "$arg" in */*|Dockerfile*) echo "not a Dockerfile or an official image: $arg" >&2; exit 1 ;; esac
    images+=("$arg")
  fi
done
[ ${#images[@]} -gt 0 ] || { echo "no image to pull" >&2; exit 1; }
for registry in docker.io/library public.ecr.aws/docker/library; do
  for image in "${images[@]}"; do
    docker pull -q "$registry/$image" > /dev/null || { echo "pull from $registry failed: $image" >&2; continue 2; }
  done
  echo "$registry"
  exit 0
done
exit 1
