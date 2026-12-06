#!/usr/bin/env bash
# Generate keypad menu failure prompts at
# apps/voice/assets/ivr-notice/<language>/{no-choice,failed}.wav.
#
# Use the same prerecorded approach as scripts/fala-de-indisponivel/gerar.sh. IVR works without an AI
# key or provider. Each error has a prompt (apps/voice/src/ivr-session.ts).
# no-choice: the caller made no valid choice and the menu will hang up.
# failed: the menu could not answer, for example because it could not read the prompt, has no path to a
# person, or the selected agent went offline.
# The script runs outside the product and CI. Only the six WAV files go into the image.
#
# Use the same Piper release and voices as the voicemail notice (piper-tts 1.8.0, GPL-3.0, kept outside
# the repository). Licenses are listed at huggingface.co/rhasspy/piper-voices.
# pt-BR: pt_BR-cadu-medium. es: es_ES-davefx-medium. en: en_US-ljspeech-medium.
#
# Requires ffmpeg, access to huggingface.co, and Docker with access to pypi.org, or a local Piper
# binary configured through PIPER_BIN (e.g. `pip install piper-tts==1.8.0` in a virtual environment).
# bash scripts/fala-da-ura/gerar.sh
# PIPER_BIN=/path/to/venv/bin/piper bash scripts/fala-da-ura/gerar.sh
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
out="$repo/apps/voice/assets/ivr-notice"
work=${AVISO_WORK:-$(mktemp -d)}
voices="https://huggingface.co/rhasspy/piper-voices/resolve/main"

piper() { # model and output, with speech read from stdin
  if [ -n "${PIPER_BIN:-}" ]; then
    (cd "$work" && "$PIPER_BIN" -m "$1" -f "$2")
    return
  fi
  docker run --rm -i -v "$work:/work" -w /work python:3.12-slim \
    sh -c "pip install -q --root-user-action=ignore piper-tts==1.8.0 >/dev/null && piper -m '$1' -f '$2'"
}

say() { # idioma, caminho da voz, nome da fala, frase
  local lang=$1 voice=$2 kind=$3 text=$4 name
  name=$(basename "$voice")
  for ext in onnx onnx.json; do
    [ -f "$work/$name.$ext" ] || curl -sfL -o "$work/$name.$ext" "$voices/$voice.$ext"
  done
  printf '%s' "$text" | piper "$name.onnx" "$lang-$kind.wav"
  mkdir -p "$out/$lang"
  # Telephony format: mono PCM16 at 8 kHz, with a 44-byte header and no metadata.
  ffmpeg -loglevel error -y -i "$work/$lang-$kind.wav" -ac 1 -ar 8000 -c:a pcm_s16le -map_metadata -1 -fflags +bitexact -flags:a +bitexact "$out/$lang/$kind.wav"
}

pt=pt/pt_BR/cadu/medium/pt_BR-cadu-medium
en=en/en_US/ljspeech/medium/en_US-ljspeech-medium
es=es/es_ES/davefx/medium/es_ES-davefx-medium

say pt-BR "$pt" no-choice "Não recebemos uma opção válida. A ligação vai ser encerrada."
say pt-BR "$pt" failed "Não foi possível completar a sua ligação agora. Por favor, tente mais tarde."
say en "$en" no-choice "We did not receive a valid option. The call will now end."
say en "$en" failed "We could not complete your call right now. Please try again later."
say es "$es" no-choice "No recibimos una opción válida. La llamada va a terminar."
say es "$es" failed "No fue posible completar su llamada ahora. Por favor, inténtelo más tarde."
ls -lR "$out"
