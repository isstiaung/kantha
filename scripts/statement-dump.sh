#!/bin/zsh
# Write a statement PDF's text layout, with personal details masked, to ~/Documents/statements/dumps/, so a parser can be
# fitted to a real layout while the PDF's password stays in this terminal (it is read without echo and never stored).
# Usage: zsh scripts/statement-dump.sh <file.pdf>
file="${1:?usage: zsh scripts/statement-dump.sh <file.pdf>}"
[[ -f "$file" ]] || { echo "No such file: $file"; exit 1; }
file="${file:A}"
out_dir="$HOME/Documents/statements/dumps"
mkdir -p "$out_dir"
out="$out_dir/${${file:t}:r}.txt"
rm -f "$out"
read -rs "pw?PDF password (press Return if it has none): "
echo
cd "${0:A:h}/.." || exit 1
STATEMENT_FILE="$file" STATEMENT_PASSWORD="$pw" DUMP_OUT="$out" npx vitest run src/dev/casDump.test.ts >/dev/null 2>&1
unset pw
if [[ -s "$out" ]]; then
  echo "Written: $out"
  [[ -s "${out:r}.rows.txt" ]] && echo "Written: ${out:r}.rows.txt"
else
  echo "Could not read the PDF (a wrong password?). Nothing was written."
  exit 1
fi
