#!/usr/bin/env bash
# Generate the notice for a suspended organization at
# apps/voice/assets/unavailable-notice/<language>.wav.
#
# Use the same prerecorded approach as scripts/aviso-da-caixa-postal/gerar.sh. A suspended organization
# does not start a voice engine, so the notice cannot depend on a key or provider. The reason is
# private to the agency and its client
# (docs/specs/2026-11-17-varias-organizacoes-e-administracao-da-instalacao.md, section 3.3). The script
# runs outside the product and CI. Only the three WAV files go into the image.
#
# Use the same Piper release and voices as the voicemail notice (piper-tts 1.8.0, GPL-3.0, kept outside
# the repository). Licenses are listed at huggingface.co/rhasspy/piper-voices.
# pt-BR: pt_BR-cadu-medium. es: es_ES-davefx-medium. en: en_US-ljspeech-medium.
#
# Requires ffmpeg, access to huggingface.co, and Docker with access to pypi.org, or a local Piper
# binary configured through PIPER_BIN (e.g. `pip install piper-tts==1.8.0` in a virtual environment).
# bash scripts/fala-de-indisponivel/gerar.sh
# PIPER_BIN=/path/to/venv/bin/piper bash scripts/fala-de-indisponivel/gerar.sh
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
out="$repo/apps/voice/assets/unavailable-notice"
work=${AVISO_WORK:-$(mktemp -d)}
voices="https://huggingface.co/rhasspy/piper-voices/resolve/main"

piper() { # modelo, saída; a frase vem pela entrada
  if [ -n "${PIPER_BIN:-}" ]; then
    (cd "$work" && "$PIPER_BIN" -m "$1" -f "$2")
    return
  fi
  docker run --rm -i -v "$work:/work" -w /work python:3.12-slim \
    sh -c "pip install -q --root-user-action=ignore piper-tts==1.8.0 >/dev/null && piper -m '$1' -f '$2'"
}

say() { # idioma, caminho da voz, frase
  local lang=$1 voice=$2 text=$3 name
  name=$(basename "$voice")
  for ext in onnx onnx.json; do
    [ -f "$work/$name.$ext" ] || curl -sfL -o "$work/$name.$ext" "$voices/$voice.$ext"
  done
  printf '%s' "$text" | piper "$name.onnx" "$lang.wav"
  # Telephony format: mono PCM16 at 8 kHz, with a 44-byte header and no metadata.
  ffmpeg -loglevel error -y -i "$work/$lang.wav" -ac 1 -ar 8000 -c:a pcm_s16le -map_metadata -1 -fflags +bitexact -flags:a +bitexact "$out/$lang.wav"
}

mkdir -p "$out"
say pt-BR pt/pt_BR/cadu/medium/pt_BR-cadu-medium "Este número está temporariamente indisponível. Por favor, tente mais tarde."
say en en/en_US/ljspeech/medium/en_US-ljspeech-medium "This number is temporarily unavailable. Please try again later."
say es es/es_ES/davefx/medium/es_ES-davefx-medium "Este número no está disponible temporalmente. Por favor, inténtelo más tarde."
ls -l "$out"
