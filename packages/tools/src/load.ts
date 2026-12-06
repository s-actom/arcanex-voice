import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Tool } from "./types";

const DEFAULT_DIR = fileURLToPath(new URL("./tools", import.meta.url));

function isTool(value: unknown): value is Tool {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof Tool, unknown>>;
  return (
    typeof candidate.name === "string" &&
    candidate.name !== "" &&
    typeof candidate.description === "string" &&
    typeof candidate.parameters === "object" &&
    candidate.parameters !== null &&
    typeof (candidate.inputSchema as { safeParse?: unknown } | undefined)?.safeParse === "function" &&
    typeof candidate.run === "function"
  );
}

/**
 * Discovers tools in the directory. Each file exports a `Tool` as `default`, so adding a tool only
 * requires adding a file.
 */
export async function loadTools(dir: string = DEFAULT_DIR): Promise<Map<string, Tool>> {
  const files = (await readdir(dir)).filter((name) => /\.(ts|js)$/.test(name) && !/\.(test|d)\.ts$/.test(name)).sort();
  const tools = new Map<string, Tool>();
  for (const file of files) {
    const module: { default?: unknown } = await import(pathToFileURL(join(dir, file)).href);
    const tool = module.default;
    // Fail loudly so a missing tool is found before an agent needs it on a call.
    if (!isTool(tool)) throw new Error(`${file}: the default export is not a Tool`);
    if (tools.has(tool.name)) throw new Error(`${file}: duplicate tool name: ${tool.name}`);
    tools.set(tool.name, tool);
  }
  return tools;
}
