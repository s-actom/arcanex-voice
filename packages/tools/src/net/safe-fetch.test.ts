import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeFetch, fakeLookup } from "../../test/helpers";
import { fetch as undiciFetch } from "undici";
import { isPublicAddress, SafeFetchRedirectError, SafeFetchTimeoutError, safeFetch, UnsafeDestinationError } from "./safe-fetch";

const neverFetch: typeof fetch = async () => {
  throw new Error("fetch must not be called for a blocked destination");
};

describe("safeFetch", () => {
  it.each([
    ["loopback IPv4", "http://127.0.0.1/hook"],
    ["loopback escrito de outro jeito", "http://2130706433/hook"],
    ["rede privada 10.x", "http://10.1.2.3/hook"],
    ["rede privada 172.16.x", "http://172.16.0.9/hook"],
    ["rede privada 192.168.x", "https://192.168.0.10/hook"],
    ["metadados de nuvem", "http://169.254.169.254/latest/meta-data/"],
    ["endereço zero", "http://0.0.0.0/hook"],
    ["CGNAT", "http://100.64.0.1/hook"],
    ["loopback IPv6", "http://[::1]/hook"],
    ["IPv6 privado fd00::/8", "http://[fd00::1]/hook"],
    ["metadados de nuvem em IPv6", "http://[fd00:ec2::254]/hook"],
    ["link-local IPv6", "http://[fe80::1]/hook"],
    ["IPv4 embutido em IPv6", "http://[::ffff:127.0.0.1]/hook"],
    ["IPv4 privado embutido em IPv6", "http://[::ffff:10.0.0.1]/hook"],
    ["NAT64 de uso local", "http://[64:ff9b:1::a00:1]/hook"],
    ["6to4 com IPv4 embutido", "http://[2002:7f00:1::]/hook"],
    ["Teredo com IPv4 embutido", "http://[2001:0:7f00:1::]/hook"],
    ["IPv4 traduzido (SIIT)", "http://[::ffff:0:10.0.0.1]/hook"],
    ["site-local antigo", "http://[fec0::1]/hook"],
    ["prefixo de descarte", "http://[100::1]/hook"],
  ])("rejects %s without opening a connection", async (_label, url) => {
    await expect(safeFetch(url, {}, { fetch: neverFetch, lookup: fakeLookup() })).rejects.toThrow(UnsafeDestinationError);
  });

  it.each(["file:///etc/passwd", "ftp://example.com/x", "gopher://example.com/", "not a url"])("rejects %s because only HTTP and HTTPS are supported", async (url) => {
    await expect(safeFetch(url, {}, { fetch: neverFetch, lookup: fakeLookup() })).rejects.toThrow(UnsafeDestinationError);
  });

  it("rejects a host that resolves to a private IP even when it also resolves publicly", async () => {
    const lookup = fakeLookup({ "intranet.example.com": ["10.0.0.5"], "mixed.example.com": ["93.184.216.34", "127.0.0.1"], "v6.example.com": ["fd12::1"], "ghost.example.com": [] });
    for (const host of ["intranet.example.com", "mixed.example.com", "v6.example.com", "ghost.example.com"]) {
      await expect(safeFetch(`https://${host}/hook`, {}, { fetch: neverFetch, lookup }), host).rejects.toThrow(UnsafeDestinationError);
    }
  });

  it("rejects a redirect to a private destination without contacting it", async () => {
    const { fetch, requests } = fakeFetch(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }));
    await expect(safeFetch("https://public.example.com/hook", { method: "POST", body: "{}" }, { fetch, lookup: fakeLookup() })).rejects.toThrow(UnsafeDestinationError);
    expect(requests.map((request) => request.url)).toEqual(["https://public.example.com/hook"]);
  });

  it("rejects a redirect to a host that resolves to a private IP", async () => {
    const { fetch, requests } = fakeFetch(() => new Response(null, { status: 307, headers: { location: "https://intranet.example.com/x" } }));
    const lookup = fakeLookup({ "intranet.example.com": ["192.168.1.1"] });
    await expect(safeFetch("https://public.example.com/hook", {}, { fetch, lookup })).rejects.toThrow(/intranet\.example\.com/);
    expect(requests).toHaveLength(1);
  });

  it("calls a public destination and returns status and body", async () => {
    const { fetch, requests } = fakeFetch(() => new Response('{"received":true}', { status: 201 }));
    const response = await safeFetch(
      "https://hooks.example.com/in",
      { method: "POST", headers: { Authorization: "Bearer s3cret", "Content-Type": "application/json" }, body: '{"a":1}' },
      { fetch, lookup: fakeLookup() },
    );
    expect(response).toEqual({ status: 201, ok: true, body: '{"received":true}', truncated: false });
    expect(requests).toEqual([{ url: "https://hooks.example.com/in", method: "POST", headers: { authorization: "Bearer s3cret", "content-type": "application/json" }, body: { a: 1 } }]);
  });

  it("accepts a literal public IP without querying DNS", async () => {
    const { fetch } = fakeFetch();
    const lookup = async (): Promise<string[]> => {
      throw new Error("lookup must not be called for an IP literal");
    };
    expect((await safeFetch("http://93.184.216.34/x", {}, { fetch, lookup })).ok).toBe(true);
    expect((await safeFetch("http://[2606:2800:220:1:248:1893:25c8:1946]/x", {}, { fetch, lookup })).ok).toBe(true);
  });

  it("follows a public redirect and drops credentials across origins", async () => {
    const { fetch, requests } = fakeFetch((request) =>
      request.url === "https://a.example.com/start" ? new Response(null, { status: 302, headers: { location: "https://b.example.com/end" } }) : new Response("done"),
    );
    const response = await safeFetch("https://a.example.com/start", { method: "POST", headers: { Authorization: "Bearer s3cret" }, body: "{}" }, { fetch, lookup: fakeLookup() });
    expect(response.body).toBe("done");
    expect(requests[1]).toEqual({ url: "https://b.example.com/end", method: "GET", headers: {}, body: undefined });
  });

  it("stops after three redirects", async () => {
    let hop = 0;
    const { fetch, requests } = fakeFetch(() => new Response(null, { status: 308, headers: { location: `https://public.example.com/${++hop}` } }));
    await expect(safeFetch("https://public.example.com/0", {}, { fetch, lookup: fakeLookup() })).rejects.toThrow(/Too many redirects/);
    expect(requests).toHaveLength(4);
  });

  it("truncates the response at 16 KB", async () => {
    const { fetch } = fakeFetch(() => new Response("x".repeat(40_000)));
    const response = await safeFetch("https://public.example.com/big", {}, { fetch, lookup: fakeLookup() });
    expect(response.body).toHaveLength(16 * 1024);
    expect(response.truncated).toBe(true);
  });

  it("passes a timeout signal to fetch and handles redirects explicitly", async () => {
    let seen: RequestInit | undefined;
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      seen = init;
      return new Response("ok");
    };
    await safeFetch("https://public.example.com/x", {}, { fetch, lookup: fakeLookup() });
    expect(seen?.redirect).toBe("manual");
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });

  it("aborts when the destination exceeds the time limit", async () => {
    const fetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    await expect(safeFetch("https://slow.example.com/x", {}, { fetch, lookup: fakeLookup(), timeoutMs: 1 })).rejects.toThrow(SafeFetchTimeoutError);
  });

  it("treats a deadline exceeded while reading the body as a timeout", async () => {
    const fetch: typeof globalThis.fetch = async (_input, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("começo"));
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          },
        }),
      );
    await expect(safeFetch("https://slow-body.example.com/x", {}, { fetch, lookup: fakeLookup(), timeoutMs: 5 })).rejects.toThrow(SafeFetchTimeoutError);
  });

  it("does not report network failures or refused destinations as timeouts", async () => {
    const down: typeof globalThis.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const error = await safeFetch("https://down.example.com/x", {}, { fetch: down, lookup: fakeLookup() }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).not.toBeInstanceOf(SafeFetchTimeoutError);
    await expect(safeFetch("http://10.0.0.1/x", {}, { fetch: neverFetch, lookup: fakeLookup(), timeoutMs: 1 })).rejects.toThrow(UnsafeDestinationError);
  });

  it("preserves destination refusal even when the guard returns after the deadline", async () => {
    // undici wraps a connection-time `guardedLookup` refusal in "fetch failed". Simulate the refusal
    // arriving after the deadline with the signal already aborted.
    const lateRefusal: typeof globalThis.fetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new TypeError("fetch failed", { cause: new UnsafeDestinationError("late.example.com resolves to non-public address 10.0.0.1") });
    };
    const error = await safeFetch("https://late.example.com/x", {}, { fetch: lateRefusal, lookup: fakeLookup(), timeoutMs: 5 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UnsafeDestinationError);
    expect(error).not.toBeInstanceOf(SafeFetchTimeoutError);
  });
});

