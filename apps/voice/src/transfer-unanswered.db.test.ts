// If transfer fails, clear the call's "transferida" status and send the briefing to the team.
import { withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import type { AudioSocketConnection } from "./audiosocket";
import { AsteriskCalls } from "./asterisk-transport";
import { callOf, createAgent, createCall, createOrganization, createTrunk, eventsOf, fakeAri, fakeClock } from "./testing/db";

const { app, owner } = openTestDbs();

afterAll(async () => {
  await app.close();
  await owner.close();
});

const DESTINO = "+5511988887777";

/** Provide only what transport uses. This check covers transfer completion without audio. */
const conexao = (id: string): AudioSocketConnection => ({
  id,
  onAudio: () => undefined,
  onDtmf: () => undefined,
  onClose: () => undefined,
  sendAudio: () => undefined,
  clearAudio: () => undefined,
  spokenMs: () => 0,
  sendTone: () => Promise.resolve(),
  drained: async () => undefined,
  close: () => undefined,
});

/** Call with the briefing written by the tool before requesting transfer. */
const cenario = async (label: string, dialStatus: string) => {
  const org = await createOrganization(app, label);
  const agentId = await createAgent(app, org);
  const trunkId = await createTrunk(app, org);
  const callId = await createCall(app, org, agentId, fakeClock().now());
  await withSystem(app, (q) =>
    q.exec("update calls set status = 'transferred', end_reason = 'transferred', from_e164 = '+5541999998888' where id = $1", [callId]),
  );
  await withSystem(app, (q) =>
    q.exec("insert into call_events (organization_id, call_id, kind, payload, at) values ($1, $2, 'transfer_started', $3, now())", [
      org,
      callId,
      JSON.stringify({ to: DESTINO, reason: "quer falar com o financeiro", summary: "Cliente quer a segunda via do boleto de outubro." }),
    ]),
  );

  const ari = fakeAri();
  const calls = new AsteriskCalls({ ari, db: app, clock: fakeClock(), log: () => undefined });
  const channelId = `channel-${label}`;
  calls.expect({ callId, channelId, organizationId: org, agentId, trunkId });
  // `attach` carries the call ID as AudioSocket provides it. This lets transport request transfer
  // (`transferTo`) before the dialplan returns `DIALSTATUS`.
  await calls.attach(conexao(callId))?.transport.transfer(DESTINO);
  await calls.transferEnded(channelId, dialStatus);

  const avisos = await withSystem(app, (q) =>
    q.many<{ channel: string; body: string }>("select channel, body from notifications where call_id = $1", [callId]),
  );
  return { callId, ari, avisos };
};

describe("transfer that does not complete", () => {
  it("when unanswered, changes the end reason and sends the operator the callback briefing", async () => {
    const { callId, ari, avisos } = await cenario("transfer-noanswer", "NOANSWER");

    expect(await callOf(app, callId)).toMatchObject({ status: "transferred", end_reason: "transfer_unanswered" });
    expect(avisos).toHaveLength(1);
    expect(avisos[0]?.channel).toBe("panel");
    const corpo = avisos[0]?.body ?? "";
    expect(corpo).toContain("No one answered the transfer");
    expect(corpo).toContain("7777");
    expect(corpo).toContain("8888");
    expect(corpo).toContain("quer falar com o financeiro");
    expect(corpo).toContain("segunda via do boleto");
    expect(corpo).toContain("Call them back");
    expect(ari.log.filter((line) => line.startsWith("hangup"))).toHaveLength(1);
    expect(await eventsOf(app, callId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "transfer_completed", payload: expect.objectContaining({ status: "NOANSWER", answered: false }) }),
      ]),
    );
  });

  it("when answered, keeps the normal transfer reason and sends no notice", async () => {
    const { callId, avisos } = await cenario("transfer-answer", "ANSWER");

    expect(await callOf(app, callId)).toMatchObject({ end_reason: "transferred" });
    expect(avisos).toEqual([]);
    expect(await eventsOf(app, callId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "transfer_completed", payload: expect.objectContaining({ status: "ANSWER", answered: true }) }),
      ]),
    );
  });

  it("when the caller gives up, sends a notice without claiming the team failed to answer", async () => {
    const { callId, avisos } = await cenario("transfer-hangup", "CALLER_HANGUP");

    // Retain the caller's hang-up reason; it must not be overwritten by the team member's.
    expect(await callOf(app, callId)).toMatchObject({ end_reason: "transferred" });
    expect(avisos).toHaveLength(1);
    expect(avisos[0]?.body).toContain("hung up before the transfer");
  });
});
