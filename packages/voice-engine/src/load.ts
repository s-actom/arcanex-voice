import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DecisionModel, SpeechSynthesizer, StreamingTranscriber, VoiceEngine } from "./types";

const DEFAULT_DIR = fileURLToPath(new URL("./engines", import.meta.url));
const DEFAULT_TRANSCRIBERS_DIR = fileURLToPath(new URL("./transcribers", import.meta.url));
const DECIDERS_DIR = fileURLToPath(new URL("./deciders", import.meta.url));
const SYNTHESIZERS_DIR = fileURLToPath(new URL("./synthesizers", import.meta.url));

const pieceFiles = async (dir: string): Promise<string[]> => (await readdir(dir)).filter((name) => /\.(ts|js)$/.test(name) && !/\.(test|d)\.ts$/.test(name)).sort();

function isVoiceEngine(value: unknown): value is VoiceEngine {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof VoiceEngine, unknown>>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.label === "string" &&
    typeof candidate.pricing === "object" &&
    typeof candidate.connect === "function" &&
    typeof candidate.checkKey === "function"
  );
}

function isStreamingTranscriber(value: unknown): value is StreamingTranscriber {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof StreamingTranscriber, unknown>>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.label === "string" &&
    typeof candidate.pricing === "object" &&
    typeof candidate.maxVocabulary === "number" &&
    typeof candidate.connect === "function"
  );
}

/**
 * Imports each file in the directory and checks its `default` export. Fail loudly so a missing
 * component is discovered before a call uses it.
 */
async function loadPieces<T extends { id: string }>(dir: string, is: (value: unknown) => value is T, what: string, noun: string): Promise<Map<string, T>> {
  const files = await pieceFiles(dir);
  const pieces = new Map<string, T>();
  for (const file of files) {
    const module: { default?: unknown } = await import(pathToFileURL(join(dir, file)).href);
    const piece = module.default;
    if (!is(piece)) throw new Error(`${file}: the default export is not a ${what}`);
    if (pieces.has(piece.id)) throw new Error(`${file}: duplicate ${noun} ID: ${piece.id}`);
    pieces.set(piece.id, piece);
  }
  return pieces;
}

/**
 * Discovers engines in the directory. Each file exports a `VoiceEngine` as `default`, so adding an
 * engine needs only a new file.
 */
export async function loadEngines(dir: string = DEFAULT_DIR): Promise<Map<string, VoiceEngine>> {
  const files = await pieceFiles(dir);
  const engines = new Map<string, VoiceEngine>();
  for (const file of files) {
    const module: { default?: unknown } = await import(pathToFileURL(join(dir, file)).href);
    const engine = module.default;
    // Fail loudly so an engine cannot disappear silently and leave a caller hearing nothing.
    if (!isVoiceEngine(engine)) throw new Error(`${file}: the default export is not a VoiceEngine`);
    if (engines.has(engine.id)) throw new Error(`${file}: duplicate voice engine ID: ${engine.id}`);
    engines.set(engine.id, engine);
  }
  return engines;
}

/**
 * Discovers streaming transcription components in `transcribers/`, like engines. Each file exports
 * a `StreamingTranscriber` as `default`, without a central list.
 */
export async function loadTranscribers(dir: string = DEFAULT_TRANSCRIBERS_DIR): Promise<Map<string, StreamingTranscriber>> {
  const transcribers = await loadPieces(dir, isStreamingTranscriber, "StreamingTranscriber", "transcriber");
  // `keySetting` must refer to an engine key (`engine.<id>.api_key`). A component allowed to read
  // any setting could send a value to the provider that was never stored as that provider's key.
  for (const transcriber of transcribers.values()) {
    if (transcriber.keySetting !== undefined && !ENGINE_KEY_SETTING.test(transcriber.keySetting)) {
      throw new Error(`transcriber ${transcriber.id}: keySetting must point to an engine key (engine.<id>.api_key): ${transcriber.keySetting}`);
    }
  }
  return transcribers;
}

/** `StreamingTranscriber.keySetting` accepts only an engine key. */
const ENGINE_KEY_SETTING = /^engine\.[a-z0-9-]+\.api_key$/;

function isDecisionModel(value: unknown): value is DecisionModel {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof DecisionModel, unknown>>;
  return typeof candidate.id === "string" && typeof candidate.label === "string" && typeof candidate.pricing === "object" && typeof candidate.decide === "function";
}

/**
 * Discovers decision models in `deciders/`, like engines. Each file exports a `DecisionModel` as
 * `default`. Adding a model requires one new file.
 */
export async function loadDecisionModels(dir: string = DECIDERS_DIR): Promise<Map<string, DecisionModel>> {
  const models = new Map<string, DecisionModel>();
  for (const file of await pieceFiles(dir)) {
    const module: { default?: unknown } = await import(pathToFileURL(join(dir, file)).href);
    const model = module.default;
    // Fail loudly, as with engines, so a missing model cannot silently disable filtering.
    if (!isDecisionModel(model)) throw new Error(`${file}: the default export is not a DecisionModel`);
    if (models.has(model.id)) throw new Error(`${file}: duplicate decision model ID: ${model.id}`);
    models.set(model.id, model);
  }
  return models;
}

function isSpeechSynthesizer(value: unknown): value is SpeechSynthesizer {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof SpeechSynthesizer, unknown>>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.label === "string" &&
    typeof candidate.defaultModel === "string" &&
    typeof candidate.pricing === "object" &&
    typeof candidate.pricingOf === "function" &&
    typeof candidate.listVoices === "function" &&
    typeof candidate.checkKey === "function" &&
    typeof candidate.speak === "function"
  );
}

/**
 * Discovers pipeline voices in `synthesizers/`, like engines. Each file exports a
 * `SpeechSynthesizer` as `default`. Adding a voice requires one new file.
 */
export async function loadSynthesizers(dir: string = SYNTHESIZERS_DIR): Promise<Map<string, SpeechSynthesizer>> {
  const synthesizers = new Map<string, SpeechSynthesizer>();
  for (const file of await pieceFiles(dir)) {
    const module: { default?: unknown } = await import(pathToFileURL(join(dir, file)).href);
    const synthesizer = module.default;
    // Fail loudly, as with engines, so a missing voice cannot leave a caller hearing nothing.
    if (!isSpeechSynthesizer(synthesizer)) throw new Error(`${file}: the default export is not a SpeechSynthesizer`);
    if (synthesizers.has(synthesizer.id)) throw new Error(`${file}: duplicate synthesizer ID: ${synthesizer.id}`);
    synthesizers.set(synthesizer.id, synthesizer);
  }
  return synthesizers;
}
