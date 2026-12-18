# Voice benchmark

This manual benchmark measures streaming transcription in real time using synthetic Brazilian
Portuguese speech and both line types from R12
(`docs/specs/2026-11-14-transcricao-pura.md`, part 1). The same benchmark includes the speech filter
(DESA-10, slice 4) and noisy listening conditions (DESA-24, slices 4 and 5).

The benchmark runs outside CI and the product image. Keep Piper, faster-whisper, and Laya in a
separate virtual environment outside the repository. The scripts use `zod` and `ws` from
`packages/voice-engine` via `dependencias.ts`.

## Files and credentials

- Synthetic audio and raw results, including transcribed text, stay in the temporary
  `$TMPDIR/bancada-de-voz-*` directory. Raw results are in `resultados.json`. The terminal report shows
  aggregate results, total spend, and skipped measurements.
- Retrieve benchmark keys through the Paperclip vault. Pass them in their own `BANCADA_*_API_KEY`
  variables, or `JEV_API_KEY` for Jev. Keep keys out of files, tasks, and comments.
- External adapters redact key values as `***` in errors. `rodada.ts` also redacts values of
  `*_API_KEY` variables in its output. `servicos/externos.test.ts` checks the adapters, and
  `rodada.test.ts` checks the aggregate output with all four keys set to test values.

## Components

| File | Purpose |
|---|---|
| `conjunto/pt-br.json` | Synthetic utterance text, vocabulary terms, numbers, and case tags |
| `conjunto/filtro-pt-br.json` | Synthetic speech-filter dataset (R12, slice 1c). Stores the last agent utterance, transcript excerpt, and expected answer for reading (`leitura`, with a misspelling or no term), background (`fundo`), or end of turn (`terminou`) |
| `filtro.ts` | Validates the filter dataset, builds the same state and three questions for Jev and Laya, and scores them. `filtro.test.ts` uses deliberately incorrect simulated answers |
| `normalizacao.ts`, `metricas.ts` | Normalization for WER and exact name matches, scores, percentiles, and the report table |
| `tempo-real.ts` | Clock-paced delivery in 20 ms chunks, verified against a simulated clock in `tempo-real.test.ts` |
| `linhas.ts` | Narrowband at 8 kHz, with μ-law where OpenAI uses it, and wideband at 16 kHz |
| `voz.ts`, `ruido.ts`, `audio.ts` | Piper speech with voice licenses listed in the source, background chatter, seeded construction noise and music, WAV handling, and RMS-based mixing |
| `orcamento.ts`, `rodada.ts`, `medir.ts` | Shared budget with reservations for in-flight requests, per-item and per-service costs, skipped measurements, and the CLI entry point. `orcamento.test.ts` and `rodada.test.ts` use simulated components |
| `servicos/*.ts` | Measured services discovered by directory. Deepgram, AssemblyAI, and Soniox use WebSockets directly. Each adapter documents its source, date, Portuguese streaming, vocabulary, and pricing |
| `servicos/_externo.ts` | Shared connection, Zod parsing, close timeout, and error redaction. `servicos/externos.test.ts` exercises the external adapters against a simulated WebSocket server in `pnpm verify` |
| `decisores/laya.ts`, `decisores/laya_local.py` | Filter accuracy, latency, and CPU on Laya. The Python helper runs supplied requests. `BANCADA_LAYA_URL` sends the same requests to `deploy/laya/` over HTTP. `laya.test.ts` uses a simulated helper |
| `decisores/jev.ts` | The same filter requests with Jev for accuracy and latency. `jev.test.ts` uses a simulated HTTP server |
| `filtro-na-chamada.ts` | R12 slice 6 measures the product filter's reading and background decisions, p50 and p95, and responses within the 1 s deadline. It uses `deciders/jev.ts` and `speech-filter.ts` with a US$ 0.05 cap. `filtro-na-chamada.test.ts` uses a deliberately imperfect simulated decider |
| `sintetizador.ts` | R5 slice 1a measures ElevenLabs from the first `push` to first audio (p50/p95 for 30 utterances) and compares counted characters with the account's `character_count`. Requires `BANCADA_ELEVENLABS_API_KEY`, `--voz <voice_id>`, and `--teto-usd`. Use `--modelo` to override the default. `sintetizador.test.ts` covers the summary |
| `cerebro-primeiro-texto.ts` | R5 slices 2, 2b, and 2c measure `Brain.chat` to first text (p50/p95 for 30 short synthetic requests without tools). OpenAI, OpenRouter, DeepSeek, Anthropic, and Gemini use their respective `BANCADA_*_API_KEY` variables. The Anthropic and Gemini defaults in the benchmark are `claude-haiku-4-5-20251001` and `gemini-2.5-flash-lite`. Cancel each request at first text. A missing key prints "not measured" and exits 0. Use repeatable `--modelo openai=gpt-4.1-mini` and `--limite N`. `cerebro-primeiro-texto.test.ts` covers the report |
| `reducao-de-ruido.ts`, `reducao_de_ruido.py` | Local noise reduction benchmark at 8 kHz. Each candidate runs in its own process. Test RNNoise and both variants of DeepFilterNet, or opt into SpeexDSP |
| `regua-da-reducao.ts` | Quiet speech loss by frame and whole utterance, quiet speech in noise, noise reduction, delay, and per-chunk time. Mean frame loss above 1 dB fails |
| `barulho-no-provedor.ts`, `plano-do-barulho.ts`, `ambiente-barulhento.ts` | DESA-24 slice 5 measures provider response time, false interruption, and long speech with the silence guard. The plan uses `cadu` utterances, construction noise, music, chatter, and "uhum". The entry point uses the OpenAI Realtime and Gemini Live engines, Piper, and the system clock. `barulho-no-provedor.test.ts` uses simulated sessions and a simulated clock |

