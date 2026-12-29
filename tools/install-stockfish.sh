#!/usr/bin/env bash
# Install the pinned Stockfish 19 binary into vendor/stockfish/ (gitignored).
set -euo pipefail
IFS=$'\n\t'

SF_TAG="sf_19"
SF_VERSION="Stockfish 19"
SF_ASSET="stockfish-linux-x86-64-universal.tar.gz"
SF_URL="https://github.com/official-stockfish/Stockfish/releases/download/sf_19/stockfish-linux-x86-64-universal.tar.gz"
SF_SOURCE_URL="https://github.com/official-stockfish/Stockfish/archive/refs/tags/sf_19.tar.gz"
SF_SHA256="9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f"
SF_BINARY_MEMBER="stockfish/stockfish-linux-x86-64-universal"
SF_BINARY_SHA256="0f83d24cc46d2c66c60f16001af5444873bc112b7d028594513426894c12da19"
SF_COPYING_SHA256="3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986"
SF_AUTHORS_SHA256="59c7a457f0665f26453ad90f474db7cd328f0983a7e8031cded5d6f25e1a1eb6"

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)
DEST="$REPO_ROOT/vendor/stockfish"
ARCHIVE=""
DRY_RUN=0
FORCE=0
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/chess-trainer"
CACHED="$CACHE_DIR/$SF_ASSET"

usage() {
  cat <<'EOF'
Usage: tools/install-stockfish.sh [--dest DIR] [--archive FILE] [--force] [--dry-run]

Downloads the pinned Stockfish 19 (sf_19) Linux x86-64 archive, verifies its
recorded SHA-256, installs the binary as DIR/stockfish (default
vendor/stockfish/), verifies the extracted hashes, and proves uci -> uciok.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dest) DEST=${2:?--dest requires a directory}; shift 2 ;;
    --archive) ARCHIVE=${2:?--archive requires a file}; shift 2 ;;
    --force) FORCE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "install-stockfish: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

for tool in tar sha256sum timeout; do
  command -v "$tool" >/dev/null 2>&1 || { echo "install-stockfish: missing required tool: $tool" >&2; exit 2; }
done
if [ -z "$ARCHIVE" ]; then
  if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    echo "install-stockfish: need curl or wget to download $SF_URL" >&2
    exit 2
  fi
elif [ ! -f "$ARCHIVE" ]; then
  echo "install-stockfish: archive not found: $ARCHIVE" >&2
  exit 2
fi

sha256_of() {
  sha256sum "$1" | awk '{print $1}'
}

if [ "$DRY_RUN" -eq 1 ]; then
  cat <<EOF
would verify archive sha256: $SF_SHA256 ($SF_ASSET)
would download (if not cached): $SF_URL -> $CACHED
would extract: $SF_BINARY_MEMBER, stockfish/Copying.txt, stockfish/AUTHORS
would install binary: $DEST/stockfish (sha256 $SF_BINARY_SHA256, mode 0755)
would install notices: $DEST/Copying.txt, $DEST/AUTHORS, $DEST/PROVENANCE.txt
would run UCI check: printf 'uci\nisready\nquit\n' | $DEST/stockfish (expect uciok, readyok, '$SF_VERSION')
EOF
  exit 0
fi

installed_ok() {
  [ -x "$DEST/stockfish" ] &&
    [ -f "$DEST/Copying.txt" ] &&
    [ -f "$DEST/AUTHORS" ] &&
    [ -f "$DEST/PROVENANCE.txt" ] &&
    [ "$(sha256_of "$DEST/stockfish")" = "$SF_BINARY_SHA256" ] &&
    [ "$(sha256_of "$DEST/Copying.txt")" = "$SF_COPYING_SHA256" ] &&
    [ "$(sha256_of "$DEST/AUTHORS")" = "$SF_AUTHORS_SHA256" ]
}

