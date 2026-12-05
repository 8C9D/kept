#!/bin/zsh
# Convert an .html/.txt receipt document to PDF so it can be uploaded.
#
# The Kept API accepts only application/pdf, image/jpeg and image/png
# (EXTENSION_BY_CONTENT_TYPE in server/src/storage/objectKeys.ts), but email
# receipts extract as HTML. This bridges that gap.
#
# Headless Chrome writes the PDF and then does NOT exit -- it lingers holding
# its user-data-dir. So we background it, poll for the output file, and kill
# it once the file has stopped growing. Waiting on the process instead would
# hang forever.
#
# Nothing is fetched: every host name is made unresolvable, so a saved email
# cannot load its tracking images and tell the sender it was opened.
#
# Each run has its own Chrome profile, so several can run at once.
#
# usage: html-to-pdf.sh <input.html|input.txt> <output.pdf>

set -u

CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

if [[ $# -ne 2 ]]; then
  print -u2 "usage: $0 <input.html|input.txt> <output.pdf>"
  exit 2
fi

in="$1"
out="$2"

if [[ ! -f "$in" ]]; then
  print -u2 "no such input file: $in"
  exit 1
fi
if [[ ! -x "$CHROME" ]]; then
  print -u2 "Google Chrome not found at: $CHROME"
  exit 1
fi

# Absolute path, because we hand Chrome a file:// URL.
in_abs="${in:A}"
rm -f "$out"
PROFILE=$(mktemp -d "${TMPDIR:-/tmp}/kept-html-to-pdf.XXXXXX")

"$CHROME" --headless --disable-gpu --no-sandbox \
  --user-data-dir="$PROFILE" \
  --no-pdf-header-footer \
  --host-resolver-rules="MAP * ~NOTFOUND" \
  --virtual-time-budget=8000 \
  --print-to-pdf="$out" \
  "file://$in_abs" >/dev/null 2>&1 &
pid=$!

# Poll for a file that exists and has stopped changing size.
last=-1
stable=0
for i in {1..90}; do
  sleep 1
  if [[ -s "$out" ]]; then
    size=$(stat -f%z "$out" 2>/dev/null || echo 0)
    if [[ "$size" == "$last" ]]; then
      stable=$((stable + 1))
      [[ $stable -ge 2 ]] && break
    else
      stable=0
      last="$size"
    fi
  fi
done

kill "$pid" 2>/dev/null
wait "$pid" 2>/dev/null
rm -rf "$PROFILE"

if [[ ! -s "$out" ]]; then
  print -u2 "FAILED to render: $in"
  exit 1
fi

# Verify it is actually a PDF, not a zero-length or truncated artifact.
if ! head -c 5 "$out" | grep -q '%PDF'; then
  print -u2 "FAILED: output is not a PDF: $out"
  exit 1
fi

print "ok: $out ($(stat -f%z "$out") bytes)"
