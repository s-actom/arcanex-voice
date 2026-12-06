# Google Meet audio probe

This manual diagnostic is the first slice in the
[meeting-channel design](../../docs/specs/2026-11-23-canal-de-reunioes.md).
Chromium requests admission as an identifiable AI guest, waits for the host, plays ten seconds of
recorded speech, captures thirty seconds of received audio, and leaves.

The probe runs outside CI and the product images. It uses the dashboard's Playwright dependency
and the voice package's resampler to produce a separate 8 kHz recording.

## Authorized use

The upstream design records a one-time approval for a meeting controlled by that project's owner on
November 26, 2026. A new run requires the current owner's decision and the host's approval. The
script accepts a Google Meet room URL and requires the `--anfitriao-presente` flag. The historical
review of Google's terms and Meet's robots instructions is in the meeting-channel design. The
record is dated and supplies no standing permission to run the probe.

The November 27, 2026 review recorded the following:

- The [Google Terms of Service](https://policies.google.com/terms) dated July 30, 2026 included
  restrictions on automated access that conflicts with machine-readable instructions and on
  bypassing safeguards.
- [Meet's robots file](https://meet.google.com/robots.txt) disallowed crawling by default.
  Exceptions covered the homepage, about pages, `/_meet`, `/_meet/`, `/landing`, and the sitemap.
- The [Meet acceptable use policy](https://support.google.com/meet/answer/9847091) dated
  September 11, 2025 addressed unwanted content created by automated programs.

## What the host does

1. Open a meeting and share the room link with the person running the probe.
2. Stay in the room and admit **Arcanex Voice Probe (IA)**, or the name provided with `--nome`.
   The default lobby wait is five minutes.
3. Listen for ten seconds of English speech from the probe. Record whether the sound was audible
   and whether it cut out.
4. After the probe finishes speaking, talk for approximately twenty seconds. Counting to twenty is
   enough. Recording ends thirty seconds after the probe began speaking.
5. The probe leaves automatically. Confirm whether you heard the full prompt and recognize your
   own speech in the returned audio.

## Command

```sh
pnpm install
pnpm --filter ./apps/panel exec playwright install chromium
pnpm exec tsx scripts/sonda-reuniao/sonda.ts https://meet.google.com/abc-defg-hij --anfitriao-presente
```

| Option | Behavior |
| --- | --- |
| `--nome Lia` | Sets the displayed name. The disclosure suffix remains attached. |
| `--fala a.wav --fala b.wav` | Uses explicitly supplied PCM16 audio files. Total speech is padded or trimmed to ten seconds. |
| `--espera-lobby 300` | Waits for admission from 10 to 1,800 seconds. |
| `--saida <new directory>` | Chooses a fresh output directory. |
| `--com-tela` | Opens Chromium with a visible window. |

Linux can measure the CPU and memory consumed by Chromium. On macOS, the other measurements still
run and the resource metrics are unavailable.

## Output

The command prints the result and writes `relatorio.json` in the output directory. The report
includes the directory in `outDir`.

| Field | What it records |
| --- | --- |
| `admission` | `admitted`, `denied`, `waited_too_long`, or `no_join_button`, plus the wait duration |
| `steps` | Each action, its elapsed time, and whether it succeeded. A failed join also produces `falha.png`. |
| `sent` | Audio level of the sample played into the meeting, stored in `enviada.wav` |
| `heard` | Input levels, fraction with sound, and clipping in the original browser recording and 8 kHz copy |
| `rtc` | Sent and received WebRTC packets, incoming audio tracks, and outbound microphone energy |
| `resources` | Chromium CPU usage as a percentage of one core and memory in the lobby and meeting |

Detecting audio only establishes that signal was present. The host must confirm that they heard
the ten-second sample and recognize their own speech in `escuta-8k.wav`.

## Recordings and access

The output directory can contain the host's voice and image. The probe creates a unique
`$TMPDIR/sonda-reuniao-*` directory unless you supply `--saida`. An explicit path must be new.
The probe stops before opening Chromium if that path already exists, even when it is empty or a
symbolic link. The directory uses mode 0700 and each file uses 0600. Existing files are preserved.

If the host session clears the temporary directory, choose a fresh directory elsewhere. The
output may contain `enviada.wav`, `escuta-original.wav`, `escuta-8k.wav`, `relatorio.json`, and
`falha.png` when admission fails.

Only the host listens to the received recordings. Copy the directory directly to the host's
machine over SSH. Keep audio and screenshots out of email, chat, tracking systems, and Git.
Save the masked report before transfer and delete the source copy after confirming delivery.
The recipient removes their directory after the host answers both questions. Retain the report
with its masked meeting code, such as `abc-****-hij`, and the two human observations.

## Source files

| File | Purpose |
| --- | --- |
| `sonda.ts` | Options, pre-browser checks, and probe execution |
| `pasta.ts` | Private output directory and file creation |
| `meet.ts` | Room URL validation, guest name, and English and Portuguese selectors |
| `pagina.ts` | WebAudio microphone input, mixing incoming tracks, and WebRTC counters |
| `audio.ts` | WAV handling, 8 kHz resampling, and audio levels |
| `processos.ts` | CPU and memory metrics from Linux `/proc` |
| `dependencias.ts` | Uses the dashboard's Playwright installation |
