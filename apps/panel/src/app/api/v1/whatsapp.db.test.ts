import { withOrg, withSystem } from "@deskvoice/core";
import { wahaSessionName } from "@deskvoice/tools/waha";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { QR_PNG, WAHA_KEY, startFakeWaha } from "../../../../../../packages/tools/test/fake-waha";
import { fakeMcp } from "../../../../../../packages/tools/test/mcp-server";
import { AGENT_TOKEN, NOW, call, createOrganization, createUser, startPanel } from "../../../../test/kit";
import type { WhatsAppView } from "../../../server/whatsapp";
import { GET as readSetting, PUT as writeSetting } from "./settings/[key]/route";
import { POST as agent } from "./system/agent/route";
import { GET as health } from "./system/health/route";
import { POST as connect } from "./whatsapp/connect/route";
import { POST as crmCheck } from "./whatsapp/crm-check/route";
import { POST as disconnect } from "./whatsapp/disconnect/route";
import { GET as read } from "./whatsapp/route";
import { POST as service } from "./whatsapp/service/route";
import { POST as sendTest } from "./whatsapp/test/route";

const panel = startPanel();
const waha = await startFakeWaha();
beforeEach(() => {
  panel.clock.at = NOW;
  panel.deps.waha = waha.options;
  waha.sent.length = 0;
  waha.requests.length = 0;
  waha.contacts.clear();
});
afterAll(async () => {
  await waha.stop();
  await panel.close();
});

type Person = Awaited<ReturnType<typeof createUser>>;
/** Simulate an agent check-in with an optional WhatsApp service status. */
const agentSays = (whatsapp?: unknown) => call(agent, { method: "POST", body: { version: "0.3.0", ...(whatsapp !== undefined && { whatsapp }) }, headers: { authorization: `Bearer ${AGENT_TOKEN}` } });
const wantService = (cookie: string, wanted: boolean) => call(service, { method: "POST", cookie, body: { wanted } });
/** An organization with an owner that has not requested the service. The agent reports that the service is absent from the server. */
const bareOrg = async (label: string): Promise<{ org: string; owner: Person; session: string }> => {
  const org = await createOrganization(panel.app, label);
  const owner = await createUser(panel.app, org, "owner");
  await agentSays({ state: "absent" });
  return { org, owner, session: wahaSessionName(org) };
};
/** An organization requested the service and the agent already started WAHA. This is the starting state for pairing. */
const newOrg = async (label: string): Promise<{ org: string; owner: Person; session: string }> => {
  const created = await bareOrg(label);
  await wantService(created.owner.cookie, true);
  await agentSays({ state: "running" });
  return created;
};
const state = async (cookie: string): Promise<WhatsAppView> => (await call(read, { cookie })).data as WhatsAppView;
const start = (cookie: string, body: unknown = {}) => call(connect, { method: "POST", cookie, body });
const allNotices = async (org: string): Promise<string[]> =>
  (await withOrg(panel.app, org, (q) => q.many<{ body: string }>("select body from notifications where channel = 'panel' order by created_at, id"))).map((row) => row.body);
/** Notices about connecting a number. Service installation and removal have separate tests. */
const notices = async (org: string): Promise<string[]> => (await allNotices(org)).filter((body) => !body.includes("WhatsApp service"));
const connector = (org: string) => withOrg(panel.app, org, (q) => q.one<{ value: unknown; secret: boolean }>("select value, secret from settings where key = 'whatsapp.connector'"));
const setWhatsapp = (org: string, userId: string, e164: string) => withOrg(panel.app, org, (q) => q.exec("update users set whatsapp_e164 = $2 where id = $1", [userId, e164]));
const refusal = (result: { status: number; code: string | undefined }) => [result.status, result.code];
const wahaCalls = (): string[] => waha.requests.map((request) => `${request.method} ${request.path}`);
/** The person scans the QR code with their phone. */
const scan = (session: string, digits = "553133330000"): void => waha.connect(session, digits);
/** An already connected organization whose connection notice was created. */
const connectedOrg = async (label: string) => {
  const created = await newOrg(label);
  await start(created.owner.cookie);
  scan(created.session);
  await state(created.owner.cookie);
  // Run subsequent events later so notices are sorted by date.
  panel.clock.at = new Date(panel.clock.at.getTime() + 60_000);
  return created;
};

