// The panel warning (R8, slice 10) and Asterisk configuration share the duplicate-address rule. Rerun the
// full `trunks.test.ts` fixture, capturing each set sent to `renderTrunksConf`. For each one, the IP trunks
// marked "fora por sobreposição entre organizações" by the pure rule must match those omitted from the file
// for that reason.
import { hostsOverlap, ipTrunksOutByOverlap, parseTrunkHost, trunkEntersGroups } from "@deskvoice/core";
import { afterAll, expect, vi } from "vitest";
import type * as Trunks from "./trunks";
import type { TrunkConfig } from "./trunks";

const seen = vi.hoisted(() => [] as Array<{ input: unknown[]; skipped: Array<{ id: string; reason: string }>; emitted: string[] }>);

vi.mock("./trunks", async (load) => {
  const real = await load<typeof Trunks>();
  return {
    ...real,
    renderTrunksConf: (...args: Parameters<typeof real.renderTrunksConf>) => {
      const result = real.renderTrunksConf(...args);
      seen.push({ input: structuredClone(args[0]), skipped: result.skipped, emitted: result.emitted });
      return result;
    },
  };
});

await import("./trunks.test");

const addresses = (trunk: TrunkConfig) =>
  [trunk.host, ...(trunk.authMode === "ip" ? (trunk.matchExtra ?? []) : [])].map((value) => parseTrunkHost(value)).filter((host) => host?.kind === "address");

afterAll(async () => {
  const { SHARED_HOST_REASON, trunkProblem } = await vi.importActual<typeof Trunks>("./trunks");
  // The panel uses `trunkEntersGroups` to decide which trunks enter grouping. The config generator uses
  // `trunkProblem`. Compare results per trunk without IDs because the new panel trunk has none yet.
  const UUID = "00000000-0000-4000-8000-000000000001";
  const base: TrunkConfig = { id: UUID, organizationId: "org", host: "203.0.113.5", username: "conta100", password: "segredo", authMode: "register", matchExtra: [], outboundHost: null, publicIp: "198.51.100.1", inboundFilter: true } as TrunkConfig;
  const edges: TrunkConfig[] = [
    base,
    { ...base, password: null },
    { ...base, username: null },
    { ...base, username: "joão" },
    { ...base, username: "a".repeat(81) },
    { ...base, password: ">segredo" },
    { ...base, password: "segredo " },
    { ...base, password: " segredo" },
    { ...base, password: "seg\u0085redo" },
    { ...base, password: "a".repeat(129) },
    { ...base, password: "a".repeat(128) },
    { ...base, host: "203.0.113.0/29" },
    { ...base, host: "sip.operadora.example" },
    { ...base, outboundHost: "198.51.100.9" },
    { ...base, matchExtra: ["sip.operadora.example"] },
    { ...base, matchExtra: ["10.0.0.0/8"] },
    { ...base, authMode: "ip", username: null, password: null },
    { ...base, authMode: "ip", username: null, password: null, outboundHost: "198.51.100.0/30" },
    { ...base, authMode: "ip", username: null, password: null, outboundHost: "sip.operadora.example" },
    { ...base, authMode: "ip", username: null, password: null, host: "sip.operadora.example" },
    { ...base, authMode: "ip", username: null, password: null, host: "10.0.0.0/8" },
    { ...base, authMode: "ip", username: "joão", password: null },
    { ...base, authMode: "ip", username: null, password: ">x" },
  ];
  const corpus = seen.flatMap(({ input }) => input as TrunkConfig[]);
  let refused = 0;
  for (const trunk of [...edges, ...corpus]) {
    const fits = trunkProblem({ ...trunk, id: UUID }) === null;
    if (!fits) refused += 1;
    expect(trunkEntersGroups(trunk), JSON.stringify({ ...trunk, password: trunk.password === null ? null : "…" })).toBe(fits);
  }
  expect(refused).toBeGreaterThan(15);
  let withCrossOrganization = 0;
  for (const { input, skipped, emitted } of seen) {
    const trunks = input as TrunkConfig[];
    const valid = trunks.filter((trunk) => trunkProblem(trunk) === null);
    const out = ipTrunksOutByOverlap(valid);
    const shared = new Set(skipped.filter((entry) => entry.reason === SHARED_HOST_REASON).map((entry) => entry.id));
    const context = JSON.stringify(trunks.map(({ id, organizationId, host, authMode, matchExtra }) => ({ id, organizationId, host, authMode, matchExtra })));
    if (out.size > 0) withCrossOrganization += 1;
    // Every trunk the pure rule takes offline is omitted from the file over its duplicate address.
    for (const id of out) expect(shared.has(id), `${id} em ${context}`).toBe(true);
    // The generator omits no other trunk for that reason except a duplicate within the same organization,
    // where an emitted trunk overlaps its range.
    for (const id of shared) {
      if (out.has(id)) continue;
      const mine = valid.find((trunk) => trunk.id === id);
      expect(mine, `${id} em ${context}`).toBeDefined();
      const sameOrganization = valid.filter(
        (other) =>
          other.id !== id &&
          other.organizationId === mine?.organizationId &&
          emitted.includes(other.id) &&
          addresses(other).some((theirs) => addresses(mine as TrunkConfig).some((ours) => ours && theirs && hostsOverlap(ours, theirs))),
      );
      expect(sameOrganization.length, `${id} em ${context}`).toBeGreaterThan(0);
    }
  }
  // The fixture includes overlaps across organizations so the test exercises the rule.
  expect(seen.length).toBeGreaterThan(30);
  expect(withCrossOrganization).toBeGreaterThan(5);
});
