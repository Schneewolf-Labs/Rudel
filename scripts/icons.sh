#!/bin/sh
# Generate the PWA icons from assets/logo.png (needs ImageMagick).
# The favicons are the full logo scaled down; a simplified single-wolf mark is pending.
set -eu
cd "$(dirname "$0")/.."
SRC=assets/logo.png
OUT=web/public/icons
BG='#120f1a'
mkdir -p "$OUT"
square() { # size, background, padding-percent, out
  inner=$(( $1 * (100 - $3) / 100 ))
  convert "$SRC" -resize "${inner}x${inner}" -background "$2" -gravity center \
    -extent "${1}x${1}" -strip "$4"
}
square 512 none 0 "$OUT/icon-512.png"
square 192 none 0 "$OUT/icon-192.png"
# iOS draws transparency as black and adds its own rounding: fill and pad.
square 180 "$BG" 8 "$OUT/apple-touch-icon.png"
# Android's maskable safe zone is the central 80%.
square 512 "$BG" 22 "$OUT/icon-maskable-512.png"
square 48 none 0 "$OUT/favicon-48.png"
square 32 none 0 "$OUT/favicon-32.png"
echo "icons written to $OUT"
