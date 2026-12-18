#!/usr/bin/env bash
# Build the one-page field quick reference PDF (#351).
#
#   scripts/build-quick-reference.sh                # !call shown "Not active yet"
#   scripts/build-quick-reference.sh --call active  # after calls switch on
#   scripts/build-quick-reference.sh --png DIR      # also write colour + greyscale PNGs to DIR
#
# Source: docs/quick-reference/quick-reference.{html,css}
# Output: docs/quick-reference/trailscribe-quick-reference.pdf (gitignored: a build output)
# Needs: Google Chrome or Chromium, poppler-utils (pdfinfo, pdftoppm), and the
# Inter and Noto Sans Mono fonts (Debian/Ubuntu: fonts-inter fonts-noto-mono).
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
src="$repo/docs/quick-reference"
out="$src/trailscribe-quick-reference.pdf"
call=inactive
png_dir=

while [ $# -gt 0 ]; do
  case "$1" in
    --call) call=${2:-}; shift 2 ;;
    --png) png_dir=${2:-}; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$call" in active | inactive) ;; *) echo "--call takes active or inactive" >&2; exit 2 ;; esac

chrome=
for c in google-chrome chromium chromium-browser; do
  if command -v "$c" >/dev/null; then chrome=$c; break; fi
done
[ -n "$chrome" ] || { echo "Chrome or Chromium not found" >&2; exit 1; }
command -v pdfinfo >/dev/null || { echo "pdfinfo not found (poppler-utils)" >&2; exit 1; }

# A missing font would silently fall back and change the layout.
for f in "Inter" "Inter Display" "Noto Sans Mono"; do
  if [ "$(fc-match -f '%{family[0]}' "$f")" != "$f" ]; then
    echo "font not installed: $f (Debian/Ubuntu: fonts-inter fonts-noto-mono)" >&2
    exit 1
  fi
done

rev="$(date -u +%Y-%m-%d)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp "$src/quick-reference.css" "$tmp/"
sed -e "s/{{REV}}/$rev/" -e "s/data-call=\"inactive\"/data-call=\"$call\"/" \
  "$src/quick-reference.html" >"$tmp/index.html"

"$chrome" --headless --disable-gpu --no-pdf-header-footer --run-all-compositor-stages-before-draw \
  --virtual-time-budget=5000 --print-to-pdf="$out" "file://$tmp/index.html" 2>/dev/null

pages=$(pdfinfo "$out" | awk '/^Pages:/ {print $2}')
size=$(pdfinfo "$out" | awk -F': *' '/^Page size:/ {print $2}')
if [ "$pages" != 1 ]; then echo "expected 1 page, got $pages: the content overflows" >&2; exit 1; fi
case "$size" in "612 x 792 pts"*) ;; *) echo "expected US Letter, got $size" >&2; exit 1 ;; esac
echo "wrote $out (1 page, US Letter, call=$call, rev $rev)"

if [ -n "$png_dir" ]; then
  mkdir -p "$png_dir"
  pdftoppm -r 200 -png -singlefile "$out" "$png_dir/trailscribe-quick-reference"
  pdftoppm -r 200 -png -gray -singlefile "$out" "$png_dir/trailscribe-quick-reference-grey"
  echo "wrote $png_dir/trailscribe-quick-reference{,-grey}.png"
fi