describe("who can use the WhatsApp block", () => {
  it("answers nobody without a panel session: the QR code is never served to a stranger", async () => {
    const { owner } = await newOrg("wa anonymous");
    await start(owner.cookie);
    waha.requests.length = 0;
    for (const [handler, method] of [[read, "GET"], [connect, "POST"], [disconnect, "POST"], [sendTest, "POST"], [service, "POST"]] as const) {
      const result = await call(handler, { method, ...(method === "POST" && { body: { wanted: true } }) });
      expect(refusal(result), method).toEqual([401, "unauthenticated"]);
      expect(result.text).not.toContain(QR_PNG);
    }
    expect(waha.requests).toEqual([]);
  });

  it("refuses an operator on every route, before anything reaches WAHA", async () => {
    const { org, owner, session } = await newOrg("wa operator");
    await start(owner.cookie);
    scan(session);
    await state(owner.cookie);
    const operator = await createUser(panel.app, org, "operator");
    waha.requests.length = 0;
    for (const [handler, method] of [[read, "GET"], [connect, "POST"], [disconnect, "POST"], [sendTest, "POST"], [service, "POST"]] as const) {
      expect(refusal(await call(handler, { method, cookie: operator.cookie, ...(method === "POST" && { body: { wanted: false } }) })), method).toEqual([403, "forbidden"]);
    }
    expect(waha.requests).toEqual([]);
    expect(await state(owner.cookie)).toMatchObject({ service: "running", status: "connected" });
  });

  it("lets an admin connect", async () => {
    const { org } = await newOrg("wa admin");
    const admin = await createUser(panel.app, org, "admin");
    expect((await start(admin.cookie)).status).toBe(200);
  });
});

