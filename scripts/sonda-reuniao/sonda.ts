// Meet probe (R15, design slice 1 in docs/specs/2026-11-23-canal-de-reunioes.md).
//
// Headless Chromium joins Google Meet through its link as guest “Nome (IA)”, waits for the host to
// admit it, plays 10 s of recorded speech, records 30 s of incoming audio, and leaves. Measure
// admission, Chromium CPU and memory, and audio levels in both directions.
//
// Owner decision (request 3, November 26, 2026): run once in a meeting we control with the owner as
// host. Meet’s robots.txt blocks the meeting URL (design section 2.4). Require
// `--anfitriao-presente` and do not run in anyone else’s meeting.
//
// Usage (Linux can measure CPU and memory. macOS measures the remaining metrics):
//   pnpm --filter ./apps/panel exec playwright install chromium   # once
//   pnpm exec tsx scripts/sonda-reuniao/sonda.ts https://meet.google.com/abc-defg-hij --anfitriao-presente \
//     [--nome Sonda] [--fala a.wav --fala b.wav] [--espera-lobby 300] [--saida /tmp/pasta-nova] [--com-tela]
//
// Report measurements. Establish the audio result by listening at both ends because the named
// design failure is reporting success when nobody heard audio.
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { audioStats, concat, downsample, fitTo, readWav, writeWav, type AudioStats, type Pcm } from "./audio";
import { loadPlaywright } from "./dependencias";
import { displayName, join, leave, maskCode, meetingCode, type Admission, type Step } from "./meet";
import { pageScript, type RtcNumbers } from "./pagina";
import { createOutDir, writePrivate } from "./pasta";
import { canMeasure, CLOCK_TICKS, PAGE_BYTES, sampleChildren, summarize, type Sample, type Usage } from "./processos";

const ROOT = new URL("../../", import.meta.url);
/** Play the two English service notices in sequence and pad them to ten seconds. */
const DEFAULT_SPEECH = ["apps/voice/assets/unavailable-notice/en.wav", "apps/voice/assets/ivr-notice/en/no-choice.wav"];
const SPEAK_SECONDS = 10;
const LISTEN_SECONDS = 30;
const VOICE_RATE = 8000;

export interface ProbeOptions {
  link: string;
  name: string;
  hostPresent: boolean;
  speech: string[];
  lobbyWaitSeconds: number;
  /** The `--saida` path must not already exist. Without it, create a directory under TMPDIR. */
  outDir?: string;
  headed: boolean;
}

export function parseOptions(argv: string[]): ProbeOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      nome: { type: "string", default: "Arcanex Voice Probe" },
      "anfitriao-presente": { type: "boolean", default: false },
      fala: { type: "string", multiple: true },
      "espera-lobby": { type: "string", default: "300" },
      saida: { type: "string" },
      "com-tela": { type: "boolean", default: false },
    },
  });
  const lobby = Number(values["espera-lobby"]);
  if (!Number.isInteger(lobby) || lobby < 10 || lobby > 1800) throw new Error("--espera-lobby accepts 10 to 1800 seconds");
  return {
    link: positionals[0] ?? "",
    name: displayName(values.nome),
    hostPresent: values["anfitriao-presente"],
    speech: values.fala?.length ? values.fala : DEFAULT_SPEECH.map((file) => new URL(file, ROOT).pathname),
    lobbyWaitSeconds: lobby,
    outDir: values.saida,
    headed: values["com-tela"],
  };
}

/**
 * Reject invalid input before opening a browser. Return the reason, or null when the probe can
 * proceed.
 */
export function refusal(options: ProbeOptions): string | null {
  if (!meetingCode(options.link)) return "Enter a Google Meet room URL, such as https://meet.google.com/abc-defg-hij.";
  if (!options.hostPresent) return "--anfitriao-presente is required. Run the probe only in an authorized meeting with the host present to admit it.";
  return null;
}

export interface ProbeReport {
  platform: "meet";
  outDir: string;
  meeting: string;
  displayName: string;
  browser: { version: string; headless: boolean };
  admission: { result: Admission; askedAtMs?: number; answeredAtMs?: number; waitMs?: number };
  steps: Step[];
  sent?: { file: string; stats: AudioStats };
  heard?: { fileNative: string; file8k: string; stats: AudioStats; stats8k: AudioStats };
  rtc?: RtcNumbers;
  resources: { whileWaiting: Usage | null; inMeeting: Usage | null; note: string };
  humanCheck: string[];
  notMeasured: string[];
}

