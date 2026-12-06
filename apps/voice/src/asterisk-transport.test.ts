import { describe, expect, it } from "vitest";
import { AsteriskCalls, type AsteriskCallsDeps } from "./asterisk-transport";
import type { AudioSocketConnection } from "./audiosocket";

// `attach` talks only to the connection. Other dependencies are unused here.
const calls = () => new AsteriskCalls({} as AsteriskCallsDeps);

/** Mock AudioSocket provides only the parts `attach` connects to transport. The test controls what has played. */
function connection(id: string, spoken: { ms: number }): AudioSocketConnection {
  return {
    id,
    onAudio: () => undefined,
    onDtmf: () => undefined,
    onClose: () => undefined,
    sendAudio: () => undefined,
    sendTone: async () => undefined,
    clearAudio: () => undefined,
    spokenMs: () => spoken.ms,
    drained: async () => undefined,
    close: () => undefined,
  };
}

describe("AsteriskCalls.attach", () => {
  it("transport reports played audio through connection spokenMs so the engine trims interrupted speech", () => {
    const asterisk = calls();
    asterisk.expect({ callId: "call-1", channelId: "chan-1", organizationId: "org-1", agentId: "agent-1", trunkId: "trunk-1" });
    const spoken = { ms: 0 };
    const attached = asterisk.attach(connection("call-1", spoken));
    expect(attached?.transport.playedMs?.()).toBe(0);
    spoken.ms = 1340;
    expect(attached?.transport.playedMs?.()).toBe(1340);
  });
});
