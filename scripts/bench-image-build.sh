#!/bin/sh
# Build the bench image for this Mac and load it into msb's image cache.
#
# The stack names an image (`bench:shakti-node26`); msb can boot it only once it is in msb's
# store. Docker is the builder, not the runtime: the same arm64 archive a Mac loads is the one a
# remote provider would receive for an amd64 host, with the platform named explicitly.
#
# Usage:
#   scripts/bench-image-build.sh [arm64|amd64] [image] [--smoke]
#
# `--smoke` (or a trailing `smoke` word) boots the loaded image once and runs the base smoke
# before calling the build good: an image that loads but cannot run the gates is not built.
# Without it the script only builds and loads, as it always has.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

SMOKE=0
ARCH=
IMAGE=
for arg in "$@"; do
  case "$arg" in
    --smoke | smoke) SMOKE=1 ;;
    -*)
      echo "bench-image-build: unknown option $arg" >&2
      exit 2
      ;;
    *)
      if [ -z "$ARCH" ]; then
        ARCH=$arg
      elif [ -z "$IMAGE" ]; then
        IMAGE=$arg
      else
        echo "bench-image-build: unexpected argument $arg" >&2
        exit 2
      fi
      ;;
  esac
done

ARCH=${ARCH:-arm64}
IMAGE=${IMAGE:-bench:shakti-node26}

docker build --platform "linux/$ARCH" -f "$ROOT/benches/Dockerfile" -t "$IMAGE" "$ROOT"
docker save "$IMAGE" | msb load --tag "$IMAGE"

if [ "$SMOKE" = "1" ]; then
  echo "bench-image-build: running the base smoke in $IMAGE"
  if ! msb run "$IMAGE" -- bench-smoke; then
    echo "bench-image-build: base smoke FAILED for $IMAGE ($ARCH)" >&2
    exit 1
  fi
  echo "bench-image-build: base smoke passed"
fi

echo "bench-image-build: $IMAGE ($ARCH) is in msb"
msb image list 2>/dev/null | grep -F "$IMAGE" || true
