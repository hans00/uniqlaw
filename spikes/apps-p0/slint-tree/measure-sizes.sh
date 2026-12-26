#!/bin/sh
# Release sizes (the desktop window's profile: opt-level s, LTO, stripped) of the baseline, the interpreter way,
# and the flat way at several depth limits. CARGO_HOME / CARGO_TARGET_DIR are the caller's.
set -eu
cd "$(dirname "$0")"
out=${CARGO_TARGET_DIR:-target}/release
mkdir -p ../work/bin
cargo build --release -p tree-baseline -p tree-interp 2>&1 | grep -E "^error|Finished" || true
cp "$out/tree-baseline" "$out/tree-interp" ../work/bin/
for d in 8 12 16 24; do
  start=$(date +%s)
  A2UI_DEPTH=$d cargo build --release -p tree-flat 2>&1 | grep -E "^error|Finished" || true
  cp "$out/tree-flat" "../work/bin/tree-flat-$d"
  echo "flat depth $d: built in $(( $(date +%s) - start )) s"
done
ls -l ../work/bin | awk 'NR>1 { printf "%-18s %10d bytes  %6.2f MB\n", $9, $5, $5/1048576 }'
