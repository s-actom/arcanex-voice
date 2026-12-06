"""
Worker for the voice benchmark’s `whisper-local` service (scripts/bancada-de-voz/servicos/whisper-local.ts).

Run faster-whisper on the CPU in a separate virtual environment outside the product. Exchange
newline-delimited JSON:
  input   {"tipo":"inicio","id":"...","idioma":"pt","vocabulario":["..."]}
          {"tipo":"audio","id":"...","b64":"<mono PCM16 at 16 kHz>"}
          {"tipo":"fim","id":"..."}
  output  {"tipo":"pronto"} | {"tipo":"parcial","id":"...","texto":"..."} | {"tipo":"final","id":"...","texto":"..."}
          {"tipo":"erro","mensagem":"..."}

Whisper has no native streaming mode. The benchmark supplies no advance information about the
end of speech. To produce streaming results:
  - after PARCIAL_S seconds of new audio containing speech, transcribe all pending audio and
    send the partial transcript.
  - run the faster-whisper Silero VAD on pending audio. When speech is followed by SILENCIO_MS
    of silence, transcribe the audio and send the final transcript.
A separate thread reads audio and queues arrivals during transcription. Measured latency includes
that wait, as in a real call.
"""
import base64
import json
import os
import queue
import sys
import threading

import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.vad import VadOptions, get_speech_timestamps

TAXA = 16000
MODELO = os.environ.get("BANCADA_WHISPER_MODELO", "small")
COMPUTO = os.environ.get("BANCADA_WHISPER_COMPUTO", "int8")
FEIXE_FINAL = int(os.environ.get("BANCADA_WHISPER_FEIXE", "5"))
PARCIAL_S = 1.0
SILENCIO_MS = 500
VAD_A_CADA_S = 0.1


def falar(objeto):
    sys.stdout.write(json.dumps(objeto, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def ler(fila):
    for linha in sys.stdin:
        linha = linha.strip()
        if linha:
            fila.put(json.loads(linha))
    fila.put(None)


def main():
    modelo = WhisperModel(MODELO, device="cpu", compute_type=COMPUTO, cpu_threads=os.cpu_count() or 4)
    opcoes_vad = VadOptions(min_silence_duration_ms=SILENCIO_MS, speech_pad_ms=100)
    fila = queue.Queue()
    threading.Thread(target=ler, args=(fila,), daemon=True).start()
    falar({"tipo": "pronto"})

    sessao = None  # {"id", "idioma", "prompt", "pendente": np.float32, "desde_parcial", "desde_vad"}

    def transcrever(audio, feixe):
        segmentos, _ = modelo.transcribe(
            audio, language=sessao["idioma"], beam_size=feixe, initial_prompt=sessao["prompt"], vad_filter=False, condition_on_previous_text=False
        )
        return " ".join(s.text.strip() for s in segmentos).strip()

    while True:
        # Drain the queue before deciding so the decision uses the latest audio.
        mensagens = [fila.get()]
        while True:
            try:
                mensagens.append(fila.get_nowait())
            except queue.Empty:
                break
        for msg in mensagens:
            if msg is None:
                return
            if msg["tipo"] == "inicio":
                vocab = msg.get("vocabulario") or []
                sessao = {
                    "id": msg["id"],
                    "idioma": msg.get("idioma", "pt"),
                    "prompt": ("Nomes e termos: " + ", ".join(vocab) + ".") if vocab else None,
                    "pendente": np.zeros(0, dtype=np.float32),
                    "desde_parcial": 0,
                    "desde_vad": 0,
                }
            elif msg["tipo"] == "fim":
                sessao = None
            elif msg["tipo"] == "audio" and sessao and msg["id"] == sessao["id"]:
                pcm = np.frombuffer(base64.b64decode(msg["b64"]), dtype=np.int16).astype(np.float32) / 32768.0
                sessao["pendente"] = np.concatenate([sessao["pendente"], pcm])
                sessao["desde_parcial"] += len(pcm)
                sessao["desde_vad"] += len(pcm)
        if not sessao or sessao["desde_vad"] < VAD_A_CADA_S * TAXA:
            continue
        sessao["desde_vad"] = 0
        pendente = sessao["pendente"]
        falas = get_speech_timestamps(pendente, opcoes_vad)
        if not falas:
            # Without speech, keep only the latest second to avoid transcribing silence.
            sessao["pendente"] = pendente[-TAXA:]
            sessao["desde_parcial"] = 0
            continue
        fim_da_fala = falas[-1]["end"]
        if len(pendente) - fim_da_fala >= SILENCIO_MS * TAXA / 1000:
            texto = transcrever(pendente[: fim_da_fala + int(0.1 * TAXA)], FEIXE_FINAL)
            falar({"tipo": "final", "id": sessao["id"], "texto": texto})
            sessao["pendente"] = pendente[fim_da_fala:]
            sessao["desde_parcial"] = 0
        elif sessao["desde_parcial"] >= PARCIAL_S * TAXA:
            sessao["desde_parcial"] = 0
            falar({"tipo": "parcial", "id": sessao["id"], "texto": transcrever(pendente, 1)})


if __name__ == "__main__":
    try:
        main()
    except Exception as erro:  # Exit the worker after the benchmark receives the error.
        falar({"tipo": "erro", "mensagem": str(erro)})
        raise