describe("safeFetch MCP client options", () => {
  it("preserves default redirects and omits response headers when new options are absent", async () => {
    const { fetch, requests } = fakeFetch((request) =>
      request.url === "https://a.example.com/start" ? new Response(null, { status: 307, headers: { location: "/end" } }) : new Response("fim", { headers: { "x-extra": "1" } }),
    );
    const response = await safeFetch("https://a.example.com/start", { method: "POST", headers: { Authorization: "Bearer s3cret" }, body: "{}" }, { fetch, lookup: fakeLookup() });
    expect(response).toEqual({ status: 200, ok: true, body: "fim", truncated: false });
    expect(requests.map((request) => request.url)).toEqual(["https://a.example.com/start", "https://a.example.com/end"]);
  });

  it.each([301, 302, 303, 307, 308])("redirect: error rejects %i for both same-origin and cross-origin redirects without another request", async (status) => {
    for (const location of ["/outro", "https://b.example.com/x"]) {
      const { fetch, requests } = fakeFetch(() => new Response(null, { status, headers: { location } }));
      const error = await safeFetch("https://a.example.com/mcp", { method: "POST", body: "{}" }, { fetch, lookup: fakeLookup(), redirect: "error" }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SafeFetchRedirectError);
      expect(error).toMatchObject({ status, location });
      expect(requests).toHaveLength(1);
    }
  });

  it("redirect: error still allows 3xx without Location", async () => {
    const { fetch } = fakeFetch(() => new Response(null, { status: 304 }));
    expect((await safeFetch("https://a.example.com/x", {}, { fetch, lookup: fakeLookup(), redirect: "error" })).status).toBe(304);
  });

  it("stopWhen ends reading before the stream closes, after applying the size cap", async () => {
    let cancelled = false;
    const open = (chunks: string[]): typeof globalThis.fetch => async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    const seen: string[] = [];
    const response = await safeFetch("https://a.example.com/x", {}, { fetch: open(["pri", "meiro|", "resto"]), lookup: fakeLookup(), stopWhen: (body) => (seen.push(body), body.includes("|")) });
    expect(response).toEqual({ status: 200, ok: true, body: "primeiro|", truncated: false });
    expect(seen).toEqual(["pri", "primeiro|"]);
    expect(cancelled).toBe(true);
    // Mark the body truncated when a chunk exceeds the limit, even if the stop condition matches it.
    const big = await safeFetch("https://a.example.com/x", {}, { fetch: open(["x".repeat(20_000) + "|"]), lookup: fakeLookup(), stopWhen: (body) => body.includes("|") });
    expect(big.truncated).toBe(true);
  });

  it("responseHeaders returns only the requested headers", async () => {
    const { fetch } = fakeFetch(() => new Response("{}", { headers: { "content-type": "application/json", "Mcp-Session-Id": "abc", "set-cookie": "x=1" } }));
    const response = await safeFetch("https://a.example.com/x", {}, { fetch, lookup: fakeLookup(), responseHeaders: ["content-type", "Mcp-Session-Id", "x-ausente"] });
    expect(response.headers).toEqual({ "content-type": "application/json", "mcp-session-id": "abc" });
  });
});

