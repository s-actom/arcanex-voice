import { MICROCENTS_PER_CENT } from "./pricing";
import {
  SynthesizerOpenError,
  type ConnectOptions,
  type KeyCheckOptions,
  type SpeakConfig,
  type SpeechSynthesizer,
  type SpeechUsage,
  type SynthesizerPricing,
} from "./types";

/**
 * Counts speech characters as a provider would, one per code point rather than one per UTF-16 unit.
 * `"ção".length` is 3, while one emoji can use 2 units. This count has not been checked against
 * usage on the provider account. The slice 1a bench compares them.
 */
export const countCharacters = (text: string): number => [...text].length;

/**
 * Synthesis cost: characters sent at the price per thousand, in whole microcents. If the price is
 * unknown, return `undefined`. Use zero only if the provider publishes zero (R4 rule).
 */
export function speechCostMicrocents(pricing: SynthesizerPricing | undefined, characters: number): number | undefined {
  if (pricing === undefined) return undefined;
  return Math.max(0, Math.round((characters * pricing.centsPerThousandCharacters * MICROCENTS_PER_CENT) / 1000));
}

/** Usage increment for one send, including cost. */
export function speechUsageOf(pricing: SynthesizerPricing | undefined, characters: number): SpeechUsage {
  const costMicrocents = speechCostMicrocents(pricing, characters);
  return costMicrocents === undefined ? { characters, estimated: true } : { characters, costMicrocents, estimated: true };
}

/**
 * Fixed speech audio and the cost of preparing it during this call. Cache hits count as zero
 * characters.
 */
export interface FixedSpeech {
  /** Audio for each requested text in 8 kHz mono PCM16, ordered by `texts`. */
  audio: Map<string, Buffer>;
  /** What this call sent to the provider, excluding cache hits. */
  usage: SpeechUsage;
  /** Count of distinct texts served from cache without synthesis during this call. */
  cached: number;
  /**
   * Key check time (`checkKey`) in milliseconds from `options.now`. Omit when all texts were
   * synthesized and synthesis already proved the key, or when there is no `now`.
   */
  keyCheckMs?: number;
}

/**
 * Per-process, in-memory cache with no disk or database writes (section 8 of
 * `docs/specs/2026-11-17-motor-de-voz-em-pipeline.md`). It never spans organizations because the
 * key starts with the organization (section 3.3 of the same design).
 */
export class FixedSpeechCache {
  private readonly entries = new Map<string, Promise<{ audio: Buffer; usage: SpeechUsage }>>();

  constructor(private readonly maxEntries = 256) {}

  /**
   * Key from section 3.3 of `docs/specs/2026-11-17-motor-de-voz-em-pipeline.md`: organization,
   * synthesizer, voice, model, and text. Organizations using the same `voiceId` do not share
   * entries.
   */
  static keyOf(organizationId: string, synthesizerId: string, voiceId: string, model: string, text: string): string {
    return JSON.stringify([organizationId, synthesizerId, voiceId, model, text]);
  }

  get size(): number {
    return this.entries.size;
  }

  /** In-flight or complete request. Concurrent identical requests pay for synthesis once. */
  getOrCreate(key: string, create: () => Promise<{ audio: Buffer; usage: SpeechUsage }>): { promise: Promise<{ audio: Buffer; usage: SpeechUsage }>; fresh: boolean } {
    const cached = this.entries.get(key);
    if (cached !== undefined) return { promise: cached, fresh: false };
    const promise = create();
    this.entries.set(key, promise);
    // Do not cache failures so the next call can try again.
    promise.catch(() => {
      if (this.entries.get(key) === promise) this.entries.delete(key);
    });
    // Evict the oldest first. There are few fixed phrases per voice, and the limit protects memory.
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return { promise, fresh: true };
  }
}

const defaultCache = new FixedSpeechCache();

/** Deadline for preparing fixed speech. Exceeding it refuses startup. */
export const FIXED_SPEECH_TIMEOUT_MS = 10_000;

export interface FixedSpeechOptions extends ConnectOptions {
  /** Per-phrase deadline from opening to `done`. Defaults to `FIXED_SPEECH_TIMEOUT_MS`. */
  timeoutMs?: number;
  cache?: FixedSpeechCache;
  /** Key check options when any phrase comes from cache. Use the provider's HTTP URL. */
  keyCheck?: KeyCheckOptions;
  /**
   * Call opener's clock in milliseconds (pipeline startup note, slice 3c-1). Measures the key check
   * only. Without it, omit `keyCheckMs`. Never read the wall clock here.
   */
  now?: () => number;
}

const timer = (options: Pick<ConnectOptions, "schedule">, fn: () => void, delayMs: number): (() => void) => {
  if (options.schedule) return options.schedule(fn, delayMs);
  const handle = setTimeout(fn, delayMs);
  return () => clearTimeout(handle);
};

/**
 * Synthesizes a complete text and returns its audio. Failures, including timeouts, produce
 * `SynthesizerOpenError`.
 */
