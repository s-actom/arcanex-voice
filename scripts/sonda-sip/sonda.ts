// The SIP probe sends OPTIONS over UDP and reports whether the PBX replied, its SIP status, and the
// source address in the Via `received` parameter. Use it to check R14 inbound filtering. The PBX
// should accept requests from a configured line address and refuse others.
//
// Use the SIP probe only with a PBX you control.
//
// Run from a machine that can reach your PBX: pnpm exec tsx scripts/sonda-sip/sonda.ts <host>
// [--porta 5060] [--de-porta 0] [--usuario sonda] [--prazo 3000]. Exit 0 for any response or 1 on
// timeout. Output is one JSON record: { answered, status, reason, received, rport, local }.
//
// The same port replies 200 to incoming OPTIONS so a PBX can mark the line online. It also responds
// to a BYE from the PBX for a call originated with `invite`.
import { randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { isIPv6 } from "node:net";
import { pathToFileURL } from "node:url";

export interface ProbeAnswer {
  /** Veio resposta ao OPTIONS dentro do prazo. */
  answered: boolean;
  /** The SIP response status (200, 401, 403, and so on). */
  status?: number;
  reason?: string;
  /** The source address the PBX saw, returned in the Via `received` parameter. */
  received?: string;
  /** A porta de origem que a central viu (`rport`). */
  rport?: number;
  /** The local address and port used to send the request. */
  local: { address: string; port: number };
  /** The request’s Call-ID, useful for finding it in the PBX log. */
  callId?: string;
}

/** A resposta final a um INVITE da sonda; atendido (2xx), `hangup` manda o BYE. */
export interface InviteAnswer extends ProbeAnswer {
  /**
   * Hang up an answered call (BYE) and return the response. Send nothing if the call was never
   * answered.
   */
  hangup(): Promise<ProbeAnswer>;
}

/** An incoming PBX request, either OPTIONS for qualification (answered with 200) or REGISTER. */
export interface SeenRequest {
  method: string;
  from: { address: string; port: number };
  /** The Contact `line` parameter, if present. The PBX uses it to recognize a registered line. */
  line?: string;
}

const CRLF = "\r\n";
const token = (): string => randomBytes(8).toString("hex");
const hostPart = (address: string): string => (isIPv6(address) ? `[${address}]` : address);

/**
 * The SIP start line and headers. Lowercase header names and expand compact forms such as `v` and
 * `i`.
 */
export function parseSipMessage(text: string): { startLine: string; headers: Map<string, string[]> } {
  const [head = ""] = text.split(`${CRLF}${CRLF}`);
  const [startLine = "", ...lines] = head.split(CRLF);
  const compact: Record<string, string> = { v: "via", i: "call-id", f: "from", t: "to", m: "contact", l: "content-length" };
  const headers = new Map<string, string[]>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const raw = line.slice(0, colon).trim().toLowerCase();
    const name = compact[raw] ?? raw;
    headers.set(name, [...(headers.get(name) ?? []), line.slice(colon + 1).trim()]);
  }
  return { startLine, headers };
}

/** O `received` e o `rport` do primeiro Via de uma resposta. */
export function viaSeen(via: string | undefined): { received?: string; rport?: number } {
  if (!via) return {};
  const received = /;\s*received=([^;,\s]+)/i.exec(via)?.[1];
  const rport = /;\s*rport=(\d+)/i.exec(via)?.[1];
  return { ...(received ? { received: received.replace(/^\[|\]$/g, "") } : {}), ...(rport ? { rport: Number(rport) } : {}) };
}

/** The local address the system would use to reach `target`, without sending traffic. */
async function localAddressFor(target: string, port: number): Promise<string> {
  const probe = createSocket(isIPv6(target) ? "udp6" : "udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.connect(port, target, () => resolve());
    });
    return probe.address().address;
  } finally {
    probe.close();
  }
}

