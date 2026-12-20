#!/bin/zsh
# Read every statement already imported again, with the readers as they are now, and say whether each reads as it did
# (src/dev/rereadCheck.test.ts). Run it after a reader change, before importing anything old again. It works on a copy of
# the app's database and writes only a report to ~/Documents/statements/dumps/. Passwords are read without echo, kept for
# this run only and never stored.
# Usage: zsh scripts/reread-check.sh [folder]      (default: ~/Documents/statements)
root="${1:-$HOME/Documents/statements}"
[[ -d "$root" ]] || { echo "No such folder: $root"; exit 1; }
root="${root:A}"
live="$HOME/Library/Application Support/me.isstiaung.kantha/finance.sqlite"
[[ -f "$live" ]] || { echo "The app's database was not found."; exit 1; }
tmp="$(mktemp -d)"
sqlite3 "$live" ".backup '$tmp/copy.sqlite'" || { echo "Could not copy the database."; rm -rf "$tmp"; exit 1; }
out_dir="$HOME/Documents/statements/dumps"
mkdir -p "$out_dir"
out="$out_dir/reread-check.txt"
rm -f "$out"
pws=""
echo "Enter each PDF password the statements use, one at a time (nothing is shown). Press Return on an empty line when done."
while true; do
  read -rs "pw?Password: "
  echo
  [[ -z "$pw" ]] && break
  pws+="$pw"$'\n'
done
cd "${0:A:h}/.." || exit 1
echo "Reading the statements again. This can take a few minutes."
DB_COPY="$tmp/copy.sqlite" STATEMENTS="$root" STATEMENT_PASSWORDS="$pws" REREAD_OUT="$out" npx vitest run src/dev/rereadCheck.test.ts >/dev/null 2>&1
unset pws pw
rm -rf "$tmp"
if [[ -s "$out" ]]; then
  head -1 "$out"
  echo "Written: $out"
else
  echo "The check did not finish. Nothing was written."
  exit 1
fi
