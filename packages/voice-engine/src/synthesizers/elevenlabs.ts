/**
 * ElevenLabs synthesizer for the pipeline (R5, slice 1a). Sources checked on 17/11/2026:
 *
 * - Streaming speech: https://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-stream-input
 *   uses `wss://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream-input`, key in `xi-api-key`,
 *   and `model_id`, `output_format`, `language_code`, and `inactivity_timeout` (default 20 s) in
 *   the URL. Open with `text: " "`. Send speech in `text`, use `flush: true` to force generation,
 *   and close with `text: ""`. The response has Base64 `audio`, character `alignment`, and final
 *   `isFinal: true`. The page shows no usage field for characters, so estimate cost from text sent.
 * - Output format: https://elevenlabs.io/docs/api-reference/text-to-speech/stream lists `pcm_8000`.
 *   The WebSocket page does not list formats and neither page specifies the PCM representation.
 *   Acceptance of `pcm_8000` in the WebSocket and signed 16-bit little-endian PCM were not verified
 *   against an account. This implementation assumes them and does no resampling.
 * - The HTTP streaming page says ISO 639-1 `language_code` is "not supported for multilingual_v2
 *   models". Models ignore unsupported codes. The page omits a list of supported models. Send the code
 *   only for models marked `enforcesLanguage`, the multilingual low-latency Flash and Turbo v2.5.
 * - Voices: https://elevenlabs.io/docs/api-reference/voices/search, `GET /v2/voices`. `page_size`
 *   up to 100, `next_page_token`, `has_more`, and voice fields `voice_id`, `name`, `preview_url`,
 *   and `verified_languages[]` with `language` and `locale`.
 * - Key check: `GET /v2/voices?page_size=1` is the least expensive call that checks the key without
 *   synthesizing or using characters and verifies the panel's voice-list permission. The docs do
 *   not say `GET /v1/models` requires a key. The check does not verify the model, which comes from
 *   the price table. On 18/11/2026 during the ElevenLabs incident, `/v2/voices` returned 502 with
 *   and without a key. Keep this check with no fallback. `/v1/voices` returns 200 without a key,
 *   while `/v1/user` verifies the key without listing allowed voices. Map 502 to `provider_error`.
 * - Rates: see the table below.
 */
import WebSocket from "ws";
import { z } from "zod";
import type { BrainFailure } from "../brain";
import { byStatus, checkKeyOverHttp } from "../key-check";
import { countCharacters, speechUsageOf } from "../synthesis";
import {
  SynthesizerOpenError,
  type ConnectOptions,
  type KeyCheckOptions,
  type Speech,
  type SpeechEvents,
  type SpeechSynthesizer,
  type SynthesizerOpenFailure,
  type SynthesizerPricing,
  type SynthesizerVoice,
  type SynthesizerVoicesResult,
} from "../types";

const WS_BASE = "wss://api.elevenlabs.io";
const HTTP_BASE = "https://api.elevenlabs.io";
const OPEN_TIMEOUT_MS = 10_000;
const LIST_TIMEOUT_MS = 10_000;
/**
 * 100 pages of 100 voices, well above the number expected in an account. Prevents unbounded
 * pagination.
 */
const MAX_VOICE_PAGES = 100;
const OUTPUT_FORMAT = "pcm_8000";
const DEFAULT_MODEL = "eleven_flash_v2_5";

/**
 * Model rates checked against the HTML on https://elevenlabs.io/pricing/api on 17/11/2026. All
 * plans listed "Flash / Turbo" at US$0.04 per thousand characters and "v2 Multilingual" and "v3" at
 * US$0.08. The page says "Flash/Turbo" includes "Flash/Turbo V2 and V2.5". This file interprets the
 * API ID `eleven_flash_v2_5` as that product name. Unlisted prices are unknown.
 */
