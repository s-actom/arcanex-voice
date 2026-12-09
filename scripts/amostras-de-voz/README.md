# Voice samples and OpenAI transcription benchmark

DESA-398 proposed versioned voice samples (D1 = A), using OpenAI as an interim transcriber if its
p95 stays within 700 ms (D2 = B), and a US$ 2 sample budget. This guide records the proposed steps
for the project owner. Both commands are manual and run outside CI and the product image. Use only your own
account keys and keep them out of files, tasks, and comments.

## Set up the Mac

Run from the repository root with the project's Node and pnpm versions.

```bash
pnpm install
brew install ffmpeg          # The sample script checks for libmp3lame before making requests.
```

Read keys into variables for this terminal window. The scripts use dedicated variables, including
a separate `BANCADA_OPENAI_API_KEY` for the benchmark.

```bash
read -rs AMOSTRAS_OPENAI_API_KEY && export AMOSTRAS_OPENAI_API_KEY
read -rs AMOSTRAS_GEMINI_API_KEY && export AMOSTRAS_GEMINI_API_KEY
```

Paste a key and press Enter. `read -rs` keeps it off the display and out of shell history.

## Generate samples within US$ 2

```bash
pnpm exec tsx scripts/amostras-de-voz/gerar.ts --teto-usd 2
```

- Each of the 30 Gemini Live and 10 OpenAI Realtime voices gets one request in each of the three
  languages. It uses the engine's default call model and the fixed phrase from [FONTES.md](FONTES.md).
- The outputs are MP3 files at `apps/panel/public/voice-samples/<engine>/<voice>.<language>.mp3` and
  `manifesto.json` at the root of that directory. Use `--saida <directory>` to change the destination.
- The script reserves the worst case before each request (US$ 0.22 for OpenAI and US$ 0.04 for
  Gemini, allowing up to 20 seconds of speech plus token headroom). The 120 reservations would total
  US$ 10.26, but each reservation is replaced by the provider's actual `usage` when the request
  closes. An incomplete response retains the worst-case estimate because reported usage may be
  partial. The script skips the first request that exceeds the remaining budget and all following
  requests. The estimated total of US$ 0.60 was unmeasured when this procedure was prepared.
- The terminal report gives total spend, spend per provider, skipped requests, and a `sample` snippet
  for each engine. A provider with an unset key reports "Not generated. API key missing" and makes
  no requests. The other provider can still run.
- A transcript mismatch gets a `<voice>.<language>.divergente.mp3` filename and status `divergente`
  in the manifest. The `sample` snippet excludes it.

To retry one engine or voice, use `--motores openai-realtime` or `--vozes marin,cedar`. The manifest
keeps other samples. The US$ 2 cap is shared by all sample runs. Pass `--teto-usd` the difference
between US$ 2 and the first run's "Total spend" on a retry.

## Measure OpenAI's transcriber

The [R12 benchmark](../bancada-de-voz/README.md) measures `gpt-4o-mini-transcribe` in a
`gpt-realtime-2.1` narrowband session (8 kHz) at real-time delivery speed.

### Install the Piper voices on the Mac

This measurement uses Piper and four voices. The faster-whisper and Laya setup is optional for
other measurements. Start in the repository root.

```bash
RAIZ=$(pwd)
mkdir -p ~/bancada-env && cd ~/bancada-env
python3 -m venv venv
./venv/bin/pip install piper-tts
mkdir -p vozes && cd vozes
for v in cadu/medium jeff/medium faber/medium edresson/low; do
  n=pt_BR-$(echo $v | tr / -)
  for e in onnx onnx.json; do
    curl -sLO "https://huggingface.co/rhasspy/piper-voices/resolve/main/pt/pt_BR/$v/$n.$e"
  done
done
cd "$RAIZ"
```

### Run

Use the same OpenAI key in the benchmark's environment variable for this terminal session.

```bash
export BANCADA_PIPER=~/bancada-env/venv/bin/piper
export BANCADA_VOZES=~/bancada-env/vozes
export BANCADA_OPENAI_API_KEY="$AMOSTRAS_OPENAI_API_KEY"

pnpm exec tsx scripts/bancada-de-voz/medir.ts --teto-usd 2.5 --servicos openai-hoje --linhas estreita
```

The budget estimate uses 87 cases. There are 24 utterances, with six voice cases each rendered by
four voices and five noise cases each mixed with construction noise, music, and conversation at
15, 5, and 0 dB. Each has 0.5 seconds before speech, about 3 seconds of speech, and 3 seconds after
speech. This gives about 9.7 minutes of audio, or 19.5 minutes with and without vocabulary. At the
benchmark's worst case of US$ 0.10 per minute, the estimate is US$ 1.95. The US$ 2.50 cap allows
longer utterances. If it runs out, "Not measured" gives the stopping point.

### Check the p95

Use `openai-hoje`, line `estreita`, case `todos`, in the "Final p50/p95 (ms)" column. The p95 must
be 700 ms or lower for D2 = B. Return both rows, with and without vocabulary. If only one meets
the target, the architect decides. The "No final result" and "Off schedule" columns show excluded
cases. If many cases are off schedule, close other workloads before running again.

## Share the results

Use a PR against `main` or attach these items to DESA-397.

1. MP3s under `apps/panel/public/voice-samples/<engine>/`, excluding `*.divergente.mp3`.
2. The directory's `manifesto.json`.
3. The aggregate benchmark table, spend, and "Not measured" section. Raw transcripts stay in the
   temporary `resultados.json` printed by the benchmark.

Both scripts redact `*_API_KEY` values as `***`. Check the sample output before sharing it.

```bash
for k in "$AMOSTRAS_OPENAI_API_KEY" "$AMOSTRAS_GEMINI_API_KEY"; do
  [ -n "$k" ] && grep -rlF -- "$k" apps/panel/public/voice-samples && echo "STOP: API key found in the output"
done
```

Close the terminal window to clear its environment variables.

## Tests

`amostras.test.ts` uses a simulated voice engine. `motores.test.ts` connects both product engines
to simulated providers from `packages/voice-engine`. Both run in `pnpm verify` without live
credentials or providers. The tests cover the budget cap, missing keys, redaction, exclusion of
mismatched and cut-off samples from the snippet, and engine default models.

## Measurement limits at the time of the proposal

- The US$ 0.60 sample estimate assumes about four seconds of speech per sample at the listed model
  rates. No paid request was sent for this estimate.
- The worst-case budget assumes 100 audio tokens per second of speech. It was not checked against
  a bill. If actual usage exceeds a reservation, the script stops new requests and reports the
  excess.
- The script closes the session after 20 seconds of speech. Charges after closure are unmeasured.
  Without timely usage, the script accounts for the full worst case.
- The estimated 19.5 minutes of benchmark audio came from text length rather than generated Piper
  clips. Piper installation was tested on a Linux VPS. The two commands had not run on a Mac.
- Compliance with the exact-utterance request and the number of `divergente` results were unknown.
