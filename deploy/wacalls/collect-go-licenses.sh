#!/bin/sh
# Collect the licence files shipped by every module in the pinned Go graph.
# Usage: collect-go-licenses.sh <destination> [fallback-directory]
set -eu

destination="${1:?usage: collect-go-licenses.sh <destination> [fallback-directory]}"
fallbacks="${2:-}"
mkdir -p "$destination/modules"
modules="$destination/MODULES.txt"
fallback_records="$destination/FALLBACKS.txt"
list="$destination/.modules.list"

{
  echo "# Go module licence inventory"
  echo "# Generated at image build from: go list -m all"
  echo "# module@version<TAB>number of licence files copied<TAB>source"
  echo "# source is module, fallback (one or more files came from the committed"
  echo "# go-license-fallbacks manifest), or none (no licence file and no fallback)."
} > "$modules"
{
  echo "# Fallback licence files copied from the committed go-license-fallbacks manifest"
  echo "# module@version<TAB>upstream path<TAB>source URL<TAB>source ref<TAB>archive URL<TAB>retrieved<TAB>sha256"
} > "$fallback_records"

go list -m -f '{{if not .Main}}{{.Path}}|{{.Version}}|{{.Dir}}{{end}}' all | LC_ALL=C sort > "$list"
while IFS='|' read -r module version directory; do
  [ -n "$module" ] || continue
  safe=$(printf '%s@%s' "$module" "$version" | sed 's#[^A-Za-z0-9._@-]#_#g')
  count=0
  if [ -n "${directory:-}" ] && [ -d "$directory" ]; then
    mkdir -p "$destination/modules/$safe"
    find "$directory" -type f \( -iname 'LICENSE*' -o -iname 'LICENCE*' -o -iname 'COPYING*' -o -iname 'NOTICE*' -o -iname 'COPYRIGHT*' \) -print > "$destination/.license-files"
    while IFS= read -r file; do
      [ -f "$file" ] || continue
      relative=${file#"$directory"/}
      mkdir -p "$destination/modules/$safe/$(dirname "$relative")"
      cp "$file" "$destination/modules/$safe/$relative"
      count=$((count + 1))
    done < "$destination/.license-files"
    rm -f "$destination/.license-files"
  fi
  source=module
  if [ -n "$fallbacks" ] && [ -f "$fallbacks/manifest.tsv" ]; then
    while IFS='	' read -r fallback_module fallback_version fallback_file upstream_path source_url source_ref archive_url retrieved sha256; do
      case "$fallback_module" in ''|'#'*) continue ;; esac
      [ "$fallback_module" = "$module" ] && [ "$fallback_version" = "$version" ] || continue
      [ -f "$fallbacks/$fallback_file" ] || {
        echo "missing fallback licence file: $fallback_file" >&2
        exit 1
      }
      target="$destination/modules/$safe/$upstream_path"
      mkdir -p "$destination/modules/$safe/$(dirname "$upstream_path")"
      [ -f "$target" ] || count=$((count + 1))
      cp "$fallbacks/$fallback_file" "$target"
      printf '%s@%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
        "$module" "$version" "$upstream_path" "$source_url" "$source_ref" "$archive_url" "$retrieved" "$sha256" >> "$fallback_records"
      source=fallback
    done < "$fallbacks/manifest.tsv"
  fi
  if [ "$count" -eq 0 ]; then
    source=none
  fi
  printf '%s@%s\t%s\t%s\n' "$module" "$version" "$count" "$source" >> "$modules"
done < "$list"

rm -f "$list"