verify_uci() {
  local out version rc=0
  out=$(printf 'uci\nisready\nquit\n' | timeout 20 "$DEST/stockfish" 2>&1) || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "install-stockfish: UCI handshake failed (exit $rc): $DEST/stockfish" >&2
    return 1
  fi
  version=$(printf '%s\n' "$out" | head -n 1)
  if ! printf '%s\n' "$out" | grep -qx 'uciok'; then
    echo "install-stockfish: missing uciok from $DEST/stockfish" >&2
    return 1
  fi
  if ! printf '%s\n' "$out" | grep -qx 'readyok'; then
    echo "install-stockfish: missing readyok from $DEST/stockfish" >&2
    return 1
  fi
  if ! printf '%s\n' "$out" | grep -qx "id name $SF_VERSION"; then
    echo "install-stockfish: unexpected engine id (expected '$SF_VERSION'): $version" >&2
    return 1
  fi
  printf 'Stockfish: %s\n' "$version"
  printf 'engine: %s\n' "$DEST/stockfish"
  printf 'binary sha256: %s\n' "$(sha256_of "$DEST/stockfish")"
  printf 'uciok: yes\nreadyok: yes\n'
}

if [ "$FORCE" -eq 0 ] && installed_ok; then
  echo "install-stockfish: pinned Stockfish already installed (no-op)"
  verify_uci
  exit 0
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/tempo-stockfish.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

if [ -n "$ARCHIVE" ]; then
  archive_path="$ARCHIVE"
else
  mkdir -p "$CACHE_DIR"
  if [ -f "$CACHED" ] && [ "$(sha256_of "$CACHED")" = "$SF_SHA256" ]; then
    archive_path="$CACHED"
    echo "install-stockfish: using verified cached archive $CACHED"
  else
    archive_path="$CACHED"
    echo "install-stockfish: downloading $SF_ASSET (81,388,977 bytes) ..."
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL --retry 2 -m 300 -o "$tmp/$SF_ASSET" "$SF_URL"
    else
      wget -q -O "$tmp/$SF_ASSET" "$SF_URL"
    fi
    if [ "$(sha256_of "$tmp/$SF_ASSET")" != "$SF_SHA256" ]; then
      echo "install-stockfish: downloaded archive sha256 mismatch" >&2
      exit 1
    fi
    mv -f "$tmp/$SF_ASSET" "$CACHED"
  fi
fi

actual=$(sha256_of "$archive_path")
if [ "$actual" != "$SF_SHA256" ]; then
  echo "install-stockfish: archive sha256 mismatch for $archive_path" >&2
  echo "  expected: $SF_SHA256" >&2
  echo "  actual:   $actual" >&2
  exit 1
fi
echo "install-stockfish: archive sha256 ok: $actual"

tar -xzf "$archive_path" -C "$tmp" "$SF_BINARY_MEMBER" stockfish/Copying.txt stockfish/AUTHORS
for pair in \
  "$tmp/$SF_BINARY_MEMBER:$SF_BINARY_SHA256" \
  "$tmp/stockfish/Copying.txt:$SF_COPYING_SHA256" \
  "$tmp/stockfish/AUTHORS:$SF_AUTHORS_SHA256"; do
  file=${pair%%:*}
  expected=${pair##*:}
  got=$(sha256_of "$file")
  if [ "$got" != "$expected" ]; then
    echo "install-stockfish: sha256 mismatch for $file (expected $expected, got $got)" >&2
    exit 1
  fi
done

mkdir -p "$DEST"
install -m 0755 "$tmp/$SF_BINARY_MEMBER" "$DEST/stockfish.new.$$"
mv -f "$DEST/stockfish.new.$$" "$DEST/stockfish"
install -m 0644 "$tmp/stockfish/Copying.txt" "$DEST/Copying.txt"
install -m 0644 "$tmp/stockfish/AUTHORS" "$DEST/AUTHORS"
cat > "$DEST/PROVENANCE.txt.new.$$" <<EOF
component: Stockfish
version: $SF_VERSION
release tag: $SF_TAG
asset: $SF_ASSET
download: $SF_URL
source: $SF_SOURCE_URL
archive sha256: $SF_SHA256
binary sha256: $SF_BINARY_SHA256
license: GPL-3.0-or-later (Copying.txt in this directory)
uciverified: uci -> uciok; isready -> readyok
EOF
chmod 0600 "$DEST/PROVENANCE.txt.new.$$"
mv -f "$DEST/PROVENANCE.txt.new.$$" "$DEST/PROVENANCE.txt"

verify_uci