## Set up the environment

The test VPS had no compiler or `pip`. This setup worked on 2026-11-14.

```bash
mkdir -p /tmp/bancada-env && cd /tmp/bancada-env
python3 -m venv --without-pip venv
curl -sL https://bootstrap.pypa.io/get-pip.py | ./venv/bin/python
./venv/bin/pip install piper-tts faster-whisper laya
./venv/bin/pip install torch --index-url https://download.pytorch.org/whl/cpu
mkdir vozes && cd vozes
for v in cadu/medium jeff/medium faber/medium edresson/low; do
  n=pt_BR-$(echo $v | tr / -)
  for e in onnx onnx.json; do
    curl -sLO "https://huggingface.co/rhasspy/piper-voices/resolve/main/pt/pt_BR/$v/$n.$e"
  done
done
```

## Run the transcription and filter benchmarks

```bash
export BANCADA_PIPER=/tmp/bancada-env/venv/bin/piper
export BANCADA_VOZES=/tmp/bancada-env/vozes
export BANCADA_PYTHON=/tmp/bancada-env/venv/bin/python
export HF_HOME=/tmp/bancada-env/hf          # Whisper and Laya model weights
# Set only the keys delivered through a private channel (DESA-19, decision 2).
# export BANCADA_OPENAI_API_KEY=...  BANCADA_GEMINI_API_KEY=...
# Retrieve external provider and Jev keys from the Paperclip vault (R12, slice 1b).
# export BANCADA_DEEPGRAM_API_KEY=...  BANCADA_ASSEMBLYAI_API_KEY=...  BANCADA_SONIOX_API_KEY=...
# export JEV_API_KEY=...

pnpm exec tsx scripts/bancada-de-voz/medir.ts --teto-usd 0 --decisor laya
```

The external providers use the R12 budget of US$ 10, shared with DESA-10.

```bash
pnpm exec tsx scripts/bancada-de-voz/medir.ts --teto-usd 10 --servicos deepgram,assemblyai,soniox
```

For Jev alone, use its US$ 1 cap and leave the external transcription keys unset. The benchmark
skips audio generation if none of the selected transcription services can run.

