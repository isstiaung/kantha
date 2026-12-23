#!/bin/zsh
# Write a statement PDF's text layout, with personal details masked, to ~/Documents/statements/dumps/, so a parser can be
# fitted to a real layout while the PDF's password stays in this terminal (it is read without echo and never stored).
# Usage: zsh scripts/statement-dump.sh <file.pdf>
#        zsh scripts/statement-dump.sh <folder>    every PDF under it; type each password the files use, one at a time
target="${1:?usage: zsh scripts/statement-dump.sh <file.pdf or folder>}"
[[ -e "$target" ]] || { echo "No such file or folder: $target"; exit 1; }
target="${target:A}"
out_dir="$HOME/Documents/statements/dumps"
mkdir -p "$out_dir"
cd "${0:A:h}/.." || exit 1

if [[ -d "$target" ]]; then
  out="$out_dir/${target:t}"
  pws=""
  n=1
  while true; do
    read -rs "pw?Password $n (press Return when there are no more): "
    echo
    [[ -z "$pw" ]] && break
    pws+="$pw"$'\n'
    n=$((n + 1))
  done
  unset pw
  rm -f "$out/summary.txt"
  echo "Reading every PDF under $target. This can take a few minutes."
  STATEMENT_DIR="$target" STATEMENT_PASSWORDS="$pws" DUMP_DIR="$out" npx vitest run src/dev/casDump.test.ts >/dev/null 2>&1
  unset pws
  if [[ -s "$out/summary.txt" ]]; then
    cat "$out/summary.txt"
    echo "Written under: $out"
  else
    echo "Nothing was written."
    exit 1
  fi
  exit 0
fi

file="$target"
out="$out_dir/${${file:t}:r}.txt"
rm -f "$out"
read -rs "pw?PDF password (press Return if it has none): "
echo
STATEMENT_FILE="$file" STATEMENT_PASSWORD="$pw" DUMP_OUT="$out" npx vitest run src/dev/casDump.test.ts >/dev/null 2>&1
unset pw
if [[ -s "$out" ]]; then
  echo "Written: $out"
  [[ -s "${out:r}.rows.txt" ]] && echo "Written: ${out:r}.rows.txt"
else
  echo "Could not read the PDF (a wrong password?). Nothing was written."
  exit 1
fi