const PRICE_SOURCE = "https://elevenlabs.io/pricing/api";
const PRICE_CHECKED_ON = "2026-11-17";
const MODELS: Readonly<Record<string, { centsPerThousandCharacters: number; enforcesLanguage: boolean }>> = {
  eleven_flash_v2_5: { centsPerThousandCharacters: 4, enforcesLanguage: true },
  eleven_turbo_v2_5: { centsPerThousandCharacters: 4, enforcesLanguage: true },
  eleven_flash_v2: { centsPerThousandCharacters: 4, enforcesLanguage: false },
  eleven_turbo_v2: { centsPerThousandCharacters: 4, enforcesLanguage: false },
  eleven_multilingual_v2: { centsPerThousandCharacters: 8, enforcesLanguage: false },
  eleven_v3: { centsPerThousandCharacters: 8, enforcesLanguage: false },
};

const pricingOf = (model: string): SynthesizerPricing | undefined => {
  const entry = Object.hasOwn(MODELS, model) ? MODELS[model] : undefined;
  return entry === undefined ? undefined : { centsPerThousandCharacters: entry.centsPerThousandCharacters, source: PRICE_SOURCE, checkedOn: PRICE_CHECKED_ON };
};

const timer = (options: Pick<ConnectOptions, "schedule">, fn: () => void, delayMs: number): (() => void) => {
  if (options.schedule) return options.schedule(fn, delayMs);
  const handle = setTimeout(fn, delayMs);
  return () => clearTimeout(handle);
};

/** Convert to the ISO 639-1 format ElevenLabs expects: `pt-BR` becomes `pt`. */
const languageCodeOf = (language: string): string | undefined => {
  const code = language.trim().split(/[-_]/)[0]?.toLowerCase();
  return code !== undefined && /^[a-z]{2}$/.test(code) ? code : undefined;
};

/** Startup refusal status from the closed vocabulary. */
const openFailureOf = (status: number): SynthesizerOpenFailure => {
  const result = byStatus(status);
  return result === "accepted" || result === "not_needed" ? "unexpected_response" : result;
};

const audioMessage = z.object({
  audio: z.string().nullable().optional(),
  isFinal: z.boolean().nullable().optional(),
  alignment: z.object({ chars: z.array(z.string()) }).nullable().optional().catch(undefined),
});

type SpeechState = "open" | "ending" | "done" | "cancelled" | "failed";

class ElevenLabsSpeech implements Speech {
  private readonly handlers = new Map<keyof SpeechEvents, Array<(...args: unknown[]) => void>>();
  private state: SpeechState = "open";
  private spokenChars = 0;
  /** Byte remaining from an odd-sized chunk. Send only complete PCM16 samples. */
  private carry: Buffer | undefined;

  constructor(
    private readonly ws: WebSocket,
    private readonly pricing: SynthesizerPricing | undefined,
  ) {
    ws.on("message", (data) => this.receive(data.toString()));
    ws.on("close", (code, reason) => this.closed(code, reason.toString()));
    ws.on("error", () => undefined); // The close event that follows carries the reason.
  }

