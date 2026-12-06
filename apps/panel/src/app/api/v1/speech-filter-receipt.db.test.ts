// Speech filter confirmation receipt (adjustment from #395). Each new confirmation writes
// `decision_model_provider_confirmed` to `organization_events` in the same save transaction, naming the
// person. `settings` (`calls.decision_model_confirmation`) remains the current confirmation, which clears on
// disable or model change. Keep the receipt in the privacy log.
import type * as core from "@deskvoice/core";
import { withOrg } from "@deskvoice/core";
import type { DecisionModel } from "@deskvoice/voice-engine";
import { DECISION_MODEL_SETTING } from "@deskvoice/voice-engine/types";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NOW, call, createOrganization, createUser, startPanel } from "../../../../test/kit";
import type * as Pieces from "../../../server/pieces";
import { GET as getPrivacy } from "./privacy/route";
import { PUT as putKey } from "./speech-filter/[model]/key/route";
import { PUT as putFilter } from "./speech-filter/route";

// Force the receipt write to fail to prove that it shares the save transaction.
const failReceipt = vi.hoisted(() => ({ on: false }));
vi.mock("@deskvoice/core", async (importOriginal) => {
  const original = await importOriginal<typeof core>();
  return {
    ...original,
    recordOrgEvent: (...args: Parameters<typeof original.recordOrgEvent>) =>
      failReceipt.on && args[1] === "decision_model_provider_confirmed" ? Promise.reject(new Error("receipt failed on purpose")) : original.recordOrgEvent(...args),
  };
});

// Add a local keyless model just for this test. Switching from Jev to it clears current confirmation because
// the model needs none, and retains the receipt.
vi.mock("../../../server/pieces", async (importOriginal) => {
  const original = await importOriginal<typeof Pieces>();
  const local: DecisionModel = {
    id: "local_test",
    label: "Local de teste",
    provider: "deskvoice",
    processingLocation: { kind: "this-server" },
    keyless: true,
    pricing: { checkedOn: "2026-11-17", source: "teste" },
    decide: () => Promise.reject(new Error("never called here")),
  };
  return { ...original, listDecisionModels: async () => [...(await original.listDecisionModels()), local] };
});

const panel = startPanel();
afterAll(() => panel.close());

const CONFIRMATION = "calls.decision_model_confirmation";
let org: string;
let otherOrg: string;
let owner: { id: string; cookie: string };
let admin: { id: string; cookie: string };
let otherOwner: string;

const receipts = (organizationId: string) =>
  withOrg(panel.app, organizationId, (q) =>
    q.many<{ kind: string; actor_user_id: string | null; payload: Record<string, unknown>; at: Date }>(
      "select kind, actor_user_id, payload, at from organization_events where kind = 'decision_model_provider_confirmed' order by id",
    ),
  );
const setting = (organizationId: string, key: string) => withOrg(panel.app, organizationId, (q) => q.one<{ value: unknown }>("select value from settings where key = $1", [key]));
const turnOn = (cookie: string, extra: object = { confirmedProvider: "typesafe" }) => call(putFilter, { method: "PUT", cookie, body: { model: "jev", ...extra } });

beforeAll(async () => {
  org = await createOrganization(panel.app, "speech-filter-receipt");
  otherOrg = await createOrganization(panel.app, "speech-filter-receipt-other");
  owner = await createUser(panel.app, org, "owner");
  admin = await createUser(panel.app, org, "admin");
  otherOwner = (await createUser(panel.app, otherOrg, "owner")).cookie;
  panel.voice.respond = (url) =>
    url.startsWith("https://api.typesafe.ai/v1/models") ? Response.json({ models: [{ name: "jev-latest" }] }) : new Response("unexpected", { status: 500 });
  const key = await call(putKey, { method: "PUT", cookie: owner.cookie, params: { model: "jev" }, body: { apiKey: "ts-secret-key-for-the-test" } });
  expect(key.status).toBe(200);
});

beforeEach(() => {
  panel.clock.at = NOW;
});