/** The key for a pending transaction, formed from the Call-ID and the CSeq method. */
const transaction = (callId: string, method: string): string => `${callId} ${method}`;
const cseqMethod = (cseq: string | undefined): string => cseq?.trim().split(/\s+/).at(-1)?.toUpperCase() ?? "";

export class SipProbe {
  readonly seen: SeenRequest[] = [];
  private readonly waiting = new Map<string, (message: string) => void>();
  /** Stop retransmitting an INVITE once it receives a provisional response. */
  private readonly trying = new Set<string>();
  /**
   * Retain the ACK for each answered INVITE so the probe can send it again when the PBX retransmits
   * the final response.
   */
  private readonly acks = new Map<string, string>();

  private constructor(
    private readonly socket: Socket,
    readonly local: { address: string; port: number },
  ) {
    socket.on("message", (buffer, remote) => this.receive(buffer.toString("utf8"), remote));
  }

  /**
   * Bind the probe to the requested port (0 selects any free port) and the address the system would
   * use to reach `target`. This address goes in Via and Contact, and the PBX should see it as the
   * source.
   */
  static async open(target: string, options: { port?: number; targetPort?: number } = {}): Promise<SipProbe> {
    const address = await localAddressFor(target, options.targetPort ?? 5060);
    const socket = createSocket(isIPv6(address) ? "udp6" : "udp4");
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(options.port ?? 0, address, () => resolve());
    });
    return new SipProbe(socket, { address, port: socket.address().port });
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.socket.close(() => resolve()));
  }

  /**
   * Send OPTIONS to `target:port` as `user` and wait for the final response. If `line` is set, copy
   * the registered line’s `line` parameter as returned by the carrier.
   */
  async options(target: string, options: { port?: number; user?: string; line?: string; timeoutMs?: number } = {}): Promise<ProbeAnswer> {
    const port = options.port ?? 5060;
    const user = options.user ?? "sonda";
    const lineParam = options.line === undefined ? "" : `;line=${options.line}`;
    const callId = `${token()}@deskvoice-sonda`;
    const local = hostPart(this.local.address);
    // Request `rport` in Via so the PBX reports the observed `received` and `rport` values (RFC
    // 3581), even when the address matches the one we sent.
    const request = [
      `OPTIONS sip:${hostPart(target)}:${port}${lineParam} SIP/2.0`,
      `Via: SIP/2.0/UDP ${local}:${this.local.port};branch=z9hG4bK${token()};rport`,
      "Max-Forwards: 70",
      `From: <sip:${user}@${local}>;tag=${token()}`,
      `To: <sip:${hostPart(target)}:${port}${lineParam}>`,
      `Call-ID: ${callId}`,
      "CSeq: 1 OPTIONS",
      `Contact: <sip:${user}@${local}:${this.local.port}>`,
      "Accept: application/sdp",
      "User-Agent: Arcanex Voice SIP Probe",
      "Content-Length: 0",
      "",
      "",
    ].join(CRLF);
    const answer = await this.exchange(request, target, port, transaction(callId, "OPTIONS"), options.timeoutMs ?? 3000);
    return this.answerOf(answer, callId);
  }

  /**
   * Send an INVITE to `target:port` with `to` as the Request-URI user (a number, “s”, or text such
   * as “abc”) and `from` as the caller. If `line` is set, include the registered line’s `line`
   * parameter. Wait for the final response and acknowledge it with ACK. Keep an answered call open
   * until `hangup`. The SDP offers audio on an unused neighboring port because the probe sends and
   * receives no media.
   */
  async invite(target: string, options: { port?: number; to: string; from?: string; line?: string; timeoutMs?: number }): Promise<InviteAnswer> {
    const port = options.port ?? 5060;
    const from = options.from ?? "sonda";
    const lineParam = options.line === undefined ? "" : `;line=${options.line}`;
    const uri = `sip:${options.to}@${hostPart(target)}:${port}${lineParam}`;
    const callId = `${token()}@deskvoice-sonda`;
    const local = hostPart(this.local.address);
    const fromHeader = `<sip:${from}@${local}>;tag=${token()}`;
    const branch = `z9hG4bK${token()}`;
    const v6 = isIPv6(this.local.address);
    const sdp = [
      "v=0",
      `o=- 1 1 IN ${v6 ? "IP6" : "IP4"} ${this.local.address}`,
      "s=Arcanex Voice SIP Probe",
      `c=IN ${v6 ? "IP6" : "IP4"} ${this.local.address}`,
      "t=0 0",
      `m=audio ${this.local.port + 2} RTP/AVP 0 8`,
      "a=rtpmap:0 PCMU/8000",
      "a=rtpmap:8 PCMA/8000",
      "a=sendrecv",
      "",
    ].join(CRLF);
    const head = (method: string, requestUri: string, via: string, to: string, cseq: number, extra: string[] = []): string[] => [
      `${method} ${requestUri} SIP/2.0`,
      `Via: SIP/2.0/UDP ${local}:${this.local.port};branch=${via};rport`,
      "Max-Forwards: 70",
      `From: ${fromHeader}`,
      `To: ${to}`,
      `Call-ID: ${callId}`,
      `CSeq: ${cseq} ${method}`,
      ...extra,
      "User-Agent: Arcanex Voice SIP Probe",
    ];
    const request = [
      ...head("INVITE", uri, branch, `<${uri}>`, 1, [`Contact: <sip:${from}@${local}:${this.local.port}>`, "Content-Type: application/sdp"]),
      `Content-Length: ${Buffer.byteLength(sdp)}`,
      "",
      sdp,
    ].join(CRLF);
    const key = transaction(callId, "INVITE");
    const final = await this.exchange(request, target, port, key, options.timeoutMs ?? 15000);
    this.trying.delete(key);
    const answer = this.answerOf(final, callId);
    const nothing = async (): Promise<ProbeAnswer> => ({ answered: false, local: this.local, callId });
    if (final === null || answer.status === undefined) return { ...answer, hangup: nothing };
    const { headers } = parseSipMessage(final);
    const to = headers.get("to")?.[0] ?? `<${uri}>`;
    const accepted = answer.status >= 200 && answer.status < 300;
    // Acknowledge a 2xx in a new transaction addressed to the PBX Contact. Acknowledge other
    // responses in the INVITE transaction (RFC 3261, 17.1.1.3 and 13.2.2.4). Always send the packet
    // to the address the PBX responded from since Contact may point inside its container.
    const remote = /<([^>]+)>/.exec(headers.get("contact")?.[0] ?? "")?.[1] ?? uri;
    const ack = [...head("ACK", accepted ? remote : uri, accepted ? `z9hG4bK${token()}` : branch, to, 1), "Content-Length: 0", "", ""].join(CRLF);
    this.acks.set(callId, ack);
    this.socket.send(ack, port, target);
    if (!accepted) return { ...answer, hangup: nothing };
    let hungUp = false;
    return {
      ...answer,
      hangup: async () => {
        if (hungUp) return nothing();
        hungUp = true;
        const bye = [...head("BYE", remote, `z9hG4bK${token()}`, to, 2), "Content-Length: 0", "", ""].join(CRLF);
        return this.answerOf(await this.exchange(bye, target, port, transaction(callId, "BYE"), 3000), callId);
      },
    };
  }

  /**
   * Send the request and wait for the final response to transaction `key`. UDP can drop packets, so
   * retransmit every 500 ms until a response or timeout. Once a provisional response arrives for an
   * INVITE, stop retransmitting and let the PBX retransmit its response as necessary.
   */
  private exchange(request: string, target: string, port: number, key: string, timeoutMs: number): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(key);
        clearInterval(resend);
        resolve(null);
      }, timeoutMs);
      const send = (): void => {
        if (!this.trying.has(key)) this.socket.send(request, port, target);
      };
      const resend = setInterval(send, 500);
      this.waiting.set(key, (message) => {
        clearTimeout(timer);
        clearInterval(resend);
        this.waiting.delete(key);
        resolve(message);
      });
      send();
    });
  }

  private answerOf(answer: string | null, callId: string): ProbeAnswer {
    if (answer === null) return { answered: false, local: this.local, callId };
    const { startLine, headers } = parseSipMessage(answer);
    const [, status, reason] = /^SIP\/2\.0 (\d{3}) ?(.*)$/.exec(startLine) ?? [];
    return { answered: true, status: Number(status), reason: reason ?? "", ...viaSeen(headers.get("via")?.[0]), local: this.local, callId };
  }

  private receive(text: string, remote: { address: string; port: number }): void {
    const { startLine, headers } = parseSipMessage(text);
    const callId = headers.get("call-id")?.[0] ?? "";
    if (startLine.startsWith("SIP/2.0 ")) {
      const key = transaction(callId, cseqMethod(headers.get("cseq")?.[0]));
      // A provisional response (1xx) keeps the wait open and stops INVITE retransmission.
      if (/^SIP\/2\.0 1\d\d/.test(startLine)) {
        if (key.endsWith(" INVITE") && this.waiting.has(key)) this.trying.add(key);
        return;
      }
      const waiter = this.waiting.get(key);
      if (waiter) waiter(text);
      // Resend the ACK if the PBX retransmits a final INVITE response because the ACK did not
      // arrive.
      else if (key.endsWith(" INVITE")) {
        const ack = this.acks.get(callId);
        if (ack) this.socket.send(ack, remote.port, remote.address);
      }
      return;
    }
    const method = startLine.split(" ")[0] ?? "";
    const line = /;line=([^;>\s]+)/.exec(headers.get("contact")?.[0] ?? "")?.[1];
    this.seen.push({ method, from: { address: remote.address, port: remote.port }, ...(line === undefined ? {} : { line }) });
    // In addition to qualification, reply only to a BYE for a call originated by this probe.
    if (method !== "OPTIONS" && !(method === "BYE" && this.acks.has(callId))) return;
    // Respond with 200 and copy the headers identifying the transaction, as required by RFC 3261.
    const copy = (name: string, label: string): string[] => (headers.get(name) ?? []).map((value) => `${label}: ${value}`);
    const response = [
      "SIP/2.0 200 OK",
      ...copy("via", "Via"),
      ...copy("from", "From"),
      ...(headers.get("to") ?? []).map((value) => `To: ${value}${value.includes(";tag=") ? "" : `;tag=${token()}`}`),
      ...copy("call-id", "Call-ID"),
      ...copy("cseq", "CSeq"),
      "Allow: OPTIONS",
      "Content-Length: 0",
      "",
      "",
    ].join(CRLF);
    this.socket.send(response, remote.port, remote.address);
  }
}

/** Read command-line arguments. */
function parseArgs(argv: string[]): { host: string; port: number; fromPort: number; user: string; timeoutMs: number } {
  const [host, ...rest] = argv;
  if (!host || host.startsWith("--")) throw new Error("usage: sonda.ts <host> [--porta 5060] [--de-porta 0] [--usuario sonda] [--prazo 3000] (point it only at a telephony server of yours)");
  const flag = (name: string, fallback: string): string => {
    const at = rest.indexOf(name);
    return at >= 0 && rest[at + 1] !== undefined ? (rest[at + 1] ?? fallback) : fallback;
  };
  return { host, port: Number(flag("--porta", "5060")), fromPort: Number(flag("--de-porta", "0")), user: flag("--usuario", "sonda"), timeoutMs: Number(flag("--prazo", "3000")) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const probe = await SipProbe.open(args.host, { port: args.fromPort, targetPort: args.port });
  try {
    const answer = await probe.options(args.host, { port: args.port, user: args.user, timeoutMs: args.timeoutMs });
    process.stdout.write(`${JSON.stringify(answer)}\n`);
    process.exitCode = answer.answered ? 0 : 1;
  } finally {
    await probe.close();
  }
}