  on<K extends keyof SpeechEvents>(event: K, handler: SpeechEvents[K]): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler as (...args: unknown[]) => void);
    this.handlers.set(event, list);
  }

  private emit<K extends keyof SpeechEvents>(event: K, ...args: Parameters<SpeechEvents[K]>): void {
    for (const handler of this.handlers.get(event) ?? []) {
      try {
        handler(...args);
      } catch (cause) {
        // Runs in the socket callback so a listener exception must not take down the process.
        if (event !== "error") this.emit("error", cause instanceof Error ? cause : new Error(String(cause)));
      }
    }
  }

  private send(text: string, flush: boolean): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(flush ? { text, flush: true } : { text }));
    // The provider charges for sent text, even if an interruption later drops the audio.
    const characters = countCharacters(text);
    if (characters > 0) this.emit("usage", speechUsageOf(this.pricing, characters));
  }

  push(text: string, options: { flush?: boolean } = {}): void {
    if (this.state !== "open") return;
    if (text !== "") this.send(text, options.flush === true);
    // Empty text would close the speech. Send a space for `flush` with no new text. The space is
    // billable.
    else if (options.flush === true) this.send(" ", true);
  }

  end(): void {
    if (this.state !== "open") return;
    this.state = "ending";
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ text: "" }));
  }

  cancel(): void {
    if (this.state !== "open" && this.state !== "ending") return;
    this.state = "cancelled";
    this.carry = undefined;
    this.ws.terminate();
  }

  private receive(raw: string): void {
    if (this.state !== "open" && this.state !== "ending") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const message = audioMessage.safeParse(parsed);
    if (!message.success) return;
    const { audio, isFinal, alignment } = message.data;
    if (typeof audio === "string" && audio !== "") {
      let pcm = Buffer.from(audio, "base64");
      if (this.carry !== undefined) pcm = Buffer.concat([this.carry, pcm]);
      const even = pcm.length - (pcm.length % 2);
      this.carry = even < pcm.length ? pcm.subarray(even) : undefined;
      if (even > 0) this.emit("audio", pcm.subarray(0, even));
    }
    if (alignment !== null && alignment !== undefined && alignment.chars.length > 0) {
      this.spokenChars += alignment.chars.length;
      this.emit("spoken", this.spokenChars);
    }
    if (isFinal === true) this.finish();
  }

  private finish(): void {
    if (this.state !== "open" && this.state !== "ending") return;
    this.state = "done";
    this.carry = undefined;
    this.emit("done");
    this.ws.close();
  }

  private closed(code: number, reason: string): void {
    if (this.state === "ending" && code === 1000) {
      // A normal close after `text: ""` ends the speech even without `isFinal`.
      this.finish();
      return;
    }
    if (this.state !== "open" && this.state !== "ending") return;
    this.state = "failed";
    // The provider reason goes only in the log message. The panel receives the closed vocabulary.
    this.emit("error", new Error(`elevenlabs: the speech connection dropped before completion (code ${code}${reason ? `; ${reason}` : ""})`));
  }
}

function openSocket(url: string, headers: Record<string, string>, options: ConnectOptions): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timeoutMs = options.readyTimeoutMs ?? OPEN_TIMEOUT_MS;
    let settled = false;
    const fail = (error: SynthesizerOpenError): void => {
      if (settled) return;
      settled = true;
      cancelTimeout();
      ws.terminate();
      reject(error);
    };
    // Without a timeout, a provider that accepts TCP without completing the handshake could leave
    // the call silent.
    const cancelTimeout = timer(options, () => fail(new SynthesizerOpenError("unreachable", `elevenlabs: the provider did not open the speech stream within ${timeoutMs / 1000} s`)), timeoutMs);
    ws.on("unexpected-response", (_request, response) => {
      const status = response.statusCode ?? 0;
      response.resume();
      fail(new SynthesizerOpenError(openFailureOf(status), `elevenlabs: the provider rejected the speech request (HTTP ${status})`));
    });
    ws.on("error", (error) => fail(new SynthesizerOpenError("unreachable", `elevenlabs: could not open the speech stream (${error.message})`)));
    ws.on("close", (code) => fail(new SynthesizerOpenError("unreachable", `elevenlabs: the connection closed before opening (code ${code})`)));
    ws.on("open", () => {
      if (settled) return;
      settled = true;
      cancelTimeout();
      resolve(ws);
    });
  });
}

const voiceSchema = z.object({
  voice_id: z.string().min(1),
  name: z.string(),
  preview_url: z.string().nullable().optional(),
  verified_languages: z
    .array(z.object({ language: z.string().nullable().optional(), locale: z.string().nullable().optional() }).catch({}))
    .nullable()
    .optional(),
});
const pageSchema = z.object({
  voices: z.array(z.unknown()),
  has_more: z.boolean(),
  next_page_token: z.string().nullable().optional(),
});

const httpsOnly = (value: string | null | undefined): string | undefined => {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  return new URL(value).protocol === "https:" ? value : undefined;
};

/** Returns a valid voice or `undefined`. Skip a malformed voice without discarding the list. */
export function voiceOf(raw: unknown): SynthesizerVoice | undefined {
  const parsed = voiceSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const { voice_id, name, preview_url, verified_languages } = parsed.data;
  const languages = [
    ...new Set((verified_languages ?? []).map((entry) => (entry.locale ?? entry.language ?? "").trim()).filter((value) => value !== "")),
  ];
  const previewUrl = httpsOnly(preview_url);
  return previewUrl === undefined ? { id: voice_id, name, languages } : { id: voice_id, name, languages, previewUrl };
}

