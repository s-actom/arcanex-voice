import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Routine } from "./types";

const DEFAULT_DIR = fileURLToPath(new URL("./routines", import.meta.url));

function isRoutine(value: unknown): value is Routine {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof Routine, unknown>>;
  return typeof candidate.kind === "string" && candidate.kind !== "" && typeof candidate.run === "function";
}

/**
 * Discovers routines by scanning the directory. Each file exports a `Routine` as `default` . Add a
 * file to register a routine.
 */
export async function loadRoutines(dir: string = DEFAULT_DIR): Promise<Map<string, Routine>> {
  const files = (await readdir(dir)).filter((name) => /\.(ts|js)$/.test(name) && !/\.(test|d)\.ts$/.test(name)).sort();
  const routines = new Map<string, Routine>();
  for (const file of files) {
    const module: { default?: unknown } = await import(pathToFileURL(join(dir, file)).href);
    const routine = module.default;
    // Fail loudly. A silently missing routine would otherwise surface only as failing tasks in the
    // queue.
    if (!isRoutine(routine)) throw new Error(`${file}: the default export is not a Routine`);
    if (routines.has(routine.kind)) throw new Error(`${file}: duplicate routine kind: ${routine.kind}`);
    routines.set(routine.kind, routine);
  }
  return routines;
}
