#!/bin/sh
set -eu
version=v0.3.0-dev.1
repo=eabnelson/zo-tags
test "$(uname -s)" = Darwin || { echo "Zo Tags requires macOS." >&2; exit 1; }
case "$(uname -m)" in
  arm64) arch=arm64 ;;
  x86_64) arch=x64 ;;
  *) echo "Unsupported Mac architecture." >&2; exit 1 ;;
esac
archive=zo-tags-darwin-$arch.tar.gz
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
  gh release download "$version" -R "$repo" -p "$archive" -p SHA256SUMS
else
  base="https://github.com/$repo/releases/download/$version"
  curl -fsSLO "$base/$archive"
  curl -fsSLO "$base/SHA256SUMS"
fi
awk -v name="$archive" '$2==name {print; found++} END {if(found!=1)exit 1}' SHA256SUMS > selected.sha256
shasum -a 256 -c selected.sha256
tar -xzf "$archive" zo-tags
dest="$HOME/.local/share/zo-tags"
mkdir -p "$dest" "$HOME/.local/bin"
install -m 755 zo-tags "$dest/zo-tags.new"
mv -f "$dest/zo-tags.new" "$dest/zo-tags"
if [ -e "$HOME/.local/bin/zo-tags" ] && [ ! -L "$HOME/.local/bin/zo-tags" ]; then
  echo "Installed $dest/zo-tags. Your existing ~/.local/bin/zo-tags was preserved."
else
  ln -sfn "$dest/zo-tags" "$HOME/.local/bin/zo-tags"
fi
echo "Installed Zo Tags $version. Run $dest/zo-tags setup."