describe("Speech filter confirmation receipt", () => {
  it("Without confirmation, saves neither the choice nor a receipt", async () => {
    for (const extra of [{}, { confirmedProvider: "openai" }]) expect((await turnOn(owner.cookie, extra)).status).toBe(400);
    expect(await receipts(org)).toEqual([]);
  });

  it("If writing the receipt fails, the transaction also rolls back the choice and confirmation", async () => {
    failReceipt.on = true;
    try {
      expect((await turnOn(owner.cookie)).status).toBe(500);
    } finally {
      failReceipt.on = false;
    }
    expect(await setting(org, DECISION_MODEL_SETTING)).toBeNull();
    expect(await setting(org, CONFIRMATION)).toBeNull();
    expect(await receipts(org)).toEqual([]);
  });

  it("Confirmation creates 1 receipt with the confirmer's name, provider, and model", async () => {
    panel.clock.at = new Date("2026-03-01T16:30:00.000Z");
    const saved = await turnOn(admin.cookie);
    expect([saved.status, saved.message]).toEqual([200, undefined]);
    expect(await receipts(org)).toEqual([
      {
        kind: "decision_model_provider_confirmed",
        actor_user_id: admin.id,
        at: panel.clock.at,
        payload: { decisionModel: "jev", provider: "typesafe", confirmedByName: "Test admin" },
      },
    ]);
    // Nem chave nem e-mail no recibo.
    expect(JSON.stringify(await receipts(org))).not.toMatch(/ts-secret|@/);
  });

  it("Resaving a confirmed model creates no new receipt even if it is confirmed again", async () => {
    panel.clock.at = new Date("2026-03-02T09:00:00.000Z");
    expect((await turnOn(owner.cookie, {})).status).toBe(200);
    expect((await turnOn(owner.cookie)).status).toBe(200);
    expect(await receipts(org)).toHaveLength(1);
    // The first confirmation is still current. Its name and timestamp match the receipt.
    expect((await setting(org, CONFIRMATION))?.value).toMatchObject({ userId: admin.id, at: "2026-03-01T16:30:00.000Z" });
  });

  it("Disabling clears the current confirmation and retains the receipt. Re-enabling requires a new confirmation and writes another receipt", async () => {
    const off = await call(putFilter, { method: "PUT", cookie: owner.cookie, body: { model: null } });
    expect(off.status).toBe(200);
    expect(await setting(org, CONFIRMATION)).toBeNull();
    expect(await receipts(org)).toHaveLength(1);

    expect((await turnOn(owner.cookie, {})).status).toBe(400);
    panel.clock.at = new Date("2026-03-03T10:00:00.000Z");
    expect((await turnOn(owner.cookie)).status).toBe(200);
    const all = await receipts(org);
    expect(all.map((receipt) => [receipt.actor_user_id, receipt.payload.confirmedByName])).toEqual([
      [admin.id, "Test admin"],
      [owner.id, "Test owner"],
    ]);
  });

  it("Changing models clears the current confirmation and retains the receipt", async () => {
    const switched = await call(putFilter, { method: "PUT", cookie: owner.cookie, body: { model: "local_test" } });
    expect([switched.status, switched.message]).toEqual([200, undefined]);
    expect((await setting(org, DECISION_MODEL_SETTING))?.value).toBe("local_test");
    expect(await setting(org, CONFIRMATION)).toBeNull();
    expect(await receipts(org)).toHaveLength(2);
  });

  it("The receipt appears in the privacy log and is hidden from other organizations", async () => {
    const mine = await call(getPrivacy, { cookie: owner.cookie });
    const shown = (mine.data as { history: Array<{ kind: string; payload: Record<string, unknown> }> }).history.filter((entry) => entry.kind === "decision_model_provider_confirmed");
    expect(shown.map((entry) => entry.payload.confirmedByName)).toEqual(["Test owner", "Test admin"]);

    expect(await receipts(otherOrg)).toEqual([]);
    const theirs = await call(getPrivacy, { cookie: otherOwner });
    expect((theirs.data as { history: Array<{ kind: string }> }).history.some((entry) => entry.kind === "decision_model_provider_confirmed")).toBe(false);
  });
});
