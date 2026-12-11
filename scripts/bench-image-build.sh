#!/bin/sh
# Build the bench image for this Mac and load it into msb's image cache.
#
# The stack names an image (`bench:shakti-node26`); msb can boot it only once it is in msb's
# store. Docker is the builder, not the runtime: the same arm64 archive a Mac loads is the one a
# remote provider would receive for an amd64 host, with the platform named explicitly.
#
# Usage:
#   scripts/bench-image-build.sh [arm64|amd64] [image]
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ARCH=${1:-arm64}
IMAGE=${2:-bench:shakti-node26}

docker build --platform "linux/$ARCH" -f "$ROOT/benches/Dockerfile" -t "$IMAGE" "$ROOT"
docker save "$IMAGE" | msb load --tag "$IMAGE"

echo "bench-image-build: $IMAGE ($ARCH) is in msb"
msb image list 2>/dev/null | grep -F "$IMAGE" || true
