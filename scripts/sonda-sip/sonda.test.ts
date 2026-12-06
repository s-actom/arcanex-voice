import { createSocket, type Socket } from "node:dgram";
import { afterEach, describe, expect, it } from "vitest";
import { parseSipMessage, SipProbe, viaSeen } from "./sonda";

/** A stub PBX on 127.0.0.1 responds to each request through `answer` or leaves it unanswered. */
async function fakeServer(answer: ((request: string, remote: { address: string; port: number }) => string) | null): Promise<{ socket: Socket; port: number; requests: string[] }> {
  const socket = createSocket("udp4");
  const requests: string[] = [];
  socket.on("message", (buffer, remote) => {
    requests.push(buffer.toString("utf8"));
    if (answer) socket.send(answer(buffer.toString("utf8"), remote), remote.port, remote.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  return { socket, port: socket.address().port, requests };
}

/** The PBX echoes the Via with the observed values in `received` and `rport`. */
const reply =
  (status: string) =>
  (request: string, remote: { address: string; port: number }): string => {
    const { headers } = parseSipMessage(request);
    const via = (headers.get("via")?.[0] ?? "").replace(";rport", `;received=${remote.address};rport=${remote.port}`);
    return [`SIP/2.0 ${status}`, `Via: ${via}`, `From: ${headers.get("from")?.[0]}`, `To: ${headers.get("to")?.[0]};tag=x`, `Call-ID: ${headers.get("call-id")?.[0]}`, "CSeq: 1 OPTIONS", "Content-Length: 0", "", ""].join("\r\n");
  };

const open: Array<{ close(): unknown }> = [];
afterEach(async () => {
  for (const item of open.splice(0)) await item.close();
});

describe("sonda SIP", () => {
  it("sends OPTIONS and reads the response code and the address seen by the switch", async () => {
    const server = await fakeServer(reply("403 Forbidden"));
    open.push({ close: () => new Promise<void>((resolve) => server.socket.close(() => resolve())) });
    const probe = await SipProbe.open("127.0.0.1", { targetPort: server.port });
    open.push(probe);
    const answer = await probe.options("127.0.0.1", { port: server.port, user: "trunk-x" });
    expect(answer).toEqual({ answered: true, status: 403, reason: "Forbidden", received: "127.0.0.1", rport: probe.local.port, local: probe.local, callId: expect.stringMatching(/@deskvoice-sonda$/) });
    const sent = parseSipMessage(server.requests[0] ?? "");
    expect(sent.startLine).toBe(`OPTIONS sip:127.0.0.1:${server.port} SIP/2.0`);
    expect(sent.headers.get("from")?.[0]).toMatch(/^<sip:trunk-x@127\.0\.0\.1>;tag=/);
    expect(sent.headers.get("via")?.[0]).toMatch(/;rport$/);
  });

  it("reports answered=false when a retry also times out", async () => {
    const server = await fakeServer(null);
    open.push({ close: () => new Promise<void>((resolve) => server.socket.close(() => resolve())) });
    const probe = await SipProbe.open("127.0.0.1", { targetPort: server.port });
    open.push(probe);
    expect(await probe.options("127.0.0.1", { port: server.port, timeoutMs: 1200 })).toEqual({ answered: false, local: probe.local, callId: expect.any(String) });
    expect(server.requests.length).toBeGreaterThan(1);
  });

  it("answers the switch's OPTIONS request with 200 in the same transaction", async () => {
    const probe = await SipProbe.open("127.0.0.1");
    open.push(probe);
    const asker = await fakeServer(null);
    open.push({ close: () => new Promise<void>((resolve) => asker.socket.close(() => resolve())) });
    const got = new Promise<string>((resolve) => asker.socket.once("message", (buffer) => resolve(buffer.toString("utf8"))));
    const request = [
      `OPTIONS sip:${probe.local.address}:${probe.local.port} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${asker.port};branch=z9hG4bKabc;rport`,
      "From: <sip:asterisk@127.0.0.1>;tag=a1",
      `To: <sip:${probe.local.address}:${probe.local.port}>`,
      "Call-ID: qualify-1",
      "CSeq: 7 OPTIONS",
      "Content-Length: 0",
      "",
      "",
    ].join("\r\n");
    asker.socket.send(request, probe.local.port, probe.local.address);
    const { startLine, headers } = parseSipMessage(await got);
    expect(startLine).toBe("SIP/2.0 200 OK");
    expect(headers.get("call-id")).toEqual(["qualify-1"]);
    expect(headers.get("cseq")).toEqual(["7 OPTIONS"]);
    expect(headers.get("to")?.[0]).toMatch(/;tag=/);
    expect(probe.seen).toEqual([{ method: "OPTIONS", from: { address: "127.0.0.1", port: asker.port } }]);
  });

  it("includes the line parameter in the URI and To as the carrier returns it in the REGISTER Contact", async () => {
    const server = await fakeServer(reply("200 OK"));
    open.push({ close: () => new Promise<void>((resolve) => server.socket.close(() => resolve())) });
    const probe = await SipProbe.open("127.0.0.1", { targetPort: server.port });
    open.push(probe);
    await probe.options("127.0.0.1", { port: server.port, line: "abcdefg" });
    const sent = parseSipMessage(server.requests[0] ?? "");
    expect(sent.startLine).toBe(`OPTIONS sip:127.0.0.1:${server.port};line=abcdefg SIP/2.0`);
    expect(sent.headers.get("to")).toEqual([`<sip:127.0.0.1:${server.port};line=abcdefg>`]);
  });

  it("records line from an incoming REGISTER Contact without responding", async () => {
    const probe = await SipProbe.open("127.0.0.1");
    open.push(probe);
    const asker = await fakeServer(null);
    open.push({ close: () => new Promise<void>((resolve) => asker.socket.close(() => resolve())) });
    const request = [
      `REGISTER sip:${probe.local.address}:${probe.local.port} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${asker.port};branch=z9hG4bKreg;rport`,
      "From: <sip:sonda@127.0.0.1>;tag=r1",
      "To: <sip:sonda@127.0.0.1>",
      "Call-ID: register-1",
      "CSeq: 1 REGISTER",
      `Contact: <sip:sonda@172.18.0.3:5060;line=qwertyu>`,
      "Content-Length: 0",
      "",
      "",
    ].join("\r\n");
    asker.socket.send(request, probe.local.port, probe.local.address);
    await expect.poll(() => probe.seen).toEqual([{ method: "REGISTER", from: { address: "127.0.0.1", port: asker.port }, line: "qwertyu" }]);
    expect(asker.requests).toEqual([]);
  });

  it("reads the rejected INVITE status and sends ACK with the original transaction branch", async () => {
    const server = await fakeServer((request, remote) => {
      const { startLine, headers } = parseSipMessage(request);
      if (!startLine.startsWith("INVITE")) return "";
      const via = (headers.get("via")?.[0] ?? "").replace(";rport", `;received=${remote.address};rport=${remote.port}`);
      return [`SIP/2.0 404 Not Found`, `Via: ${via}`, `From: ${headers.get("from")?.[0]}`, `To: ${headers.get("to")?.[0]};tag=srv`, `Call-ID: ${headers.get("call-id")?.[0]}`, "CSeq: 1 INVITE", "Content-Length: 0", "", ""].join("\r\n");
    });
    open.push({ close: () => new Promise<void>((resolve) => server.socket.close(() => resolve())) });
    const probe = await SipProbe.open("127.0.0.1", { targetPort: server.port });
    open.push(probe);
    const answer = await probe.invite("127.0.0.1", { port: server.port, to: "abc", from: "+5531999998888", line: "qwertyu" });
    expect(answer).toMatchObject({ answered: true, status: 404, reason: "Not Found" });
    await expect.poll(() => server.requests.length).toBeGreaterThanOrEqual(2);
    const invite = parseSipMessage(server.requests[0] ?? "");
    expect(invite.startLine).toBe(`INVITE sip:abc@127.0.0.1:${server.port};line=qwertyu SIP/2.0`);
    expect(invite.headers.get("from")?.[0]).toMatch(/^<sip:\+5531999998888@127\.0\.0\.1>;tag=/);
    expect(invite.headers.get("content-type")).toEqual(["application/sdp"]);
    expect(server.requests[0]).toMatch(/m=audio \d+ RTP\/AVP 0 8/);
    const ack = parseSipMessage(server.requests.find((request) => request.startsWith("ACK")) ?? "");
    expect(ack.startLine).toBe(`ACK sip:abc@127.0.0.1:${server.port};line=qwertyu SIP/2.0`);
    expect(ack.headers.get("via")?.[0]?.match(/branch=([^;]+)/)?.[1]).toBe(invite.headers.get("via")?.[0]?.match(/branch=([^;]+)/)?.[1]);
    expect(ack.headers.get("to")?.[0]).toMatch(/;tag=srv$/);
    expect(ack.headers.get("cseq")).toEqual(["1 ACK"]);
    // A rejected call never needs a hangup.
    expect(await answer.hangup()).toMatchObject({ answered: false });
  });

  it("waits after 100, acknowledges the switch Contact, sends BYE, and handles incoming BYE", async () => {
    const server = await fakeServer(null);
    open.push({ close: () => new Promise<void>((resolve) => server.socket.close(() => resolve())) });
    const respond = (request: string, remote: { address: string; port: number }, status: string, cseq: string): void => {
      const { headers } = parseSipMessage(request);
      const via = (headers.get("via")?.[0] ?? "").replace(";rport", `;received=${remote.address};rport=${remote.port}`);
      const text = [`SIP/2.0 ${status}`, `Via: ${via}`, `From: ${headers.get("from")?.[0]}`, `To: <sip:abc@127.0.0.1>;tag=srv`, `Call-ID: ${headers.get("call-id")?.[0]}`, `CSeq: ${cseq}`, `Contact: <sip:asterisk@172.18.0.3:5060>`, "Content-Length: 0", "", ""].join("\r\n");
      server.socket.send(text, remote.port, remote.address);
    };
    let invites = 0;
    server.socket.on("message", (buffer, remote) => {
      const request = buffer.toString("utf8");
      if (request.startsWith("INVITE")) {
        invites += 1;
        respond(request, remote, "100 Trying", "1 INVITE");
        // Delay 200 as a PBX waiting for Stasis would. The client must not repeat the INVITE.
        if (invites === 1) setTimeout(() => respond(request, remote, "200 OK", "1 INVITE"), 1200);
      }
      if (request.startsWith("BYE")) respond(request, remote, "200 OK", "2 BYE");
    });
    const probe = await SipProbe.open("127.0.0.1", { targetPort: server.port });
    open.push(probe);
    const answer = await probe.invite("127.0.0.1", { port: server.port, to: "abc" });
    expect(answer).toMatchObject({ answered: true, status: 200 });
    expect(invites).toBe(1);
    await expect.poll(() => server.requests.some((request) => request.startsWith("ACK"))).toBe(true);
    const ack = parseSipMessage(server.requests.find((request) => request.startsWith("ACK")) ?? "");
    expect(ack.startLine).toBe("ACK sip:asterisk@172.18.0.3:5060 SIP/2.0");
    expect(ack.headers.get("to")?.[0]).toMatch(/;tag=srv$/);

    // The PBX hangs up first and the probe responds 200 to its BYE.
    const got = new Promise<string>((resolve) => server.socket.once("message", (buffer) => resolve(buffer.toString("utf8"))));
    const callId = answer.callId ?? "";
    const bye = [`BYE sip:sonda@${probe.local.address}:${probe.local.port} SIP/2.0`, `Via: SIP/2.0/UDP 127.0.0.1:${server.port};branch=z9hG4bKbye;rport`, "From: <sip:abc@127.0.0.1>;tag=srv", "To: <sip:sonda@127.0.0.1>;tag=x", `Call-ID: ${callId}`, "CSeq: 9 BYE", "Content-Length: 0", "", ""].join("\r\n");
    server.socket.send(bye, probe.local.port, probe.local.address);
    const reply200 = parseSipMessage(await got);
    expect(reply200.startLine).toBe("SIP/2.0 200 OK");
    expect(reply200.headers.get("cseq")).toEqual(["9 BYE"]);

    const hungUp = await answer.hangup();
    expect(hungUp).toMatchObject({ answered: true, status: 200 });
    const sentBye = parseSipMessage(server.requests.find((request) => request.startsWith("BYE")) ?? "");
    expect(sentBye.startLine).toBe("BYE sip:asterisk@172.18.0.3:5060 SIP/2.0");
    expect(sentBye.headers.get("cseq")).toEqual(["2 BYE"]);
  });

  it("ignores BYE for another call", async () => {
    const probe = await SipProbe.open("127.0.0.1");
    open.push(probe);
    const asker = await fakeServer(null);
    open.push({ close: () => new Promise<void>((resolve) => asker.socket.close(() => resolve())) });
    const bye = [`BYE sip:sonda@${probe.local.address}:${probe.local.port} SIP/2.0`, `Via: SIP/2.0/UDP 127.0.0.1:${asker.port};branch=z9hG4bKx;rport`, "From: <sip:a@127.0.0.1>;tag=a", "To: <sip:b@127.0.0.1>;tag=b", "Call-ID: de-outra-pessoa", "CSeq: 1 BYE", "Content-Length: 0", "", ""].join("\r\n");
    asker.socket.send(bye, probe.local.port, probe.local.address);
    await expect.poll(() => probe.seen.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(asker.requests).toEqual([]);
  });

  it("reads received and rport from Via with bracketed IPv6 support", () => {
    expect(viaSeen("SIP/2.0/UDP 10.1.0.5:5099;branch=z9hG4bKx;received=10.1.0.5;rport=5099")).toEqual({ received: "10.1.0.5", rport: 5099 });
    expect(viaSeen("SIP/2.0/UDP [2001:db8::1]:5099;rport=5099;received=[2001:db8::1]")).toEqual({ received: "2001:db8::1", rport: 5099 });
    expect(viaSeen("SIP/2.0/UDP 10.1.0.5:5099;branch=z9hG4bKx")).toEqual({});
  });
});
