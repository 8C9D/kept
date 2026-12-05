#!/bin/zsh
# Make the document Kept will hold for a receipt that arrived by email.
#
#   eml-to-doc.sh <file.eml> <output-without-extension>             the body, as PDF
#   eml-to-doc.sh <file.eml> <output-without-extension> <n>         attachment n, as it is
#
# Attachment numbers are those eml-dump.py prints. An attachment is copied
# byte for byte and must be a PDF, JPEG or PNG, the only types Kept accepts.
# Prints the path written.
set -euo pipefail

here=${0:A:h}
[[ $# -eq 2 || $# -eq 3 ]] || { print -u2 "usage: $0 <file.eml> <output-without-extension> [attachment number]"; exit 2; }
eml=$1 out=$2 pick=${3:-}
[[ -f $eml ]] || { print -u2 "no such file: $eml"; exit 1; }

work=$(mktemp -d "${TMPDIR:-/tmp}/kept-eml-to-doc.XXXXXX")
trap 'rm -rf "$work"' EXIT
python3 $here/eml-dump.py --extract $work $eml >/dev/null

if [[ -z $pick ]]; then
  [[ -f $work/body.html ]] || { print -u2 "the message has no body to render: $eml"; exit 1; }
  $here/html-to-pdf.sh $work/body.html $out.pdf >/dev/null
  print $out.pdf
  exit 0
fi

matches=($work/${(l:2::0:)pick}-*(N))
[[ ${#matches} -eq 1 ]] || { print -u2 "no attachment $pick in $eml"; exit 1; }
src=$matches[1]
case $(head -c 4 $src | xxd -p) in
  25504446) ext=pdf ;;
  ffd8ff*)  ext=jpg ;;
  89504e47) ext=png ;;
  *) print -u2 "attachment $pick is not a PDF, JPEG or PNG: ${src:t}"; exit 1 ;;
esac
cp $src $out.$ext
print $out.$ext