```bash
pnpm exec tsx scripts/bancada-de-voz/medir.ts --teto-usd 1 --servicos deepgram,assemblyai,soniox --decisor jev
```

| Option | Value |
|---|---|
| `--teto-usd` | Required budget in US dollars. Use `0` for free services |
| `--servicos` | Comma-separated transcription service IDs, for example `whisper-local,openai-hoje` |
| `--linhas` | `estreita` for narrowband, `larga` for wideband, or both |
| `--vocabulario` | `com` with vocabulary, `sem` without vocabulary, or both |
| `--casos` | Comma-separated transcription case tags, for example `nomes,ruido` |
| `--limite` | First N transcription utterances after case filtering |
| `--decisor` | `laya`, `jev`, or `laya,jev`. Each runs the full filter dataset regardless of `--casos` or `--limite` |

"Not measured" lists services with missing keys and cases skipped at the budget cap. The report
gives total and per-service spend. Each paid case reserves its worst-case cost before starting.
AssemblyAI bills by session duration. Soniox's pricing page did not specify the basis when checked.
Both use a higher worst-case rate (`tetoUsdPorMinuto`). Jev reserves one token per request byte plus
a fixed allowance. If actual cost exceeds the reservation, the benchmark stops new work, waits
for in-flight requests, and reports the excess.

To measure the Laya service instead of the Python helper (R12, slice 8a), bind the container to
loopback and set `BANCADA_LAYA_URL`. It takes precedence over `BANCADA_PYTHON`. The report reads CPU
and memory from the service's `/health` endpoint.

```bash
docker build --target laya -t deskvoice-laya:local deploy/laya
docker run -d --rm --name laya-bancada -p 127.0.0.1:8000:8000 --cpus 3 --memory 3g -e LAYA_THREADS=3 deskvoice-laya:local
BANCADA_LAYA_URL=http://127.0.0.1:8000 pnpm exec tsx scripts/bancada-de-voz/medir.ts --teto-usd 0 --servicos nenhum --decisor laya
```

### Measurement method

- Send 20 ms chunk `i` at `start + (i + 1) × 20 ms` on an absolute schedule. Send another 3 s of
  silence or the same noise after speech so the service closes the turn on its own.
- Find speech boundaries in the clean synthetic audio before mixing. Use 10 ms frames within
  40 dB of peak level.
- Measure partial latency from speech start to the first partial transcript or the first text
  notification for engines that provide notifications only.
- Deepgram final segments are `Results` with `is_final`. AssemblyAI reports the formatted final
  `Turn`, so formatting time is included. Soniox groups all tokens up to `<end>` into one segment
  so a word split across tokens stays whole.
- Measure final latency from end of speech to the last final segment. After 8 s from the last
  audio without a final result, count all words as deletions in the WER.
- The raw result records bytes and duration delivered, total send delay, worst per-chunk delay,
  and worst clock delay while waiting for the final result. If any delay exceeds
  `LIMITE_FORA_DO_RITMO_MS` (100 ms), report the item under "Off schedule" and include it only in WER,
  excluding it from latencies and the "No final result" count. CPU contention on a shared VPS
  is a common cause.
- WER divides total word edits by total words in the group after `normalizacao.ts`. Name accuracy
  counts utterances where every marked term matches exactly. "Mendonca" counts as an error.
- Mix construction noise, music, and synthetic background conversation at 15, 5, and 0 dB relative
  to speech-segment RMS. The three background voices differ from the main utterance voice. The
  report includes observed ratios. Results by voice use four Piper voices, without a regional
  accent comparison.
- For Jev and Laya, run the three-question batch and the single item question with the same agent
  and caller state. At concurrency 1 and 3, each simulated call runs the full request list.
  Exclude the first three warm-up requests. Jev latency covers the HTTP round trip from the VPS.
  Laya latency measures `predict` on CPU.
