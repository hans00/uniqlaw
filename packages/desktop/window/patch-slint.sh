#!/bin/sh
# Slint's core with patches/i-slint-core.patch, into vendor/ (not in git), where Cargo.toml's [patch] takes it from.
# Run once before cargo; does nothing when it is there already. When Slint is updated: the version and the checksum
# (Cargo.lock had it before the patch; crates.io shows it), and whether the patch is still needed.
set -eu
cd "$(dirname "$0")"
v=1.19.1
sum=8764dedbc051cd5813c320dfe91e0c5be99169f171e1385c6fc183ae7e1b90ba
dir=vendor/i-slint-core
mark="$v $(sha256sum < patches/i-slint-core.patch)"
[ "$(cat $dir/.patched 2>/dev/null)" = "$mark" ] && exit 0
rm -rf vendor
mkdir -p vendor
trap 'rm -rf vendor/new vendor/slint.crate' EXIT
# Cargo's own copy when it has one.
crate=$(ls "${CARGO_HOME:-$HOME/.cargo}"/registry/cache/*/i-slint-core-$v.crate 2>/dev/null | head -n 1)
if [ -n "$crate" ]; then cp "$crate" vendor/slint.crate
else curl -fsSL -o vendor/slint.crate "https://static.crates.io/crates/i-slint-core/i-slint-core-$v.crate"; fi
echo "$sum  vendor/slint.crate" | sha256sum -c --quiet
mkdir vendor/new
tar -xzf vendor/slint.crate -C vendor/new --strip-components=1
patch -s -d vendor/new -p1 < patches/i-slint-core.patch
echo "$mark" > vendor/new/.patched
mv vendor/new $dir
