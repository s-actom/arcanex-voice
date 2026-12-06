// Consent for transcription off-server (pipeline design, section 9.1, slice 6). OpenAI transcription shares
// the OpenAI Realtime engine key and uses its own confirmation route. Require the exact provider, or return
// 422 without a receipt. Write a `transcriber_provider_confirmed` receipt only once and retain it after
// removal. Each organization's list reports its own key availability without returning the value.
import { encryptSecret, withOrg } from "@deskvoice/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOW, SECRET_KEY, call, createOrganization, createUser, startPanel } from "../../../../../test/kit";
import { GET as getPrivacy } from "../privacy/route";
import { DELETE as removeConsent, PUT as putConsent } from "./[transcriber]/consent/route";
import { GET as listAll } from "./route";

const panel = startPanel();
afterAll(() => panel.close());

const ENGINE_KEY = "chave-do-motor-inventada-nao-real-0123456789";

let org: string;
let otherOrg: string;
let owner: { id: string; cookie: string };
let ownerName: string;
let operator: { id: string; cookie: string };
let otherOwner: string;

beforeAll(async () => {
  org = await createOrganization(panel.app, "transcricao confirmacao");
  otherOrg = await createOrganization(panel.app, "transcricao outra");
  owner = await createUser(panel.app, org, "owner");
  ownerName = (await withOrg(panel.app, org, (q) => q.one<{ name: string }>("select name from users where id = $1", [owner.id])))?.name ?? "";
  operator = await createUser(panel.app, org, "operator");
  otherOwner = (await createUser(panel.app, otherOrg, "owner")).cookie;
});

const receipts = (organizationId: string) =>
  withOrg(panel.app, organizationId, (q) =>
    q.many<{ actor_user_id: string | null; payload: Record<string, unknown> }>("select actor_user_id, payload from organization_events where kind = 'transcriber_provider_confirmed' order by id"),
  );
const confirm = (cookie: string, body: object) => call(putConsent, { method: "PUT", cookie, params: { transcriber: "openai" }, body });
const list = async (cookie: string) => (await call(listAll, { cookie })).data as Array<Record<string, unknown>>;

describe("Confirmation for transcription outside the server (slice 6)", () => {
  it("Lists only real transcribers with neither a key nor confirmation", async () => {
    const all = await list(owner.cookie);
    expect(all).toEqual([{ id: "openai", label: "OpenAI (gpt-4o-mini-transcribe)", provider: "openai", processingLocation: { kind: "undeclared" }, keyConfigured: false, consent: null }]);
  });

  it("Uses the organization's OpenAI Realtime engine key and exposes only whether it exists", async () => {
    await withOrg(panel.app, org, (q) =>
      q.exec("insert into settings (organization_id, key, value, secret) values ($1, 'engine.openai-realtime.api_key', $2, true)", [org, JSON.stringify(encryptSecret(ENGINE_KEY, SECRET_KEY))]),
    );
    const response = await call(listAll, { cookie: owner.cookie });
    expect((response.data as Array<Record<string, unknown>>)[0]?.keyConfigured).toBe(true);
    expect(response.text).not.toContain(ENGINE_KEY);
    expect((await list(otherOwner))[0]?.keyConfigured).toBe(false);
  });

  it("Missing the provider's full name returns 422 without saving", async () => {
    for (const [body, code] of [
      [{}, "provider_confirmation_required"],
      [{ confirmedProvider: "elevenlabs" }, "provider_confirmation_invalid"],
    ] as const) {
      const refused = await confirm(owner.cookie, body);
      expect([refused.status, refused.code]).toEqual([422, code]);
    }
    expect((await list(owner.cookie))[0]?.consent).toBeNull();
    expect(await receipts(org)).toEqual([]);
  });

  it("Only users who can configure transcribers can confirm", async () => {
    expect((await confirm(operator.cookie, { confirmedProvider: "openai" })).status).toBe(403);
  });

  it("Saves who confirmed and when with one receipt, even on repeat confirmation, and applies only to the current organization", async () => {
    expect((await confirm(owner.cookie, { confirmedProvider: "openai" })).data).toEqual({ confirmed: true });
    expect((await confirm(owner.cookie, { confirmedProvider: "openai" })).status).toBe(200);
    expect((await list(owner.cookie))[0]?.consent).toEqual({ name: ownerName, at: NOW.toISOString() });
    expect(await receipts(org)).toEqual([{ actor_user_id: owner.id, payload: { transcriberId: "openai", provider: "openai", confirmedByName: ownerName } }]);
    expect((await list(otherOwner))[0]?.consent).toBeNull();
    const privacy = (await call(getPrivacy, { cookie: owner.cookie })).data as { history: Array<{ kind: string }> };
    expect(privacy.history.map((event) => event.kind)).toContain("transcriber_provider_confirmed");
  });

  it("Deletion clears confirmation and keeps the receipt. An unknown component returns 404", async () => {
    expect((await call(removeConsent, { method: "DELETE", cookie: owner.cookie, params: { transcriber: "openai" } })).data).toEqual({ confirmed: false });
    expect((await list(owner.cookie))[0]?.consent).toBeNull();
    expect(await receipts(org)).toHaveLength(1);
    expect((await call(putConsent, { method: "PUT", cookie: owner.cookie, params: { transcriber: "simulated" }, body: { confirmedProvider: "none" } })).status).toBe(404);
  });
});