- Score only the item's target question. Use 0.5 for "yes" on background and end of turn. On the
  background question, "yes" means the speech came from someone on the call. For reading, score
  the expected vocabulary term or `nenhum` when no term applies. The options are the four
  vocabulary terms closest to any one-to-four-word span in the excerpt, listed alphabetically,
  plus `nenhum`. The report counts how often the expected term was offered.
- Report two kinds of high-confidence mistakes separately. These are caller speech flagged as
  background and reading decisions that would replace text with a wrong term at 0.8 or higher.

## Noise reduction (DESA-24, slices 4 and 4b)

This offline run measures what each open candidate would do on a VPS at 8 kHz, before sending audio
to a provider. It does not activate any candidate in the product and requires no API key.

### Set up the candidates

DeepFilterNet 0.5.6 imports `torchaudio.backend`, which was removed in torchaudio 2.2. Use a separate
environment with torch and torchaudio 2.1. The setup below worked with binary wheels and no compiler
on 2026-11-15.

```bash
cd /tmp/bancada-env
python3 -m venv --without-pip venv-reducao
curl -sL https://bootstrap.pypa.io/get-pip.py | ./venv-reducao/bin/python
./venv-reducao/bin/pip install --only-binary=:all: speexdsp-ns pyrnnoise
./venv-reducao/bin/pip install --only-binary=:all: torch==2.1.2 torchaudio==2.1.2 --index-url https://download.pytorch.org/whl/cpu
./venv-reducao/bin/pip install --only-binary=:all: deepfilternet
```

DeepFilterNet3 downloads its weights to `$XDG_CACHE_HOME/DeepFilterNet` on first use. The report
gives the load error for any candidate it cannot start. The torch package processes whole audio
files. For streaming, the benchmark loads the project's prebuilt Rust LADSPA plug-in through
Python's `ctypes`. It processes 10 ms frames and ships the low-latency DeepFilterNet3 model.

```bash
mkdir -p /tmp/bancada-env/df-ladspa && cd /tmp/bancada-env/df-ladspa
gh release download v0.5.6 -R Rikorose/DeepFilterNet -p 'libdeep_filter_ladspa-0.5.6-x86_64-unknown-linux-gnu.so'
sha256sum libdeep_filter_ladspa-0.5.6-x86_64-unknown-linux-gnu.so   # 2ca3205c2911… on 2026-11-15
```

### Run

```bash
export BANCADA_PIPER=/tmp/bancada-env/venv/bin/piper
export BANCADA_VOZES=/tmp/bancada-env/vozes
export BANCADA_REDUCAO_PYTHON=/tmp/bancada-env/venv-reducao/bin/python
export XDG_CACHE_HOME=/tmp/bancada-env/cache
export BANCADA_DF_LADSPA=/tmp/bancada-env/df-ladspa/libdeep_filter_ladspa-0.5.6-x86_64-unknown-linux-gnu.so

pnpm exec tsx scripts/bancada-de-voz/reducao-de-ruido.ts
```

Use `--candidatos rnnoise,deepfilternet-fluxo,deepfilternet` to select candidates (these are the
defaults). Add `speexdsp` to include it. Use `--frases 12` for the first 12 dataset utterances.

### Measurement method

- Generate `cadu` utterances with 2.5 s of leading and 1.5 s of trailing audio. Resample speech and
  noise to 8 kHz with the narrowband path in `linhas.ts`. Use `misturar` to mix 15, 5, and 0 dB ratios
  relative to speech RMS. The report includes observed ratios.
- RNNoise and DeepFilterNet run at 48 kHz. Include the CPU cost of both rate conversions using
  the product's `resample`. A control run does only the 8→48→8 kHz conversion.
- Total delay includes the candidate frame, output delay measured by correlation, model
  lookahead not present in the output, and streaming lookahead for both rate conversions (half
  the `resample` kernel width).
- Whole-audio CPU is candidate process CPU plus Node conversion CPU, divided by seconds of audio.
  Model loading is excluded. The torch variant appears as "whole audio" in the delay table.