const listFailureOf = (status: number): BrainFailure => {
  const result = byStatus(status);
  return result === "accepted" || result === "not_needed" || result === "model_unavailable" ? "unexpected_response" : result;
};

async function listVoices(apiKey: string, options: KeyCheckOptions = {}): Promise<SynthesizerVoicesResult> {
  const base = (options.baseUrl ?? HTTP_BASE).replace(/\/+$/, "");
  const voices: SynthesizerVoice[] = [];
  const seenTokens = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < MAX_VOICE_PAGES; page++) {
    const query = new URLSearchParams({ page_size: "100" });
    if (token !== undefined) query.set("next_page_token", token);
    const controller = new AbortController();
    const cancel = timer(options, () => controller.abort(), options.timeoutMs ?? LIST_TIMEOUT_MS);
    let response: Response;
    let body: unknown;
    try {
      response = await (options.fetch ?? fetch)(`${base}/v2/voices?${query.toString()}`, {
        method: "GET",
        headers: { "xi-api-key": apiKey, accept: "application/json" },
        signal: controller.signal,
      });
      const text = await response.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
    } catch {
      return { ok: false, failure: "unreachable", status: null };
    } finally {
      cancel();
    }
    if (!response.ok) return { ok: false, failure: listFailureOf(response.status), status: response.status };
    const parsed = pageSchema.safeParse(body);
    if (!parsed.success) return { ok: false, failure: "unexpected_response", status: response.status };
    for (const raw of parsed.data.voices) {
      const voice = voiceOf(raw);
      if (voice !== undefined) voices.push(voice);
    }
    const next = parsed.data.next_page_token ?? undefined;
    if (!parsed.data.has_more || next === undefined || next === "") return { ok: true, voices };
    // A repeated token would cause an infinite loop and is outside the documented response.
    if (seenTokens.has(next)) return { ok: false, failure: "unexpected_response", status: response.status };
    seenTokens.add(next);
    token = next;
  }
  return { ok: false, failure: "unexpected_response", status: null };
}

const synthesizer: SpeechSynthesizer = {
  id: "elevenlabs",
  label: "ElevenLabs",
  provider: "elevenlabs",
  // ElevenLabs has regional servers. This implementation does not select a region.
  processingLocation: { kind: "undeclared" },
  defaultModel: DEFAULT_MODEL,
  pricing: pricingOf(DEFAULT_MODEL) as SynthesizerPricing,
  pricingOf,
  keyUrl: "https://elevenlabs.io/app/settings/api-keys",
  listVoices,
  checkKey(apiKey, options = {}) {
    const base = (options.baseUrl ?? HTTP_BASE).replace(/\/+$/, "");
    return checkKeyOverHttp(
      {
        url: `${base}/v2/voices?page_size=1`,
        headers: { "xi-api-key": apiKey, accept: "application/json" },
        model: options.model ?? DEFAULT_MODEL,
        accepted: z.object({ voices: z.array(z.unknown()) }),
        // A 404 on a voice list is outside the documented response and does not mean model
        // unavailable.
        classify: (status) => (status === 404 ? "unexpected_response" : undefined),
      },
      options,
    );
  },
  async speak(config, apiKey, options = {}) {
    const model = config.model ?? DEFAULT_MODEL;
    const query = new URLSearchParams({ model_id: model, output_format: OUTPUT_FORMAT });
    const language = languageCodeOf(config.language);
    if (language !== undefined && MODELS[model]?.enforcesLanguage === true) query.set("language_code", language);
    const base = (options.baseUrl ?? WS_BASE).replace(/\/+$/, "");
    const url = `${base}/v1/text-to-speech/${encodeURIComponent(config.voiceId)}/stream-input?${query.toString()}`;
    const ws = await openSocket(url, { "xi-api-key": apiKey }, options);
    const speech = new ElevenLabsSpeech(ws, pricingOf(model));
    // Opening handshake requested by the documentation: one space. This code does not count it as
    // usage. Provider billing for it has not been verified.
    ws.send(JSON.stringify({ text: " " }));
    return speech;
  },
};

export default synthesizer;
