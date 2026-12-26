#!/bin/sh
# The A2UI repository at one commit, into ../work/dl/a2ui (not in git): its v1.0 schemas, the spec's own test
# cases and the basic catalog's examples are what apps-model.test.ts runs. The checksum is of GitHub's tarball.
set -eu
cd "$(dirname "$0")/.."
commit=dcc9f1820f6daacb2b8cd78ef2aa630c7f517651
sum=48aa5309cc99505d5341e6464eadde217261bf9e8ab57a49017568058ee99e0e
dir=work/dl/a2ui
[ "$(cat $dir/.commit 2>/dev/null)" = "$commit" ] && exit 0
mkdir -p work/dl
rm -rf "$dir" work/dl/a2ui.new
curl -fsSL -o work/dl/a2ui.tar.gz "https://codeload.github.com/a2ui-project/a2ui/tar.gz/$commit"
echo "$sum  work/dl/a2ui.tar.gz" | sha256sum -c --quiet
mkdir work/dl/a2ui.new
tar -xzf work/dl/a2ui.tar.gz -C work/dl/a2ui.new --strip-components=1
echo "$commit" > work/dl/a2ui.new/.commit
mv work/dl/a2ui.new "$dir"