describe("isPublicAddress", () => {
  it("distinguishes public and internal addresses", () => {
    expect(["8.8.8.8", "93.184.216.34", "172.32.0.1", "2001:4860:4860::8888"].map(isPublicAddress)).toEqual([true, true, true, true]);
    // Reject address ranges that embed or mimic internal addresses. Check that the first neighboring address
    // stays public to cover the boundary.
    expect(["::ffff:0:10.0.0.1", "::ffff:0:8.8.8.8", "fec0::1", "feff:ffff::1", "100::1", "100:0:0:0:ffff::1"].map(isPublicAddress)).toEqual([false, false, false, false, false, false]);
    expect(["::fffe:0:10.0.0.1", "100:0:0:1::1", "64:ff9b:2::1", "2003::1", "2001:1::1"].map(isPublicAddress)).toEqual([true, true, true, true, true]);
    expect(["172.31.255.255", "224.0.0.1", "255.255.255.255", "::", "ff02::1", "not-an-ip", "64:ff9b:1::a00:1", "2002:7f00:1::", "2001:0:7f00:1::"].map(isPublicAddress)).toEqual([false, false, false, false, false, false, false, false, false]);
  });
});

// Use production undici and a local test server with no injected `fetch`.
describe("safeFetch using undici with the connection pinned to the checked address", () => {
  let server: Server;
  let port: number;
  let hits = 0;

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === "/drip") {
        // Send headers then one byte every 20 ms without ending the body.
        response.writeHead(200, { "content-type": "text/event-stream" });
        const timer = setInterval(() => response.write(":"), 20);
        response.on("close", () => clearInterval(timer));
        return;
      }
      hits += 1;
      response.end("segredo interno");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("an ordinary client can reach the local test server, so server downtime cannot make this test pass", async () => {
    const before = hits;
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("segredo interno");
    expect(hits).toBe(before + 1);
  });

  it("the real undici deadline interrupts a slowly streaming response body", async () => {
    // Inject unguarded undici `fetch` to reach the local fixture. This test measures deadline-driven
    // cancellation after the headers arrive while reading the body.
    const viaLocal: typeof globalThis.fetch = (input, init) =>
      undiciFetch(String(input).replace("drip.example.com", `127.0.0.1:${port}`), init as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
    await expect(safeFetch("http://drip.example.com/drip", {}, { fetch: viaLocal, lookup: fakeLookup(), timeoutMs: 150 })).rejects.toThrow(SafeFetchTimeoutError);
  });

  it("rejects a host resolving to 127.0.0.1 before connecting to the server", async () => {
    const before = hits;
    await expect(safeFetch(`http://internal.test:${port}/`, {}, { lookup: async () => ["127.0.0.1"] })).rejects.toThrow(UnsafeDestinationError);
    expect(hits).toBe(before);
  });

  it("blocks the local connection when DNS returns public at validation and private at connection time", async () => {
    const before = hits;
    const answers: string[][] = [];
    const lookup = async (): Promise<string[]> => {
      const answer = answers.length === 0 ? ["93.184.216.34"] : ["127.0.0.1"];
      answers.push(answer);
      return answer;
    };
    await expect(safeFetch(`http://rebind.test:${port}/`, {}, { lookup })).rejects.toThrow(UnsafeDestinationError);
    // The socket makes the second lookup, so rejection comes from the connection guard.
    expect(answers).toEqual([["93.184.216.34"], ["127.0.0.1"]]);
    expect(hits).toBe(before);
  });
});