export async function runProbe(options: ProbeOptions): Promise<ProbeReport> {
  const started = performance.now();
  const now = (): number => Math.round(performance.now() - started);
  const outDir = createOutDir(options.outDir);
  const out = (file: string): string => path.join(outDir, file);
  const speech: Pcm = fitTo(concat(options.speech.map((file) => readWav(readFileSync(file)))), SPEAK_SECONDS);
  writePrivate(out("enviada.wav"), writeWav(speech));

  const steps: Step[] = [];
  const samples: Array<Sample & { phase: "waiting" | "meeting" }> = [];
  let phase: "waiting" | "meeting" = "waiting";
  const measuring = canMeasure();
  const timer = measuring ? setInterval(() => samples.push({ ...sampleChildren(now()), phase }), 1000) : undefined;

  const { chromium } = loadPlaywright();
  const browser = await chromium
    .launch({
      headless: !options.headed,
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--lang=en"],
    })
    .catch((error: unknown) => {
      if (timer) clearInterval(timer);
      throw error;
    });
  const report: ProbeReport = {
    platform: "meet",
    outDir,
    meeting: maskCode(meetingCode(options.link)!),
    displayName: options.name,
    browser: { version: browser.version(), headless: !options.headed },
    admission: { result: "no_join_button" },
    steps,
    resources: { whileWaiting: null, inMeeting: null, note: "" },
    humanCheck: [
      `Did the host hear all ${SPEAK_SECONDS} seconds of the sample? Note any cutouts.`,
      `Can the host recognize their speech in ${out("escuta-8k.wav")}? Compare it with the original recording in ${out("escuta-original.wav")}.`,
    ],
    notMeasured: [],
  };
  try {
    const context = await browser.newContext({ locale: "en", permissions: ["microphone", "camera"] });
    await context.addInitScript({ content: pageScript() });
    const page = await context.newPage();
    report.admission.result = await join(page, options.link, options.name, options.lobbyWaitSeconds * 1000, now, steps);
    const asked = steps.find((s) => s.name === "pediu_para_entrar" && s.ok);
    const answered = steps.find((s) => s.name === "resposta_do_anfitriao");
    if (asked) report.admission.askedAtMs = asked.atMs;
    if (asked && answered) Object.assign(report.admission, { answeredAtMs: answered.atMs, waitMs: answered.atMs - asked.atMs });
    if (report.admission.result !== "admitted") {
      const shot = await page.screenshot().catch(() => undefined);
      if (shot) writePrivate(out("falha.png"), shot);
      return report;
    }
    phase = "meeting";
    await page.evaluate(() => window.__sonda!.startRecording());
    const listenStarted = performance.now();
    await page.evaluate(([b64, rate]: readonly [string, number]) => window.__sonda!.play(b64, rate), [Buffer.from(speech.samples.buffer, speech.samples.byteOffset, speech.samples.byteLength).toString("base64"), speech.sampleRate] as const);
    steps.push({ name: "tocou_a_fala", atMs: now(), ok: true });
    await page.waitForTimeout(Math.max(0, LISTEN_SECONDS * 1000 - (performance.now() - listenStarted)));
    const capture = await page.evaluate(() => window.__sonda!.stopRecording());
    report.rtc = await page.evaluate(() => window.__sonda!.rtc());
    const raw = Buffer.from(capture.base64, "base64");
    const heard: Pcm = { sampleRate: capture.sampleRate, samples: new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2) };
    const heard8k = downsample(heard, VOICE_RATE);
    writePrivate(out("escuta-original.wav"), writeWav(heard));
    writePrivate(out("escuta-8k.wav"), writeWav(heard8k));
    report.sent = { file: out("enviada.wav"), stats: audioStats(speech) };
    report.heard = { fileNative: out("escuta-original.wav"), file8k: out("escuta-8k.wav"), stats: audioStats(heard), stats8k: audioStats(heard8k) };
    steps.push({ name: "gravou_a_escuta", atMs: now(), ok: heard.samples.length > 0, detail: `${capture.sampleRate} Hz` });
    steps.push({ name: "saiu", atMs: now(), ok: await leave(page) });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    report.resources = {
      whileWaiting: summarize(samples.filter((s) => s.phase === "waiting")),
      inMeeting: summarize(samples.filter((s) => s.phase === "meeting")),
      note: measuring
        ? `Child processes sampled once per second. CPU is the percentage of one core (${CLOCK_TICKS} ticks/s). Summed RSS uses ${PAGE_BYTES}-byte pages and counts shared memory more than once, so it is an upper bound.`
        : "CPU and memory are available only on Linux through /proc.",
    };
    report.notMeasured = [
      "Speech intelligibility requires the host's listening check.",
      "End-to-end delay from the host speaking to the captured file.",
      "Meeting chat and the spoken notice described in section 6 of the design.",
      "Meetings with additional participants and joining in other interface languages.",
      ...(measuring ? [] : ["CPU and memory"]),
    ];
    writePrivate(out("relatorio.json"), `${JSON.stringify(report, null, 2)}\n`);
  }
  return report;
}

async function main(): Promise<number> {
  let options: ProbeOptions;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`sonda-reuniao: ${(error as Error).message}\n`);
    return 2;
  }
  const reason = refusal(options);
  if (reason) {
    process.stderr.write(`sonda-reuniao: ${reason}\n`);
    return 2;
  }
  const report = await runProbe(options);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.stderr.write(`\nPrivate output directory: ${report.outDir}. Copy and remove the entire directory as described in the guide.\nHost listening check:\n- ${report.humanCheck.join("\n- ")}\n`);
  return report.admission.result === "admitted" && report.heard ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main();
