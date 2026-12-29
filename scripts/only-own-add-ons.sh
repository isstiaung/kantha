#!/bin/sh
# What is published carries one add-on, Property, and reaches only what src-tauri/capabilities/default.json lists: an add-on of
# somebody's own, or permissions beside that file, must not come in with a change unseen.
files=$(git ls-files src/addons src-tauri/capabilities)
extra=$(printf '%s\n' "$files" | grep -vE '^(src/addons/([^/]+\.ts|property/.+)|src-tauri/capabilities/default\.json)$')
sites=$(printf '%s\n' "$files" | grep -E '/sites\.txt$')
[ -z "$extra$sites" ] && exit 0
printf 'Not part of the app as published:\n%s\n%s\n' "$extra" "$sites"
exit 1