async function synthesizeWhole(
  synthesizer: SpeechSynthesizer,
  voice: SpeakConfig,
  text: string,
  apiKey: string,
  options: FixedSpeechOptions,
): Promise<{ audio: Buffer; usage: SpeechUsage }> {
  const timeoutMs = options.timeoutMs ?? FIXED_SPEECH_TIMEOUT_MS;
  const speech = await synthesizer.speak(voice, apiKey, options);
  const chunks: Buffer[] = [];
  let characters = 0;
  let costMicrocents: number | undefined = 0;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const cancelTimer = timer(
      options,
      () => {
        if (settled) return;
        settled = true;
        speech.cancel();
        reject(new SynthesizerOpenError("unreachable", `${synthesizer.id}: the fixed speech was not ready within ${timeoutMs / 1000} s`));
      },
      timeoutMs,
    );
    speech.on("audio", (pcm) => chunks.push(pcm));
    speech.on("usage", (usage) => {
      characters += usage.characters;
      costMicrocents = costMicrocents === undefined || usage.costMicrocents === undefined ? undefined : costMicrocents + usage.costMicrocents;
    });
    speech.on("error", (error) => {
      if (settled) return;
      settled = true;
      cancelTimer();
      speech.cancel();
      reject(error instanceof SynthesizerOpenError ? error : new SynthesizerOpenError("unreachable", `${synthesizer.id}: fixed speech synthesis failed (${error.message})`));
    });
    speech.on("done", () => {
      if (settled) return;
      settled = true;
      cancelTimer();
      const audio = Buffer.concat(chunks);
      // Silent failure speech is equivalent to having no failure message.
      if (audio.length === 0) reject(new SynthesizerOpenError("unexpected_response", `${synthesizer.id}: fixed speech returned no audio`));
      else resolve({ audio, usage: costMicrocents === undefined ? { characters, estimated: true } : { characters, costMicrocents, estimated: true } });
    });
    speech.push(text, { flush: true });
    speech.end();
  });
}

/**
 * Checks the organization's key without synthesizing. Continue when accepted or unnecessary. Any
 * other result refuses startup as `SynthesizerOpenError` with the same reason.
 */
async function confirmKey(synthesizer: SpeechSynthesizer, apiKey: string, model: string, options: FixedSpeechOptions): Promise<void> {
  let result: string;
  try {
    ({ result } = await synthesizer.checkKey(apiKey, { ...options.keyCheck, model }));
  } catch {
    // `checkKey` is specified to never throw. If it does, still refuse startup.
    result = "unreachable";
  }
  if (result === "accepted" || result === "not_needed") return;
  const reason = result as SynthesizerOpenError["reason"];
  throw new SynthesizerOpenError(reason, `${synthesizer.id}: the key failed the opening check (${reason})`);
}

/**
 * At call startup, synthesize fixed speech for failure and cost-limit farewells so it is ready
 * without further charges when the voice fails or the cap is reached. See section 3.3 and
 * acceptance criterion 6 of slice 1a in `docs/specs/2026-11-17-motor-de-voz-em-pipeline.md`. Use a
 * per-process cache keyed by organization, synthesizer, voice, model, and text. A later call with
 * the same organization and voice does not pay again. Other organizations cannot use its
 * synthesized audio. If any phrase comes from cache, run `checkKey` before returning, so each call
 * verifies its key through that check or through synthesis. Any preparation failure, including a
 * rejected key, raises `SynthesizerOpenError`. The caller refuses startup because a call needs
 * failure speech before it can begin.
 */
export async function prepareFixedSpeech(
  synthesizer: SpeechSynthesizer,
  organizationId: string,
  voice: SpeakConfig,
  texts: readonly string[],
  apiKey: string,
  options: FixedSpeechOptions = {},
): Promise<FixedSpeech> {
  if (organizationId === "") throw new TypeError("prepareFixedSpeech: the organization is required");
  const cache = options.cache ?? defaultCache;
  const model = voice.model ?? synthesizer.defaultModel;
  const unique = [...new Set(texts)];
  const pending = unique.map((text) => {
    const key = FixedSpeechCache.keyOf(organizationId, synthesizer.id, voice.voiceId, model, text);
    const entry = cache.getOrCreate(key, () => synthesizeWhole(synthesizer, { ...voice, model }, text, apiKey, options));
    return { text, ...entry };
  });
  // Cache hits did not use this call's key. Check it once for all hits now.
  const cached = pending.filter((entry) => !entry.fresh).length;
  const checkStartedAt = options.now?.();
  let keyCheckMs: number | undefined;
  const keyConfirmed =
    cached > 0
      ? confirmKey(synthesizer, apiKey, model, options).finally(() => {
          if (checkStartedAt !== undefined && options.now) keyCheckMs = options.now() - checkStartedAt;
        })
      : Promise.resolve();
  // Wait for every request even if one fails so none is left running after refusing startup.
  const keyRefusal = keyConfirmed.then(
    () => undefined,
    (error: unknown) => error,
  );
  const settled = await Promise.allSettled(pending.map((entry) => entry.promise));
  const refused = await keyRefusal;
  if (refused !== undefined) throw refused;
  const failed = settled.find((result) => result.status === "rejected");
  if (failed !== undefined) {
    const reason: unknown = failed.reason;
    throw reason instanceof SynthesizerOpenError ? reason : new SynthesizerOpenError("unreachable", `${synthesizer.id}: fixed speech synthesis failed`);
  }
  const audio = new Map<string, Buffer>();
  let characters = 0;
  let costMicrocents: number | undefined = 0;
  pending.forEach((entry, index) => {
    const result = settled[index];
    if (result?.status !== "fulfilled") return;
    audio.set(entry.text, result.value.audio);
    // Charge only the initiating call. Cached audio was billed on the call that synthesized it.
    if (!entry.fresh) return;
    characters += result.value.usage.characters;
    costMicrocents = costMicrocents === undefined || result.value.usage.costMicrocents === undefined ? undefined : costMicrocents + result.value.usage.costMicrocents;
  });
  const usage: SpeechUsage = costMicrocents === undefined ? { characters, estimated: true } : { characters, costMicrocents, estimated: true };
  return { audio, usage, cached, ...(keyCheckMs === undefined ? {} : { keyCheckMs }) };
}
