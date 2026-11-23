#!/bin/bash
# node --check every JavaScript source file in the extension.
# chrome-extension/package.json sets "type": "module", so .js files are parsed
# as ES modules (matching the MV3 module service worker).
set -eu
cd "$(dirname "$0")/.."
fail=0
count=0
while IFS= read -r -d '' file; do
  count=$((count + 1))
  if ! node --check "$file" 2> >(sed "s|^|  |" >&2); then
    echo "SYNTAX FAIL: $file" >&2
    fail=1
  fi
done < <(find src scripts test -type f \( -name '*.js' -o -name '*.mjs' \) -print0 | sort -z)
if [ "$fail" -ne 0 ]; then
  echo "syntax check failed" >&2
  exit 1
fi
echo "node --check: $count file(s) OK"
