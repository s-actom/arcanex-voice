#!/usr/bin/env bash
# Gera o aviso falado da caixa postal (apps/voice/assets/voicemail-notice/<idioma>.wav).
#
# The voicemail notice is prerecorded (decision 0018, option 1A). The voice process does not synthesize
# it, and callers cannot depend on an API key or provider to hear it. This script regenerates the
# notice outside the product and CI. The image includes only the three WAV files.
#
# Use Piper (piper-tts 1.8.0, GPL-3.0) from a disposable Linux Python container. The repository
# includes only its generated audio. The macOS package looks for espeak-ng data at a build machine path
# and fails.
# The voices come from huggingface.co/rhasspy/piper-voices (MIT repository). Dataset licenses were
# checked in MODEL_CARD on November 15, 2026.
# pt-BR: pt_BR-cadu-medium, OHF-Voice/voice-datasets (CC0), fine-tuned on rdh (CC0).
# es: es_ES-davefx-medium, OHF-Voice/voice-datasets (CC0), fine-tuned on rdh (CC0).
# en: en_US-ljspeech-medium, LJ Speech (public domain).
#
# Pede: Docker, ffmpeg e acesso a pypi.org e huggingface.co.
#   bash scripts/aviso-da-caixa-postal/gerar.sh
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
out="$repo/apps/voice/assets/voicemail-notice"
work=${AVISO_WORK:-$(mktemp -d)}
voices="https://huggingface.co/rhasspy/piper-voices/resolve/main"

piper() { # model and output, with speech read from stdin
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

say pt-BR pt/pt_BR/cadu/medium/pt_BR-cadu-medium "No momento, ninguém pode atender. Esta ligação será gravada. Deixe o seu recado depois do sinal."
say en en/en_US/ljspeech/medium/en_US-ljspeech-medium "No one can take your call right now. This call will be recorded. Please leave a message after the tone."
say es es/es_ES/davefx/medium/es_ES-davefx-medium "En este momento, nadie puede atenderle. Esta llamada será grabada. Deje su mensaje después de la señal."
ls -l "$out"