describe("connecting by QR code", () => {
  it("before anyone connects, no session exists in WAHA: the panel only looks, and creates nothing", async () => {
    const { owner, session } = await newOrg("wa idle");
    expect(await state(owner.cookie)).toEqual({
      available: true, service: "running", serviceReason: null, serviceWarning: null, disk: null, agent: "responding",
      status: "disconnected", failure: null, phone: null, connectedAt: null, qr: null, replaces: null,
    });
    expect(wahaCalls()).toEqual([`GET /api/sessions/${session}`]);
    expect(waha.sessions.has(session)).toBe(false);
  });

  it("a session that WAHA resumed while the panel says disconnected is undone, instead of a number sending without the screen saying so", async () => {
    const { org, owner, session } = await newOrg("wa stray");
    // Pairing state lives in a volume that survives service removal, so WAHA resumes it after reinstalling.
    waha.connect(session, "553133330000");
    expect(await state(owner.cookie)).toMatchObject({ status: "disconnected", phone: null });
    expect(wahaCalls()).toEqual([`GET /api/sessions/${session}`, `POST /api/sessions/${session}/logout`, `POST /api/sessions/${session}/stop`]);
    expect(waha.sessions.get(session)).toMatchObject({ status: "STOPPED", me: null });
    expect(await connector(org)).toBeNull();
    waha.requests.length = 0;
    await state(owner.cookie);
    expect(wahaCalls()).toEqual([`GET /api/sessions/${session}`]);
  });

  it("says the service is not available on an installation without the WAHA key, and refuses to connect", async () => {
    const { org, owner } = await newOrg("wa no key");
    panel.deps.waha = { apiKey: "" };
    expect((await state(owner.cookie)).available).toBe(false);
    expect(refusal(await start(owner.cookie))).toEqual([409, "whatsapp_unavailable"]);
    expect(await connector(org)).toBeNull();
  });

  it("the health check, which every open tab reads each minute, asks the WAHA for the state but never fetches the QR image", async () => {
    const { owner, session } = await newOrg("wa health no qr");
    expect((await start(owner.cookie)).data).toMatchObject({ status: "qr" });
    waha.requests.length = 0;
    const result = await call(health, { cookie: owner.cookie });
    expect(result.status).toBe(200);
    expect(wahaCalls().some((request) => request.includes(`/sessions/${session}`))).toBe(true);
    expect(wahaCalls().filter((request) => request.includes("/auth/qr"))).toEqual([]);
    // The Settings page continues to include the image.
    expect((await state(owner.cookie)).qr).toBe(`data:image/png;base64,${QR_PNG}`);
  });

  it("creates the session, makes the connected number the connector and serves the QR code from the panel itself", async () => {
    const { org, owner, session } = await newOrg("wa connect");
    const result = await start(owner.cookie);
    expect(result.data).toMatchObject({ available: true, status: "qr", qr: `data:image/png;base64,${QR_PNG}`, phone: null, replaces: null });
    expect(waha.sessions.get(session)).toMatchObject({ status: "SCAN_QR_CODE", config: { ignore: { status: true, groups: true, channels: true, broadcast: true } } });
    expect(await connector(org)).toEqual({ value: { type: "waha" }, secret: false });
    // The browser never receives the key or address of WAHA.
    for (const text of [result.text, (await call(read, { cookie: owner.cookie })).text, (await call(readSetting, { cookie: owner.cookie, params: { key: "whatsapp.connector" } })).text]) {
      expect(text).not.toContain(WAHA_KEY);
      expect(text).not.toContain(waha.baseUrl);
      expect(text).not.toContain("waha:3000");
    }
    expect(await notices(org)).toEqual([]);
  });

  it("once the code is read: shows the number and since when, and leaves one notice however many times the screen asks", async () => {
    const { org, owner, session } = await newOrg("wa scanned");
    await start(owner.cookie);
    scan(session, "5531988887777");
    panel.clock.at = new Date(NOW.getTime() + 30_000);
    const [first, second] = await Promise.all([state(owner.cookie), state(owner.cookie)]);
    expect(first).toMatchObject({ status: "connected", phone: "+5531988887777", qr: null });
    expect(second).toMatchObject({ status: "connected", phone: "+5531988887777" });
    expect((await state(owner.cookie)).connectedAt).toBe(panel.clock.at.toISOString());
    expect(await notices(org)).toEqual(["WhatsApp connected: +5531988887777. Notifications and agent messages will now be sent from this number."]);
  });

  it("warns before replacing a connector that was already configured, and replaces only with the confirmation", async () => {
    const { org, owner } = await newOrg("wa replace");
    await call(writeSetting, { method: "PUT", cookie: owner.cookie, params: { key: "whatsapp.connector" }, body: { value: { type: "webhook", url: "https://wa.example.com/send", token: "old-token" } } });
    expect((await state(owner.cookie)).replaces).toEqual({ type: "webhook", url: "https://wa.example.com/send" });

    waha.requests.length = 0;
    expect(refusal(await start(owner.cookie))).toEqual([409, "connector_replace_required"]);
    expect(waha.requests).toEqual([]);
    expect((await connector(org))?.value).toMatchObject({ type: "webhook" });

    expect((await start(owner.cookie, { replace: true })).data).toMatchObject({ status: "qr", replaces: null });
    expect((await connector(org))?.value).toEqual({ type: "waha" });
  });

  it("does not let the connector be swapped or removed underneath a connected number", async () => {
    const { org, owner } = await connectedOrg("wa guard");
    const put = (value: unknown) => call(writeSetting, { method: "PUT", cookie: owner.cookie, params: { key: "whatsapp.connector" }, body: { value } });
    expect(refusal(await put({ type: "webhook", url: "https://wa.example.com/send", token: "t" }))).toEqual([409, "whatsapp_connected"]);
    expect(refusal(await put(null))).toEqual([409, "whatsapp_connected"]);
    // The settings route cannot write type `waha`, with or without an address.
    const other = await bareOrg("wa guard b");
    expect(refusal(await call(writeSetting, { method: "PUT", cookie: other.owner.cookie, params: { key: "whatsapp.connector" }, body: { value: { type: "waha", url: "https://evil.example.com", token: "t" } } }))).toEqual([400, "validation_error"]);
    expect((await connector(org))?.value).toEqual({ type: "waha" });
    expect((await call(readSetting, { cookie: owner.cookie, params: { key: "whatsapp.connector" } })).data).toEqual({ key: "whatsapp.connector", value: { type: "waha" } });
  });

  it("keeps each organization on its own session", async () => {
    const a = await connectedOrg("wa org a");
    const b = await newOrg("wa org b");
    expect(a.session).not.toBe(b.session);
    expect(await state(b.owner.cookie)).toMatchObject({ status: "disconnected", phone: null });
    expect(await notices(b.org)).toEqual([]);
  });
});

