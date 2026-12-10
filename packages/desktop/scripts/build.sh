#!/bin/sh
# One binary for the desktop app (Linux x64): `dist/uniqlaw-desktop`. GPUIX's native renderer is embedded; native
# modules the app never loads (the daemon's whisper binding) are left out.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$here/dist/uniqlaw-desktop}
mkdir -p "$(dirname "$out")"
bun build --compile --minify "$here/src/bin.ts" --outfile "$out" --external @fugood/whisper.node
echo "built $out"
