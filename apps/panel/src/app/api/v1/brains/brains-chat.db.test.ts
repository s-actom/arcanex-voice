// `/api/v1/brains` with a brain that cannot converse (caveat 3 of DESA-437, pipeline slice 5b-2). Every
// shipped brain now has `chat`, so add one in this test without `chat`. It should report `chat: false` even
// with an accepted key and be absent from the "Pipeline" section.
import { withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { NOW, call, createOrganization, createUser, startPanel } from "../../../../../test/kit";
import type * as BrainsModule from "../../../../server/brains";
import { conversationalBrains, type PipelineBrainOption } from "../../../(app)/agents/[id]/pipeline-block";
import { GET as listAll } from "./route";

/** Extra brain: use the directory's OpenRouter with another ID and no `chat`, like a brain that only analyzes calls. */
const MUTE = "cerebro-que-so-le";

vi.mock("../../../../server/brains", async (original) => {
  const real = await original<typeof BrainsModule>();
  return {
    ...real,
    async listBrains() {
      const all = await real.listBrains();
      const base = all.find((brain) => brain.id === "openrouter");
      if (!base) throw new Error("the openrouter brain is not in the folder");
      const { chat: _chat, ...withoutChat } = base;
      return [...all, { ...withoutChat, id: MUTE, label: "Cérebro que só lê" }];
    },
  };
});

const panel = startPanel();
afterAll(() => panel.close());

describe("GET /api/v1/brains: a brain without chat", () => {
  it("Returns `chat: false` even with an accepted key and omits the brain from the Pipeline block. Discovered chat brains return `chat: true`", async () => {
    const org = await createOrganization(panel.app, "cérebro sem chat");
    const owner = await createUser(panel.app, org, "owner");
    // Both keys are accepted so lack of conversation is the only reason to exclude the additional brain.
    await withSystem(panel.app, async (q) => {
      for (const id of [MUTE, "openrouter"]) {
        await q.exec("insert into settings (organization_id, key, value, secret) values ($1, $2, $3, true)", [org, `brain.${id}.api_key`, JSON.stringify("cifrada-de-teste")]);
        await q.exec("insert into settings (organization_id, key, value, secret) values ($1, $2, $3, false)", [org, `brain.${id}.key_check`, JSON.stringify({ result: "accepted", status: 200, checkedAt: NOW.toISOString() })]);
      }
    });

    const listed = await call(listAll, { cookie: owner.cookie });
    expect(listed.status).toBe(200);
    const brains = listed.data as Array<PipelineBrainOption & { keyUrl: string }>;
    const mute = brains.find((brain) => brain.id === MUTE);
    expect(mute).toEqual(expect.objectContaining({ id: MUTE, chat: false, configured: true, keyCheck: expect.objectContaining({ result: "accepted" }) }));
    // Os da pasta conversam.
    for (const brain of brains.filter((candidate) => candidate.id !== MUTE)) expect([brain.id, brain.chat]).toEqual([brain.id, true]);

    // The panel section reads this list. Omit the brain without chat and include OpenRouter, which has the
    // same accepted key.
    expect(conversationalBrains(brains).map((brain) => brain.id)).toEqual(["openrouter"]);
  });
});
