import type { VoiceEngine } from "@deskvoice/voice-engine";
import { ApiError, handle, notFound } from "../../../../../../server/context";
import { testEngineKey } from "../../../../../../server/engine-key";
import { engineKeySetting, listEngines } from "../../../../../../server/pieces";

/** Return the engine and its saved encrypted key internally (`null` for a keyless engine). Never include the key in the response. */
interface Target {
  engine: VoiceEngine;
  stored: string | null;
}

/**
 * Test the engine's saved key without opening a voice session. Owners and admins only, with a limit per
 * engine. Return the result code, tested model, and time. Never return the key.
 */
export const POST = handle(
  {
    configure: true,
    after: async ({ engine, stored }: Target, { deps, session, org }) => {
      if (stored === null) return { ...(await engine.checkKey("")), checkedAt: deps.clock.now().toISOString() };
      const check = await testEngineKey(deps, org, session.organizationId, engine, stored);
      if (!check) throw new ApiError(429, "too_many_key_checks", "Too many key tests for this engine. Wait a few minutes and test again.");
      return check;
    },
  },
  async ({ q, params }): Promise<Target> => {
    const engine = (await listEngines()).find((candidate) => candidate.id === params.engine);
    if (!engine) throw notFound();
    if (engine.keyless) return { engine, stored: null };
    const row = await q.one<{ value: unknown }>("select value from settings where key = $1", [engineKeySetting(engine.id)]);
    if (typeof row?.value !== "string") throw new ApiError(409, "engine_key_missing", "This engine has no saved key. Paste the key and save it before testing.");
    return { engine, stored: row.value };
  },
);
