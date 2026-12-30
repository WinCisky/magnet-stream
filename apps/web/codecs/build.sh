#!/usr/bin/env bash
# Builds the decoders libmedia doesn't publish (README.md). Needs Docker and `npm ci`.
#   ./build.sh            every decoder
#   ./build.sh alac tta   only these
set -euo pipefail

IMAGE=emscripten/emsdk:3.1.74
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
CACHE=${CODECS_BUILD_DIR:-magnet-stream-codecs}

[ "$(uname -m)" = arm64 ] && IMAGE=$IMAGE-arm64

docker run --rm \
	-v "$CACHE:/work" \
	-v "$HERE:/codecs" \
	-v "$ROOT/node_modules:/node_modules:ro" \
	"$IMAGE" bash /codecs/build-in-docker.sh "$@"

node "$HERE/../scripts/fetch-codecs.mjs" --own