- Streaming CPU in slice 4b measures 20 ms chunks sequentially, keeping state between chunks as
  the bridge does. Record wall time and process CPU across all threads, including the two
  chunk-by-chunk `resample` calls. Report per-chunk mean and p99 and the fraction of one CPU core
  per second of audio across the run. The other tables use whole-file conversions as in slice 4.
- The LADSPA plug-in runs a separate processing thread. It checks output every 2 ms, so the wall
  time includes this wait and some CPU time can land in the next chunk without changing the mean.
  Each clip gets a fresh plug-in in a child process because its thread does not stop on its own.
  A clip that takes longer to process than its duration can trigger a warning and a mid-clip delay
  change. Retry it up to four times and use only a warning-free output for signal measurements.
  The CPU table counts warnings, retried clips, clips that never passed, and time for all attempts.
- Noise reduction compares input and output energy in noise-only segments before and after the
  utterance. Exclude the first second for adaptation. Average the dB values across utterances.
- For whole-utterance quiet-speech loss, compare input and delay-aligned output energy at −20 dB
  and −30 dB relative to full scale. Report the mean and worst utterance. Slice 4 failed candidates
  above 1 dB on any utterance. The whole-utterance measure can hide weak syllables behind strong
  ones, so it remains in the table for comparison.
- For the pass/fail measure in slice 4b, take the weakest quarter of 20 ms speech frames within
  30 dB of the strongest clean frame. Compute energy loss per frame and average across frames for
  each clip. If a frame goes silent, report infinite loss, the silent share, and mean loss for the
  other frames. Mean loss above 1 dB at either level fails. `regua-da-reducao.test.ts` covers a
  filter that mutes frames more than 12 dB below the strongest and passes the whole-utterance
  measure.
- For quiet speech in noise, mix construction noise, music, and chatter at 15, 5, and 0 dB relative
  to quiet speech. Use the same frames and the delay measured without noise. Run each mix twice,
  once with the original noise and once with inverted noise. Averaging the two outputs isolates
  speech (phase inversion, Hagerman and Olofsson, 2004). Loss is zero without noise reduction.
  The test catches a filter that leaves noise and cuts weak speech by 6 dB at all three ratios.
  Mean loss above 1 dB appears in bold.

## Provider benchmark in noise (DESA-24, slice 5)

