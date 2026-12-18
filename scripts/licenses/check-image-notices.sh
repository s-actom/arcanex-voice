#!/usr/bin/env bash
# Verify that an image built from this tree carries the project and dependency notices.
# Usage: scripts/licenses/check-image-notices.sh <image> <panel|voice|routines|laya|wacalls>
set -euo pipefail

image="${1:?usage: check-image-notices.sh <image> <panel|voice|routines|laya|wacalls>}"
variant="${2:?usage: check-image-notices.sh <image> <panel|voice|routines|laya|wacalls>}"

case "$variant" in
  panel|voice|routines|laya|wacalls) ;;
  *)
    echo "::error::unknown image variant: $variant" >&2
    exit 2
    ;;
esac

if [ "$variant" = "laya" ]; then
  docker run --rm --entrypoint sh "$image" -c '
    set -eu
    base="/usr/share/licenses/arcanex-voice"
    python="$base/python"
    for path in \
      "$base/LICENSE" \
      "$base/THIRD_PARTY_NOTICES.md" \
      /usr/share/licenses/laya/LICENSE \
      "$python/inventory.json" \
      "$python/THIRD_PARTY_LICENSES.txt"; do
      if [ ! -s "$path" ]; then
        echo "::error::missing or empty Laya licence file in the image: $path" >&2
        exit 1
      fi
    done
    expected_license_sha256="c0e960d91d9ef5ef63761e66abb45c94bd84d04420832ca5195739c42db4f7d0"
    [ "$(sha256sum "$base/LICENSE" | awk "{print \$1}")" = "$expected_license_sha256" ]
    grep -q "Copyright (c) 2026 Gonçalo Ferro" "$base/LICENSE"
    grep -q "Permission is hereby granted" "$base/LICENSE"
    grep -q "Apache License" /usr/share/licenses/laya/LICENSE
    grep -q "Laya" "$base/THIRD_PARTY_NOTICES.md"
    grep -q "importlib.metadata" "$base/THIRD_PARTY_NOTICES.md"
    grep -q "Base OS" "$base/THIRD_PARTY_NOTICES.md"
    grep -q "\"schema\": \"arcanex-python-license-inventory/1\"" "$python/inventory.json"
    grep -q "\"packages\"" "$python/inventory.json"
    grep -q "\"missing_license_file\"" "$python/inventory.json"
    grep -q "Declared license" "$python/THIRD_PARTY_LICENSES.txt"
    grep -q "Scope: every Python distribution installed" "$python/THIRD_PARTY_LICENSES.txt"
    grep -q "Base OS packages" "$python/THIRD_PARTY_LICENSES.txt"
    grep -q "\"base_os\"" "$python/inventory.json"
    python -I -c "import json; d=json.load(open(\"$python/inventory.json\")); assert d[\"base_os\"][\"enabled\"] and d[\"base_os\"][\"summary\"][\"packages\"] > 0 and d[\"base_os\"][\"summary\"][\"without_license_file\"] == 0 and d[\"base_os\"][\"python_interpreter\"][\"missing_license_file\"] is False"
    find "$python/distributions" -type f | grep -q .
    find "$python/base-os" -type f | grep -q .
  ' sh
  echo "licence notices present: $image (laya)"
  exit 0
fi

if [ "$variant" = "wacalls" ]; then
  docker run --rm --entrypoint sh "$image" -c '
    set -eu
    for path in \
      /usr/share/licenses/wacalls/LICENSE \
      /usr/share/licenses/wacalls/mlow/LICENSE \
      /usr/share/licenses/wacalls/THIRD_PARTY_NOTICES.md \
      /usr/share/licenses/wacalls/MPL-2.0.txt \
      /usr/share/licenses/wacalls/go/MODULES.txt \
      /usr/share/licenses/wacalls/go/FALLBACKS.txt; do
      if [ ! -s "$path" ]; then
        echo "::error::missing or empty WaCalls licence file in the image: $path" >&2
        exit 1
      fi
    done
    grep -q "jotadev66" /usr/share/licenses/wacalls/LICENSE
    grep -q "Permission is hereby granted" /usr/share/licenses/wacalls/mlow/LICENSE
    grep -q "whatsmeow" /usr/share/licenses/wacalls/THIRD_PARTY_NOTICES.md
    grep -q "https://github.com/tulir/whatsmeow/tree/19d61352436f" /usr/share/licenses/wacalls/THIRD_PARTY_NOTICES.md
    grep -q "Mozilla Public License Version 2.0" /usr/share/licenses/wacalls/MPL-2.0.txt
    grep -q "whatsmeow" /usr/share/licenses/wacalls/go/MODULES.txt
    grep -q "Fallback licence files" /usr/share/licenses/wacalls/go/FALLBACKS.txt
    awk -F "\t" "\$0 !~ /^#/ && \$2 == 0 { bad = 1 } END { exit bad }" /usr/share/licenses/wacalls/go/MODULES.txt
    find /usr/share/licenses/wacalls/go/modules -type f | grep -q .
  ' sh
  echo "licence notices present: $image (wacalls)"
  exit 0
fi

base="/usr/share/licenses/arcanex-voice"
required=(
  "$base/LICENSE"
  "$base/CREDITS.md"
  "$base/THIRD_PARTY_NOTICES.md"
  "$base/licenses/MPL-2.0.txt"
  "$base/licenses/LGPL-3.0-or-later.txt"
  "$base/npm/THIRD_PARTY_LICENSES.txt"
  "$base/licenses/npm-resolved/manifest.json"
)
if [ "$variant" = "panel" ]; then
  required+=(
    "$base/OFL-atkinson-hyperlegible.txt"
    "$base/OFL-ibm-plex-mono.txt"
  )
fi

docker run --rm --entrypoint sh \
  -e GATE_BASE="$base" -e GATE_VARIANT="$variant" \
  "$image" -c '
  set -eu
  base="$GATE_BASE"
  variant="$GATE_VARIANT"
  for path in "$@"; do
    if [ ! -s "$path" ]; then
      echo "::error::missing or empty licence file in the image: $path" >&2
      exit 1
    fi
  done
  expected_license_sha256="c0e960d91d9ef5ef63761e66abb45c94bd84d04420832ca5195739c42db4f7d0"
  [ "$(sha256sum "$base/LICENSE" | awk "{print \$1}")" = "$expected_license_sha256" ]
  grep -q "Copyright (c) 2026 Gonçalo Ferro" "$base/LICENSE"
  grep -q "Permission is hereby granted" "$base/LICENSE"
  grep -q "ARCANEX Voice" "$base/CREDITS.md"
  grep -q "whatsmeow" "$base/THIRD_PARTY_NOTICES.md"
  grep -q "https://github.com/tulir/whatsmeow/tree/19d61352436f" "$base/THIRD_PARTY_NOTICES.md"
  grep -q "https://github.com/lovell/sharp-libvips" "$base/THIRD_PARTY_NOTICES.md"
  grep -q "Declared license" "$base/npm/THIRD_PARTY_LICENSES.txt"
  grep -q "Packages without a shipped license file: 0" "$base/npm/THIRD_PARTY_LICENSES.txt"
  if [ "$variant" = "panel" ]; then
    grep -q "SIL Open Font License" "$base/OFL-atkinson-hyperlegible.txt"
    grep -q "SIL Open Font License" "$base/OFL-ibm-plex-mono.txt"
  fi
' sh "${required[@]}"

echo "licence notices present: $image ($variant)"
