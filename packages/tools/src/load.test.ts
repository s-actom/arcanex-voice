import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadTools } from "./load";
import { toSpec } from "./to-spec";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const fixtureTool = (name: string): string => `
export default {
  name: ${JSON.stringify(name)},
  description: "Ferramenta de fixture",
  parameters: { type: "object", properties: {} },
  inputSchema: { safeParse: (value) => ({ success: true, data: value }) },
  async run() { return { ok: true, message: "fixture" }; },
};
`;

// These tests import the entire package from cold. A busy host can exceed the default 5 s timeout.
describe("loadTools", { timeout: 30_000 }, () => {
  it("discovers tools from their directory and uses each filename as the tool name", async () => {
    const tools = await loadTools();
    expect([...tools.keys()].sort()).toEqual([
      "agenda_horarios_livres",
      "agenda_marcar",
      "agenda_remarcar",
      "call_webhook",
      "create_task",
      "end_call",
      "notify_human",
      "remember_caller_note",
      "request_approval",
      "send_dtmf",
      "send_whatsapp",
      "stop_recording",
      "transfer_to_agent",
      "transfer_to_human",
    ]);
  });

  it("each tool exposes an object schema and explains when its use is inappropriate", async () => {
    for (const tool of (await loadTools()).values()) {
      const spec = toSpec(tool);
      expect(spec).toEqual({ name: tool.name, description: tool.description, parameters: tool.parameters });
      expect(spec.parameters).toMatchObject({ type: "object" });
      expect(spec.parameters).not.toHaveProperty("$schema");
      expect(spec.description, tool.name).toMatch(/\b(?:do not|only|never)\b/i);
    }
  });

  it("does not require optional fields or fields with defaults from the model", async () => {
    const approval = (await loadTools()).get("request_approval");
    expect(approval?.parameters.required).toEqual(["question", "context"]);
    // The operator configures the outcome when nobody answers. The model never sees that field.
    expect(Object.keys(approval?.parameters.properties as object)).toEqual(["question", "context", "timeout_seconds"]);
    expect((await loadTools()).get("notify_human")?.parameters.required).toEqual(["message"]);
  });

  it("discovers a new tool file and skips test files", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-tools-"));
    await writeFile(join(dir, "fixture.ts"), fixtureTool("fixture"));
    await writeFile(join(dir, "fixture.test.ts"), "throw new Error('arquivo de teste não pode ser importado');");
    await writeFile(join(dir, "fixture.db.test.ts"), "throw new Error('arquivo de teste não pode ser importado');");
    const tools = await loadTools(dir);
    expect([...tools.keys()]).toEqual(["fixture"]);
    expect(await tools.get("fixture")?.run({}, {} as never)).toEqual({ ok: true, message: "fixture" });
  });

  it("rejects files without a default tool export and rejects duplicate names", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-tools-"));
    await writeFile(join(dir, "broken.ts"), "export default { name: 'broken' };");
    await expect(loadTools(dir)).rejects.toThrow(/broken\.ts: the default export is not a Tool/);
    await rm(join(dir, "broken.ts"));
    await writeFile(join(dir, "helper.ts"), "export const notATool = 1;");
    await expect(loadTools(dir)).rejects.toThrow(/helper\.ts/);
    await rm(join(dir, "helper.ts"));
    await writeFile(join(dir, "first.ts"), fixtureTool("same"));
    await writeFile(join(dir, "second.ts"), fixtureTool("same"));
    await expect(loadTools(dir)).rejects.toThrow(/second\.ts: duplicate tool name: same/);
  });
});