describe("test message", () => {
  it("asks the person to save their own WhatsApp first", async () => {
    const { owner } = await connectedOrg("wa test no contact");
    expect(refusal(await call(sendTest, { method: "POST", cookie: owner.cookie, body: {} }))).toEqual([400, "whatsapp_contact_required"]);
    expect(waha.sent).toEqual([]);
  });

  it("goes to the WhatsApp of whoever is logged in, at the canonical address", async () => {
    const { org, owner, session } = await connectedOrg("wa test ok");
    await setWhatsapp(org, owner.id, "+5531999998888");
    waha.contacts.set("5531999998888", "553199998888@c.us");
    expect((await call(sendTest, { method: "POST", cookie: owner.cookie, body: {} })).data).toEqual({ to: "+5531999998888", addressVerified: true });
    expect(waha.sent).toEqual([{ session, chatId: "553199998888@c.us", text: expect.stringContaining("Arcanex Voice test message") as string }]);
  });

  it("is written in the language of the screen of whoever clicked, and only in one of the three fixed texts", async () => {
    const { org, owner } = await connectedOrg("wa test locale");
    await setWhatsapp(org, owner.id, "+5531999998888");
    waha.contacts.set("5531999998888", "553199998888@c.us");
    await call(sendTest, { method: "POST", cookie: owner.cookie, body: { locale: "en" } });
    await call(sendTest, { method: "POST", cookie: owner.cookie, body: { locale: "es" } });
    expect(waha.sent.map((message) => message.text)).toEqual([expect.stringMatching(/^Arcanex Voice test message\./) as string, expect.stringMatching(/^Mensaje de prueba de Arcanex Voice\./) as string]);
    expect(refusal(await call(sendTest, { method: "POST", cookie: owner.cookie, body: { locale: "fr", text: "anything" } }))).toEqual([400, "validation_error"]);
    expect(waha.sent).toHaveLength(2);
  });

  it("still goes out, saying the address was not confirmed, when WAHA refuses the address lookup itself", async () => {
    const { org, owner, session } = await connectedOrg("wa test no lookup");
    await setWhatsapp(org, owner.id, "+5531999998888");
    waha.override("GET /api/contacts/check-exists", { status: 400, body: { message: "Enable NOWEB store" } });
    expect((await call(sendTest, { method: "POST", cookie: owner.cookie, body: {} })).data).toEqual({ to: "+5531999998888", addressVerified: false });
    waha.override("GET /api/contacts/check-exists", undefined);
    expect(waha.sent).toEqual([{ session, chatId: "5531999998888@c.us", text: expect.any(String) as string }]);
  });

  it("says so when the number is not on WhatsApp or the session is not connected, and sends nothing", async () => {
    const { org, owner, session } = await connectedOrg("wa test fails");
    await setWhatsapp(org, owner.id, "+5531999998888");
    expect(refusal(await call(sendTest, { method: "POST", cookie: owner.cookie, body: {} }))).toEqual([400, "whatsapp_number_not_found"]);
    const live = waha.sessions.get(session);
    if (live) live.status = "STARTING";
    expect(refusal(await call(sendTest, { method: "POST", cookie: owner.cookie, body: {} }))).toEqual([409, "whatsapp_not_connected"]);
    expect(waha.sent).toEqual([]);
  });

  it("goes through the operator connector, the same path as a notice", async () => {
    const { org, owner } = await bareOrg("wa test connector");
    const phone = "+5531999998888";
    await setWhatsapp(org, owner.id, phone);
    await call(writeSetting, { method: "PUT", cookie: owner.cookie, params: { key: "whatsapp.connector" }, body: { value: { type: "webhook", url: "https://wa.example.com/send", token: "hook-token" } } });

    const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const before = panel.deps.fetch;
    // `safeFetch` builds delivery with `Headers`. Normalization lowercases names as sent on the wire.
    const headers = (init: RequestInit): Record<string, string> => Object.fromEntries(new Headers(init.headers).entries());
    panel.deps.fetch = async (input, init = {}) => {
      sent.push({ url: String(input), headers: headers(init), body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response("{}", { status: 200 });
    };
    try {
      expect((await call(sendTest, { method: "POST", cookie: owner.cookie, body: {} })).data).toEqual({ to: phone, addressVerified: true });
    } finally {
      panel.deps.fetch = before;
    }

    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://wa.example.com/send");
    expect(sent[0]?.body).toMatchObject({ to: phone, callId: null });
    expect(String(sent[0]?.body.text)).toContain("Arcanex Voice test message");
    expect(sent[0]?.headers.authorization).toBe("Bearer hook-token");
    // An address-based connector does not use a number paired through a QR code.
    expect(waha.sent).toEqual([]);
  });

  it("says the connector refused, instead of a nameless server error", async () => {
    const { org, owner } = await bareOrg("wa test connector refuses");
    await setWhatsapp(org, owner.id, "+5531999998888");
    await call(writeSetting, { method: "PUT", cookie: owner.cookie, params: { key: "whatsapp.connector" }, body: { value: { type: "deskcomm", url: "https://crm.example.test/send", token: "hook-token" } } });

    const before = panel.deps.fetch;
    panel.deps.fetch = async () => new Response("no", { status: 500 });
    try {
      expect(refusal(await call(sendTest, { method: "POST", cookie: owner.cookie, body: {} }))).toEqual([502, "whatsapp_connector_refused"]);
    } finally {
      panel.deps.fetch = before;
    }
    expect(waha.sent).toEqual([]);
  });
});

describe("disconnecting and failing", () => {
  it("disconnect unpairs first and stops after, removes the connector and leaves a notice naming who did it", async () => {
    const { org, owner, session } = await connectedOrg("wa disconnect");
    waha.requests.length = 0;
    const result = await call(disconnect, { method: "POST", cookie: owner.cookie, body: {} });
    expect(result.data).toMatchObject({ status: "disconnected", phone: null, connectedAt: null, qr: null });
    expect(wahaCalls()).toEqual([`POST /api/sessions/${session}/logout`, `POST /api/sessions/${session}/stop`]);
    expect(waha.sessions.get(session)).toMatchObject({ status: "STOPPED", me: null });
    expect(await connector(org)).toBeNull();
    expect((await notices(org)).at(-1)).toBe("Test owner disconnected WhatsApp +553133330000. WhatsApp notifications and messages will resume when a number is connected.");
    // After disconnect, the panel only checks that the session stays stopped.
    waha.requests.length = 0;
    expect((await state(owner.cookie)).status).toBe("disconnected");
    expect(wahaCalls()).toEqual([`GET /api/sessions/${session}`]);
  });

  it("a session that dropped shows as failed with the reason and a notice; connecting again starts from scratch", async () => {
    const { org, owner, session } = await connectedOrg("wa dropped");
    const live = waha.sessions.get(session);
    if (live) live.status = "FAILED";
    expect(await state(owner.cookie)).toMatchObject({ status: "failed", failure: "FAILED", phone: "+553133330000" });
    await state(owner.cookie);
    expect((await notices(org)).slice(1)).toEqual(["WhatsApp +553133330000 disconnected. To resume sending notifications and messages, reconnect a number in Settings → WhatsApp."]);

    waha.requests.length = 0;
    expect((await start(owner.cookie)).data).toMatchObject({ status: "qr", failure: null, qr: expect.any(String) as string });
    expect(wahaCalls().slice(0, 6)).toEqual([
      `GET /api/sessions/${session}`,
      `POST /api/sessions/${session}/stop`,
      `POST /api/sessions/${session}/logout`,
      `GET /api/sessions/${session}`,
      `POST /api/sessions/${session}/start`,
      `GET /api/sessions/${session}`,
    ]);
  });

  it("a session that came back stopped is started again without throwing the pairing away", async () => {
    const { owner, session } = await connectedOrg("wa stopped");
    const live = waha.sessions.get(session);
    if (live) live.status = "STOPPED";
    expect(await state(owner.cookie)).toMatchObject({ status: "failed", failure: "STOPPED" });
    waha.requests.length = 0;
    expect((await start(owner.cookie)).data).toMatchObject({ status: "connected", phone: "+553133330000" });
    expect(wahaCalls()).not.toContain(`POST /api/sessions/${session}/logout`);
  });

  it("a QR code nobody read in time shows as expired, and a session that vanished from WAHA as missing", async () => {
    const { org, owner, session } = await newOrg("wa expired");
    await start(owner.cookie);
    const live = waha.sessions.get(session);
    if (live) live.status = "FAILED";
    expect(await state(owner.cookie)).toMatchObject({ status: "failed", failure: "qr_expired", qr: null });
    expect(await notices(org)).toEqual(["WhatsApp could not connect. The QR code expired or the connection failed. Try again in Settings → WhatsApp."]);

    const gone = await connectedOrg("wa missing");
    waha.sessions.delete(gone.session);
    expect(await state(gone.owner.cookie)).toMatchObject({ status: "failed", failure: "missing" });
  });

  it("when WAHA does not answer, or answers outside the contract, the screen gets a clear error and the saved state is kept", async () => {
    const { owner, session } = await connectedOrg("wa down");
    panel.deps.waha = { apiKey: WAHA_KEY, baseUrl: "http://127.0.0.1:1" };
    expect(refusal(await call(read, { cookie: owner.cookie }))).toEqual([502, "whatsapp_service_down"]);
    panel.deps.waha = waha.options;
    waha.override(`GET /api/sessions/${session}`, { status: 200, body: { name: session, status: "WORKING", me: "not an object" } });
    expect(refusal(await call(read, { cookie: owner.cookie }))).toEqual([502, "whatsapp_service_down"]);
    waha.override(`GET /api/sessions/${session}`, undefined);
    expect((await state(owner.cookie)).status).toBe("connected");
  });
});

describe("the WhatsApp service exists only on the server of whoever asked for it", () => {
  // Both service tables, as in `update.db.test.ts`. `whatsappCalls` comes from `whatsapp_call_sessions`,
  // which another test file might have left enabled.
  const nobodyWants = () =>
    withSystem(panel.app, async (q) => {
      await q.exec("update whatsapp_sessions set service_wanted = false");
      await q.exec("update whatsapp_call_sessions set service_wanted = false");
    });
  const answer = async (whatsapp?: unknown) => (await agentSays(whatsapp)).data;

  it("by default it is not installed: the screen says so, nothing is asked of WAHA and the agent hears no", async () => {
    await nobodyWants();
    const { owner } = await bareOrg("svc default");
    expect(await state(owner.cookie)).toMatchObject({ available: true, service: "absent", serviceReason: null, agent: "responding", status: "disconnected", qr: null });
    expect(await answer({ state: "absent" })).toEqual({ update: false, whatsapp: false, whatsappCalls: false });
    expect(waha.requests).toEqual([]);
  });

  it("refuses to connect a number while the service is not running, without reaching WAHA", async () => {
    const { owner } = await bareOrg("svc connect early");
    expect(refusal(await start(owner.cookie))).toEqual([409, "whatsapp_service_absent"]);
    await wantService(owner.cookie, true);
    expect(refusal(await start(owner.cookie))).toEqual([409, "whatsapp_service_absent"]);
    expect(waha.requests).toEqual([]);
  });

  it("installing only records the wish: the agent hears yes, and the screen follows what the agent tells", async () => {
    await nobodyWants();
    const { org, owner } = await bareOrg("svc install");
    expect((await wantService(owner.cookie, true)).data).toMatchObject({ service: "preparing", agent: "responding" });
    expect(await answer({ state: "absent" })).toEqual({ update: false, whatsapp: true, whatsappCalls: false });
    expect((await state(owner.cookie)).service).toBe("preparing");

    panel.clock.at = new Date(NOW.getTime() + 30_000);
    expect(await answer({ state: "failed", reason: "pull_failed" })).toEqual({ update: false, whatsapp: true, whatsappCalls: false });
    expect(await state(owner.cookie)).toMatchObject({ service: "failed", serviceReason: "pull_failed" });

    panel.clock.at = new Date(NOW.getTime() + 60_000);
    expect(await answer({ state: "running" })).toEqual({ update: false, whatsapp: true, whatsappCalls: false });
    await answer({ state: "running" });
    expect(await state(owner.cookie)).toMatchObject({ service: "running", serviceReason: null, status: "disconnected" });
    expect(await allNotices(org)).toEqual([
      "Test owner requested the WhatsApp service. The server will download and start it in a few minutes.",
      "The server could not install or remove the WhatsApp service. It will try again in a few minutes. Check the reason in Settings → WhatsApp.",
      "The WhatsApp service is installed on this server. Connect a number in Settings → WhatsApp.",
    ]);
    // While the service was down, nothing queried WAHA. Once up, the panel only reads status.
    expect(waha.requests.map((request) => request.method)).toEqual(["GET"]);
  });

  it("answers the agent with the booleans and nothing else, whatever the report says about WhatsApp", async () => {
    await nobodyWants();
    const { owner } = await bareOrg("svc contract");
    await wantService(owner.cookie, true);
    for (const report of [{ state: "running" }, { state: "dancing" }, { state: "failed", reason: "rm -rf /" }, "running", { image: "evil/waha:latest", command: "up" }, undefined]) {
      const result = await agentSays(report);
      expect(JSON.parse(result.text), JSON.stringify(report)).toEqual({ ok: true, data: { update: false, whatsapp: true, whatsappCalls: false } });
    }
    // Treat an unknown report as "o agente não contou" instead of inventing a state.
    expect(await state(owner.cookie)).toMatchObject({ service: "preparing", serviceReason: null });
    await agentSays({ state: "failed", reason: "rm -rf /" });
    expect(await state(owner.cookie)).toMatchObject({ service: "failed", serviceReason: null });
  });

  it("says when the agent of the server never spoke or went silent, since the request would wait forever", async () => {
    const { owner } = await bareOrg("svc agent");
    await wantService(owner.cookie, true);
    panel.clock.at = new Date(NOW.getTime() + 6 * 60_000);
    expect(await state(owner.cookie)).toMatchObject({ service: "preparing", agent: "silent" });
    await withSystem(panel.app, (q) => q.exec("delete from update_agent_status"));
    expect(await state(owner.cookie)).toMatchObject({ service: "preparing", agent: "never" });
  });

  it("removing is refused with a number connected; without one, the agent hears no and the screen follows until it is gone", async () => {
    await nobodyWants();
    const { org, owner, session } = await bareOrg("svc remove");
    await wantService(owner.cookie, true);
    await agentSays({ state: "running" });
    await start(owner.cookie);
    expect(refusal(await wantService(owner.cookie, false))).toEqual([409, "whatsapp_connected"]);
    scan(session);
    await state(owner.cookie);
    expect(refusal(await wantService(owner.cookie, false))).toEqual([409, "whatsapp_connected"]);
    expect(await answer({ state: "running" })).toEqual({ update: false, whatsapp: true, whatsappCalls: false });

    // The connection dropped and left the `waha` connector saved. Removing the service removes it too.
    const live = waha.sessions.get(session);
    if (live) live.status = "FAILED";
    expect((await state(owner.cookie)).status).toBe("failed");
    panel.clock.at = new Date(NOW.getTime() + 120_000);
    waha.requests.length = 0;
    expect((await wantService(owner.cookie, false)).data).toMatchObject({ service: "removing", status: "disconnected", phone: null, failure: null });
    expect(await connector(org)).toBeNull();
    // Before removal, clear any pairing left in WAHA. The volume survives, and otherwise reinstalling would
    // restore the connected number.
    expect(wahaCalls()).toEqual([`POST /api/sessions/${session}/logout`, `POST /api/sessions/${session}/stop`]);
    expect(waha.sessions.get(session)).toMatchObject({ status: "STOPPED", me: null });
    expect(await answer({ state: "running" })).toEqual({ update: false, whatsapp: false, whatsappCalls: false });
    expect((await state(owner.cookie)).service).toBe("removing");
    panel.clock.at = new Date(NOW.getTime() + 180_000);
    expect(await answer({ state: "absent" })).toEqual({ update: false, whatsapp: false, whatsappCalls: false });
    expect(await state(owner.cookie)).toMatchObject({ service: "absent", status: "disconnected" });
    expect((await allNotices(org)).slice(-2)).toEqual([
      "Test owner requested removal of the WhatsApp service. This disconnects the number and frees memory and disk space shortly.",
      "The WhatsApp service was removed from this server.",
    ]);
  });

  it("removing still goes through when WAHA does not answer the logout: it is best effort", async () => {
    const { owner } = await newOrg("svc remove down");
    panel.deps.waha = { apiKey: WAHA_KEY, baseUrl: "http://127.0.0.1:1" };
    expect((await wantService(owner.cookie, false)).data).toMatchObject({ service: "removing", status: "disconnected" });
  });

  it("no disk: the screen gets the closed code and how much there is and how much it takes, as numbers only", async () => {
    await nobodyWants();
    const { owner } = await bareOrg("svc no disk");
    await wantService(owner.cookie, true);
    expect(await answer({ state: "failed", reason: "no_disk", freeDiskMb: 4000, neededDiskMb: 5120 })).toEqual({ update: false, whatsapp: true, whatsappCalls: false });
    expect(await state(owner.cookie)).toMatchObject({ service: "failed", serviceReason: "no_disk", disk: { freeMb: 4000, neededMb: 5120 }, serviceWarning: null });
    // Do not show disk figures that are invalid or arrive outside an out-of-space state.
    await answer({ state: "failed", reason: "no_disk", freeDiskMb: "4000; rm -rf /", neededDiskMb: -1 });
    expect(await state(owner.cookie)).toMatchObject({ service: "failed", serviceReason: "no_disk", disk: null });
    await answer({ state: "failed", reason: "pull_failed", freeDiskMb: 4000, neededDiskMb: 5120 });
    expect(await state(owner.cookie)).toMatchObject({ serviceReason: "pull_failed", disk: null });
  });

  it("warnings ride along with the state they belong to: low memory with the service up, image kept with it gone", async () => {
    await nobodyWants();
    const { owner } = await bareOrg("svc warnings");
    await wantService(owner.cookie, true);
    await answer({ state: "absent", warning: "low_memory" });
    expect(await state(owner.cookie)).toMatchObject({ service: "preparing", serviceWarning: null });
    await answer({ state: "running", warning: "low_memory" });
    expect(await state(owner.cookie)).toMatchObject({ service: "running", serviceWarning: "low_memory" });
    await answer({ state: "running", warning: "buy more ram at evil.example" });
    expect(await state(owner.cookie)).toMatchObject({ service: "running", serviceWarning: null });

    await wantService(owner.cookie, false);
    await answer({ state: "absent", warning: "image_kept" });
    expect(await state(owner.cookie)).toMatchObject({ service: "absent", serviceWarning: "image_kept" });
    await answer({ state: "absent" });
    expect(await state(owner.cookie)).toMatchObject({ service: "absent", serviceWarning: null });
  });

  it("one organization that wants it is enough for the installation, and an agent that does not tell the service state changes nothing", async () => {
    await nobodyWants();
    const a = await bareOrg("svc two a");
    const b = await bareOrg("svc two b");
    await wantService(a.owner.cookie, true);
    expect(await answer()).toEqual({ update: false, whatsapp: true, whatsappCalls: false });
    expect((await state(b.owner.cookie)).service).toBe("absent");
    expect((await state(a.owner.cookie)).service).toBe("preparing");
  });
});


describe("checking the connector CRM (issue 330, slice 2b)", () => {
  const CRM = "https://crm.example.test";
  const CHANNEL = { id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c77", provider: "waha", display_name: "Número da loja", phone_number: "+19146200000" };
  const saveConnector = (cookie: string, value: unknown) => call(writeSetting, { method: "PUT", cookie, params: { key: "whatsapp.connector" }, body: { value } });

  it("checks both CRM ports with the saved token and lists the channels, without the token in the answer", async () => {
    const { owner } = await bareOrg("wa crm check");
    await saveConnector(owner.cookie, { type: "deskcomm", url: CRM, crmUrl: CRM, token: "dsk_token-guardado" });

    const mcp = fakeMcp();
    const rest: Array<{ url: string; authorization: string | null }> = [];
    const before = panel.deps.fetch;
    panel.deps.fetch = async (input, init) => {
      if (String(input).endsWith("/api/mcp")) return mcp.fetch(input, init);
      rest.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return Response.json({ data: [CHANNEL] });
    };
    try {
      const result = await call(crmCheck, { method: "POST", cookie: owner.cookie, body: {} });
      expect(result.data).toEqual({ mcp: "ok", rest: "ok", channels: [{ id: CHANNEL.id, provider: "waha", name: "Número da loja", phone: "+19146200000" }] });
      expect(result.text).not.toContain("dsk_token-guardado");
    } finally {
      panel.deps.fetch = before;
    }
    expect(rest).toEqual([{ url: `${CRM}/api/v1/channel-sessions`, authorization: "Bearer dsk_token-guardado" }]);
    expect(mcp.requests.find((request) => request.rpc.method === "tools/call")?.headers.authorization).toBe("Bearer dsk_token-guardado");
    // The check only reads. Neither path sends a message.
    expect(waha.sent).toEqual([]);
  });

  it("refuses when there is no CRM to check: no connector, a webhook, or the old deskcomm format", async () => {
    const { owner } = await bareOrg("wa crm check refused");
    const calls: string[] = [];
    const before = panel.deps.fetch;
    panel.deps.fetch = async (input) => {
      calls.push(String(input));
      return new Response("{}");
    };
    try {
      expect(refusal(await call(crmCheck, { method: "POST", cookie: owner.cookie, body: {} }))).toEqual([409, "deskcomm_crm_not_configured"]);
      for (const value of [{ type: "webhook", url: "https://hooks.example.test/wa", token: "t" }, { type: "deskcomm", url: "https://crm.example.test/send", token: "t" }]) {
        await saveConnector(owner.cookie, value);
        expect(refusal(await call(crmCheck, { method: "POST", cookie: owner.cookie, body: {} }))).toEqual([409, "deskcomm_crm_not_configured"]);
      }
    } finally {
      panel.deps.fetch = before;
    }
    expect(calls).toEqual([]);
  });
});
