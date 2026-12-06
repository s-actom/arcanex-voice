import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Brain } from "./brain";

const DEFAULT_DIR = fileURLToPath(new URL("./brains", import.meta.url));

function isBrain(value: unknown): value is Brain {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof Brain, unknown>>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.label === "string" &&
    typeof candidate.keyUrl === "string" &&
    typeof candidate.listModels === "function" &&
    typeof candidate.completeJson === "function" &&
    // `chat` is optional (R5, slice 2). If present, it must be a function.
    (candidate.chat === undefined || typeof candidate.chat === "function")
  );
}

/**
 * Discovers brains by directory. Each file exports a `Brain` as `default`, so a new provider only
 * needs a new file.
 */
export async function loadBrains(dir: string = DEFAULT_DIR): Promise<Map<string, Brain>> {
  const files = (await readdir(dir)).filter((name) => /\.(ts|js)$/.test(name) && !/\.(test|d)\.ts$/.test(name)).sort();
  const brains = new Map<string, Brain>();
  for (const file of files) {
    const module: { default?: unknown } = await import(pathToFileURL(join(dir, file)).href);
    const brain = module.default;
    // Fail loudly so a missing provider is noticed before someone opens an empty brains screen.
    if (!isBrain(brain)) throw new Error(`${file}: the default export is not a Brain`);
    if (brains.has(brain.id)) throw new Error(`${file}: duplicate language model ID: ${brain.id}`);
    brains.set(brain.id, brain);
  }
  return brains;
}
