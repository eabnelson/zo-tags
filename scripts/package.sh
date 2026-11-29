#!/bin/sh
set -eu
mkdir -p dist
bun install --frozen-lockfile
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp LICENSE README.md "$stage"
# Carry upstream notices with the compiled JavaScript dependencies.
cp -R licenses "$stage/licenses"
bun scripts/licenses.js "$stage/licenses"
cp -R vendor/pronto-slack/licenses "$stage/licenses/Pronto-Slack-native"
for arch in arm64 x64; do
  bun scripts/build.js "$arch" "$stage/zo-tags"
  codesign --force --sign - "$stage/zo-tags"
  codesign --verify --strict "$stage/zo-tags"
  COPYFILE_DISABLE=1 tar -czf "dist/zo-tags-darwin-$arch.tar.gz" -C "$stage" zo-tags LICENSE README.md licenses
done
(cd dist && shasum -a 256 zo-tags-darwin-arm64.tar.gz zo-tags-darwin-x64.tar.gz > SHA256SUMS)
