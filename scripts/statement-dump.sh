#!/bin/zsh
# Write a statement PDF's text layout, with personal details masked, to ~/Documents/statements/dumps/, so a parser can be
# fitted to a real layout while the PDF's password stays in this terminal (it is read without echo and never stored).
# Usage: zsh scripts/statement-dump.sh <file.pdf>
#        zsh scripts/statement-dump.sh <folder>    every PDF under it; type each password the files use, one at a time.
#                                                  A filed return's .json or .xml under it is written too, masked the same way.
target="${1:?usage: zsh scripts/statement-dump.sh <file.pdf or folder>}"
[[ -e "$target" ]] || { echo "No such file or folder: $target"; exit 1; }
target="${target:A}"
out_dir="$HOME/Documents/statements/dumps"
mkdir -p "$out_dir"
cd "${0:A:h}/.." || exit 1

if [[ -d "$target" ]]; then
  out="$out_dir/${target:t}"
  pws=""
  # Passwords saved in the app (Settings → Statement passwords) are tried first, so they need not be typed again. On a
  # Mac they are read from the Keychain, and macOS asks you before it hands them over; they are never printed or written.
  if command -v security >/dev/null 2>&1; then
    saved=$(security find-generic-password -s "${STATEMENT_PASSWORD_SERVICE:-me.isstiaung.kantha}" -a statement-passwords -w 2>/dev/null | node -e '
      let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
        s = s.trim();
        // the Keychain tool prints text with other than plain letters in it as hex
        if (!s.startsWith("[") && /^(?:[0-9a-f]{2})+$/i.test(s)) s = Buffer.from(s, "hex").toString("utf8");
        try {
          const list = JSON.parse(s);
          if (Array.isArray(list)) process.stdout.write(list.map((e) => (e && typeof e.password === "string" ? e.password : "")).filter((p) => p !== "" && !p.includes("\n")).join("\n"));
        } catch {}
      });' 2>/dev/null)
    if [[ -n "$saved" ]]; then
      pws+="$saved"$'\n'
      echo "Trying the ${#${(f)saved}} passwords saved in the app first. Type any others below."
    fi
    unset saved
  fi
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
  echo "Reading every PDF, JSON and XML file under $target. This can take a few minutes."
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
