import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "./log";
import { WACALLS_TOKEN, startFakeWacalls } from "./testing/fake-wacalls";
import { manualTime, waitFor } from "./testing/helpers";
import { phoneOfJid, wacallsSessionName } from "./wacalls-client";
import { createWhatsAppCalls, type WhatsAppCallsState } from "./whatsapp-calls";

// Two IDs start with the same 8 characters, so use the full ID in the session name.
const ORG = "11111111-1111-4111-8111-111111111111";
const NEIGHBOR = "11111111-9999-4999-8999-999999999999";

const wacalls = await startFakeWacalls();
afterAll(() => wacalls.stop());

let channel: ReturnType<typeof createWhatsAppCalls>;
let time: ReturnType<typeof manualTime>;
beforeEach(() => {
  wacalls.sessions.clear();
  wacalls.requests.length = 0;
  wacalls.state.down = false;
  wacalls.state.nextId = 1;
  time = manualTime();
  channel = createWhatsAppCalls(wacalls.options, { schedule: time.schedule, log: silentLogger });
});
afterEach(() => channel.close());

const session = (result: WhatsAppCallsState | { code: string }) => ("session" in result ? result.session : result);
const paths = (): string[] => wacalls.requests.filter((request) => request.path !== "/api/events").map((request) => `${request.method} ${request.path}`);
const ours = () => {
  const found = wacalls.byName(wacallsSessionName(ORG));
  if (!found) throw new Error("no session for the organization");
  return found;
};

describe("WhatsApp pairing through the voice process", { timeout: 30_000 }, () => {
  it("creates the session with the full organization ID and retains a QR Code emitted before the ID", async () => {
    const connected = session(await channel.connect({ organizationId: ORG }));
    expect(connected).toEqual({ id: "s1", status: "qr", qr: "QR-s1-1", phone: null });
    expect(wacalls.byName(`deskvoice_${ORG}`)).toBeDefined();
    expect(paths()).toEqual(["GET /api/sessions", "POST /api/sessions", "GET /api/sessions"]);
  });

  it("receives the new code via SSE and reports the connected number after scanning", async () => {
    await channel.connect({ organizationId: ORG });
    wacalls.nextQr(ours());
    await waitFor(async () => (session(await channel.state({ organizationId: ORG })) as { qr: string }).qr === "QR-s1-2", "the second code");
    wacalls.scan(ours(), "5531999998888");
    expect(session(await channel.state({ organizationId: ORG }))).toEqual({ id: "s1", status: "connected", qr: null, phone: "+5531999998888" });
  });

  it("isolates codes between organizations with the same ID prefix", async () => {
    await channel.connect({ organizationId: ORG });
    expect(session(await channel.state({ organizationId: NEIGHBOR }))).toBeNull();
  });

  it("sends the token in a header and keeps it out of the URL", async () => {
    await channel.connect({ organizationId: ORG });
    await channel.disconnect({ organizationId: ORG });
    expect(wacalls.requests.length).toBeGreaterThan(3);
    for (const request of wacalls.requests) {
      expect(request.authorization).toBe(`Bearer ${WACALLS_TOKEN}`);
      expect(request.query).toBe("");
    }
  });

  it("reports an expired code and rebuilds the session on reconnect without using the re-pair route", async () => {
    await channel.connect({ organizationId: ORG });
    wacalls.expire(ours());
    await waitFor(async () => (session(await channel.state({ organizationId: ORG })) as { status: string }).status === "logged_out", "the expired code");
    wacalls.requests.length = 0;
    expect(session(await channel.connect({ organizationId: ORG }))).toMatchObject({ id: "s2", status: "qr", qr: "QR-s2-1" });
    expect(paths()).toEqual(["GET /api/sessions", "DELETE /api/sessions/s1", "POST /api/sessions", "GET /api/sessions"]);
    expect(wacalls.requests.some((request) => request.path.endsWith("/pair"))).toBe(false);
  });

  it("connecting again leaves an already connected phone alone", async () => {
    await channel.connect({ organizationId: ORG });
    wacalls.scan(ours());
    wacalls.requests.length = 0;
    expect(session(await channel.connect({ organizationId: ORG }))).toMatchObject({ status: "connected", phone: "+553133330000" });
    expect(paths()).toEqual(["GET /api/sessions"]);
  });

  it("a phone unpaired from the device does not count as connected even if a JID remains", async () => {
    await channel.connect({ organizationId: ORG });
    wacalls.scan(ours());
    wacalls.unlink(ours());
    expect(session(await channel.state({ organizationId: ORG }))).toMatchObject({ status: "logged_out", phone: null });
  });

  it("disconnects the paired session before removing it", async () => {
    await channel.connect({ organizationId: ORG });
    wacalls.scan(ours());
    wacalls.requests.length = 0;
    expect(await channel.disconnect({ organizationId: ORG })).toEqual({ session: null });
    expect(paths()).toEqual(["GET /api/sessions", "POST /api/sessions/s1/logout", "DELETE /api/sessions/s1"]);
    expect(wacalls.sessions.size).toBe(0);
  });

  it("refuses without a token and makes no service request", async () => {
    const bare = createWhatsAppCalls({ token: "", baseUrl: wacalls.options.baseUrl }, { schedule: time.schedule, log: silentLogger });
    expect(await bare.connect({ organizationId: ORG })).toMatchObject({ code: "wacalls_not_configured" });
    expect(await bare.state({ organizationId: ORG })).toMatchObject({ code: "wacalls_not_configured" });
    expect(wacalls.requests).toEqual([]);
    bare.close();
  });

  it("reports that the service is unreachable if it is down, rather than reporting no number", async () => {
    wacalls.state.down = true;
    expect(await channel.state({ organizationId: ORG })).toMatchObject({ code: "wacalls_refused" });
    const nowhere = createWhatsAppCalls({ token: WACALLS_TOKEN, baseUrl: "http://127.0.0.1:1" }, { schedule: time.schedule, log: silentLogger });
    expect(await nowhere.state({ organizationId: ORG })).toMatchObject({ code: "wacalls_unreachable" });
    nowhere.close();
  });

  it("reconnects SSE with increasing delay and receives the next code", async () => {
    await channel.connect({ organizationId: ORG });
    await waitFor(() => wacalls.streams() === 1, "the events stream");
    wacalls.dropStreams();
    await waitFor(() => time.pending() === 1, "the retry to be scheduled");
    time.advance(999);
    expect(wacalls.streams()).toBe(0);
    time.advance(1);
    await waitFor(() => wacalls.streams() === 1, "the events stream again");
    wacalls.nextQr(ours());
    await waitFor(async () => (session(await channel.state({ organizationId: ORG })) as { qr: string }).qr === "QR-s1-2", "the code after reconnecting");
  });

  it("extracts the phone from a device JID and treats a hidden @lid as no phone number", () => {
    expect(phoneOfJid("5531999998888:12@s.whatsapp.net")).toBe("+5531999998888");
    expect(phoneOfJid("5531999998888@s.whatsapp.net")).toBe("+5531999998888");
    expect(phoneOfJid("123456789@lid")).toBeNull();
    expect(phoneOfJid("")).toBeNull();
  });
});