Compare `normal` and `noisy` values of `listeningEnvironment` in OpenAI Realtime and Gemini Live,
with and without the silence guard. The design is in
`docs/specs/2026-11-14-ambiente-barulhento.md` (PR #182). The benchmark uses
`apps/voice/src/silence-guard.ts` with the product timeouts and connects it as `call-session.ts`
does. Noise reduction stays off.

The recorded plan awaits the paid run under DESA-24 request 2 and a private key for each engine.
When a key is missing the engine reports "API key missing" and skips audio and session creation
at zero cost.

### Run

```bash
export BANCADA_PIPER=/tmp/bancada-env/venv/bin/piper
export BANCADA_VOZES=/tmp/bancada-env/vozes
# Use keys delivered privately for this benchmark. Keep other programs' keys separate.
# export BANCADA_OPENAI_API_KEY=...  BANCADA_GEMINI_API_KEY=...

pnpm exec tsx scripts/bancada-de-voz/ambiente-barulhento.ts --teto-usd 0
```

DESA-45 records a US$ 5 cap shared with R3 slice 4. The combined worst case for both engines is
US$ 5.62. Run Gemini first, then use the remaining budget for OpenAI.

```bash
# 1. Gemini. Worst case US$ 1.30. TETO_GEMINI is US$ 5 less actual spend for R3 slice 4.
pnpm exec tsx scripts/bancada-de-voz/ambiente-barulhento.ts --motores gemini-hoje --teto-usd "$TETO_GEMINI"
# 2. OpenAI. TETO_OPENAI is US$ 5 less actual R3 and Gemini spend.
pnpm exec tsx scripts/bancada-de-voz/ambiente-barulhento.ts --motores openai-hoje --teto-usd "$TETO_OPENAI"
```

Use `--motores openai-hoje,gemini-hoje`, `--frases 1` for the number of dataset utterances per noise
type and level, `--niveis 15,5,0`, and `--partes resposta,interrupcao,longa`. The budget cap
`--teto-usd` is required. The Markdown report includes the date, model, date pricing was checked,
number of utterances, three tables, spend, and the stopping point if the cap was reached.

An offline plan generated on 2026-11-15 had 82 items per engine with `--frases 1` (worst case
US$ 4.32 on OpenAI and US$ 1.30 on Gemini). With `--frases 2` it had 118 items per engine
(US$ 6.20 and US$ 1.86). The reservation includes the full audio with a 20 s tail and 8 s of
response time before the session opens. Sending stops at the first agent audio, so actual spend
could be lower. The reservation is replaced by the provider's `usage` when closing the session.

### Measurement method

Each item opens a new session with a short-response receptionist prompt and no tools. The
benchmark sends 8 kHz audio in clock-paced 20 ms chunks via `tempo-real.ts`. The engine converts
as needed, including μ-law on OpenAI. Mark a send time more than 100 ms behind schedule as
"Off schedule" and exclude it from latency calculations.

1. **Response.** Play 1 s of noise, the utterance, and 20 s of noise. Measure from the chunk
   containing the last speech sample to first agent audio, then stop sending. An early response
   counts separately and is excluded from latency. No audio within 20 s counts as no response.
   Group by environment, guard, noise, and level. The latency sample for median and p90 excludes
   guard requests to repeat, since that first audio comes from the guard. If the guard only
   closes the turn, count the engine response. "Utterances" is the full group size and
   "Timing sample" is the number used for latency.
2. **False interruption.** Ask the agent to speak for about 10 s via `say`. Send silence until
   it starts, then 12 s of construction noise, music, or chatter at 15, 5, or 0 dB relative to
   caller speech. Alternatively, send three synthetic "uhum" interjections at speech level.
   Count engine `interrupted` events while agent audio would still be playing. Track playback
   duration per chunk and drop remaining audio on interruption, as the bridge does. Ignore
   events while the agent is silent because OpenAI emits one at each detected speech start.
3. **Long utterance.** Join dataset utterances with 0.4 s pauses to exceed 12 s. Use construction
   noise, music, and chatter at 5 dB, with the guard on. Play the full utterance even if the
   agent speaks. Report whether and when the guard acted before speech ended.

After first agent audio, wait up to 8 s for response `usage` before closing the session.

## Measurement limits

- Phase inversion assumes similar treatment of the two mixes. Even at identical noise levels
  and spectra, a frame-based filter can make different decisions and shift the measured speech.
  The benchmark did not quantify that effect. The 30 dB threshold and weakest-quarter split
  are test-verified measurement choices without a listening study.
- The released LADSPA plug-in uses the low-latency model. Streaming cost for the full torch
  DeepFilterNet3 model is unmeasured. Local streaming measurements use files without the
  network or μ-law bridge and give no CPU estimate for simultaneous calls.
- Atypical speech requires an open dataset licensed for this use with stated speaker consent.
  The current dataset has no atypical speech cases.
- The filter dataset uses hand-written mistranscriptions. It does not use actual streaming
  transcription output, including text from a TV, radio, announcement, or another background
  speaker. Each item runs in isolation with one agent utterance. Slice 6 measures how many
  decisions arrive by the deadline.
- The provider benchmark was verified with simulated sessions and a simulated clock. No paid
  provider run was recorded. The US$ 5 budget has only worst-case calculations.
- The provider benchmark omits telephony, the bridge, recordings, and tools. It stops sending
  after first agent audio, so it does not measure subsequent noise during an agent response.
  It copies the product's guard wiring rather than running `call-session.ts` itself.
- Piper's "Uhum." runs at the speech level without a measured equivalent from a real caller.
  Piper speech timing varied by 10 ms between two recordings of the same utterance. The noise
  generator uses a fixed seed.
