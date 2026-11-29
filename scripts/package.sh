#!/bin/sh
set -eu
mkdir -p dist
bun install --frozen-lockfile
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp LICENSE README.md slack-manifest.json "$stage"
# Carry upstream notices with the compiled JavaScript dependencies.
cp -R licenses "$stage/licenses"
bun scripts/licenses.js "$stage/licenses"
for arch in arm64 x64; do
  bun build src/cli.js --compile --target="bun-darwin-$arch" --outfile "$stage/zo-tags"
  codesign --force --sign - "$stage/zo-tags"
  codesign --verify --strict "$stage/zo-tags"
  COPYFILE_DISABLE=1 tar -czf "dist/zo-tags-darwin-$arch.tar.gz" -C "$stage" zo-tags LICENSE README.md slack-manifest.json licenses
done
(cd dist && shasum -a 256 zo-tags-darwin-arm64.tar.gz zo-tags-darwin-x64.tar.gz > SHA256SUMS)
