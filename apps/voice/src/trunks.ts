// Shared carrier addresses across organizations, including the accepted availability trade-off.
//
// Asterisk can identify incoming calls on an `ip` trunk only by source address, and the carrier
// address does not prove which organization owns the line. When addresses overlap across
// organizations, none receives an address-based `identify`. Omit `ip` lines and show a dashboard
// error. Keep `register` lines using their registration `line` parameter. This prevents a call from
// being sent to the wrong organization. It can make an `ip` line unavailable when another
// organization configures the same address. Since decision 0021 the dashboard can create
// organizations and a client owner can cause that overlap. The R8 decision still accepts this
// trade-off (request 3, choice A), with pre-save notice and installation audit of refusal and
// confirmation (`requireOverlapConfirmed`). There is no age-based precedence or adjacent state
// file.
import { randomUUID } from "node:crypto";
import { promises as dns } from "node:dns";
import { chmod, chown, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { addressPlaces, decryptSecret, inboundFilterOn, storableJsonText, withSystem, type Clock, type Db } from "@deskvoice/core";
import { trunkEndpointName, type AriClient } from "./ari";
import { messageOf, type Logger } from "./log";
import { realSchedule, type Schedule } from "./transport";
import { isBlockTooWide, parseTrunkHost, type TrunkHost } from "./trunk-host";

export const DEFAULT_TRUNKS_FILE = "/asterisk-generated/pjsip_trunks.conf";

export interface TrunkConfig {
  id: string;
  host: string;
  username: string | null;
  /** Já decifrada. */
  password: string | null;
  authMode: "register" | "ip";
  /** Installation public IP used for `from_domain`. */
  publicIp: string | null;
  /** The organization that owns the line. Overlap is tolerated only within the same organization. */
  organizationId: string;
  /**
   * Additional inbound addresses alongside `host`, for carriers that deliver from several ranges.
   * Empty on existing single-address lines. On an IP line they join `identify`. A register line
   * still uses its registration `line` and these extras only allow incoming traffic from other
   * servers.
   */
  matchExtra?: string[];
  /**
   * Outbound destination when it differs from `host` in `ip` mode. Hostname or IP for outbound
   * only, so it remains outside `identify`.
   */
  outboundHost?: string | null;
  /**
   * Raw `trunks.inbound_filter` column (R14 contract 11). Only register mode can disable filtering.
   * With `false`, leave out `deny` and `permit` even for a populated set until an operator verifies
   * it and enables filtering. Missing defaults to `true`. Use `inboundFilterOn` to get the
   * effective value because IP lines always filter.
   */
  inboundFilter?: boolean;
}

export type TrunkHealth = { id: string; status: "ok" | "warn" | "fail"; detail: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USERNAME = /^[A-Za-z0-9._+@-]{1,80}$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
// Caracteres de controle e separadores de linha: nenhum deles cabe numa linha do arquivo.
const LINE_BREAKERS = new Set([0x7f, 0x85, 0x2028, 0x2029]);
const hasControl = (text: string): boolean => [...text].some((char) => (char.codePointAt(0) ?? 0) < 0x20 || LINE_BREAKERS.has(char.codePointAt(0) ?? 0));

/**
 * Validate database values before writing PJSIP so newline or syntax characters cannot alter the
 * file structure. Host and user are restricted to valid SIP characters. Passwords allow only
 * characters representable in the format. Return the refusal reason or `null`.
 */
export function trunkProblem(trunk: TrunkConfig): string | null {
  if (!UUID.test(trunk.id)) return "the line id is not a uuid";
  const host = parseTrunkHost(trunk.host);
  if (!host) return "the host is not a server name, an IP address or an address block";
  if (trunk.username !== null && !USERNAME.test(trunk.username)) return "the user has characters that a SIP user cannot have";
  if (trunk.password !== null) {
    if (trunk.password.length > 128 || hasControl(trunk.password)) return "the password has a line break or a control character, or is longer than 128 characters";
    // Asterisk can interpret `password=>x` as `password=x` and trims outer whitespace, so passwords
    // with those forms would arrive altered.
    if (trunk.password.startsWith(">") || trunk.password !== trunk.password.trim()) return "the password starts with '>' or has spaces at the edges, which the Asterisk file cannot represent";
  }
  if (trunk.authMode === "register" && (!trunk.username || !trunk.password)) return "a line that registers needs user and password";
  if (trunk.authMode === "register" && host.uri === null) return "a line that registers needs the address of one server, not an address block";
  if (trunk.authMode === "ip" && host.kind === "name") return NAME_IN_IP_MODE_REASON;
  if (trunk.authMode === "ip" && isBlockTooWide(host)) return BLOCK_TOO_WIDE_REASON;
  const extras = trunk.matchExtra ?? [];
  if (trunk.authMode !== "ip" && trunk.outboundHost != null) return OUTBOUND_ONLY_IN_IP_MODE_REASON;
  for (const [index, extra] of extras.entries()) {
    const parsed = parseTrunkHost(extra);
    if (!parsed) return extraAddressReason(index + 1);
    if (parsed.kind === "name") return extraNameReason(index + 1);
    if (isBlockTooWide(parsed)) return extraTooWideReason(index + 1);
  }
  if (trunk.outboundHost != null) {
    const outbound = parseTrunkHost(trunk.outboundHost);
    if (!outbound) return "the outbound address is not a server name, an IP address or an address block";
    if (outbound.uri === null) return OUTBOUND_BLOCK_REASON;
  }
  return null;
}

// Asterisk `;` begins a comment. Use `\;` for a literal semicolon.
const value = (text: string): string => text.replaceAll(";", "\\;");

/**
 * PJSIP sections for one trunk, ported from DeskcommCRM's `pjsip.conf.example` (MIT, same author,
 * see CREDITS.md). Set `from_domain` to the public IP so the From header does not expose a private
 * container address some providers reject. `ulaw` and `alaw` match AudioSocket without transcoding.
 */
function renderTrunk(trunk: TrunkConfig, inbound: Inbound, identify: boolean, permit: readonly string[]): string {
  const name = trunkEndpointName(trunk.id);
  const withAuth = trunk.username !== null && trunk.password !== null;
  const publicIp = trunk.publicIp !== null && IPV4.test(trunk.publicIp) ? trunk.publicIp : null;
  const lines = [
    `[${name}]`,
    "type=endpoint",
    "transport=transport-udp",
    "context=from-trunk",
    // Identify incoming calls by registration `line` or address-based `identify`. Asterisk's
    // default `username,ip` would also match the public From username, which is not a credential.
    // The registration `line` identifier continues to work independently of this setting.
    "identify_by=ip",
    "disallow=all",
    "allow=ulaw",
    "allow=alaw",
    `aors=${name}`,
    ...(withAuth ? [`outbound_auth=${name}-auth`, `from_user=${value(trunk.username ?? "")}`] : []),
    ...(publicIp ? [`from_domain=${publicIp}`] : []),
    "direct_media=no",
    "rtp_symmetric=yes",
    "force_rport=yes",
    "rewrite_contact=yes",
    // Inbound line filtering (R14) denies all except addresses belonging to THIS line. Use a
    // per-endpoint filter. A global `type=acl` could allow one organization's carrier to reach
    // another's line. An empty set emits no filter (contract 8).
    ...(permit.length > 0 ? ["deny=0.0.0.0/0.0.0.0", "deny=::/0", ...permit.map((address) => `permit=${address}`)] : []),
    "",
    `[${name}]`,
    "type=aor",
    // A range cannot be a dial destination, so it is inbound only. Use `outbound_host` to dial from
    // a range-based line, as with Twilio delivering on /30 ranges and accepting calls on an account
    // hostname.
    ...(inbound.destination === null ? [] : [`contact=sip:${inbound.destination.uri}`]),
    "qualify_frequency=30",
  ];
  // `identify` matches the incoming source address. Emit only numeric addresses because DNS answers
  // can change. Assign them to the owning line so overlap cannot send a call to another
  // organization. A line with multiple ranges writes one `match=` entry for each range in the same
  // `identify`.
  if (identify && inbound.matches.length > 0) {
    lines.push("", `[${name}-identify]`, "type=identify", `endpoint=${name}`);
    for (const match of inbound.matches) lines.push(`match=${match}`);
  }
  if (withAuth) {
    lines.push("", `[${name}-auth]`, "type=auth", "auth_type=userpass", `username=${value(trunk.username ?? "")}`, `password=${value(trunk.password ?? "")}`);
  }
  if (trunk.authMode === "register") {
    lines.push(
      "",
      `[${name}-registration]`,
      "type=registration",
      "transport=transport-udp",
      `outbound_auth=${name}-auth`,
      `server_uri=sip:${inbound.host.uri}`,
      `client_uri=sip:${value(trunk.username ?? "")}@${inbound.host.uri}`,
      // Asterisk adds a unique `line` parameter to the registration Contact. Incoming calls use it
      // to identify the endpoint and distinguish accounts on the same carrier.
      "line=yes",
      `endpoint=${name}`,
      "retry_interval=60",
    );
  }
  return lines.join("\n");
}

// Omit the other line and its address in the error because it may belong to another organization.
export const SHARED_HOST_REASON =
  "this provider address is already used by another line of this installation, and a line recognized only by its address cannot share it; change this line to registration (user and password) to fix it";
export const NAME_IN_IP_MODE_REASON =
  "a line recognized by IP needs the numeric address of the provider (an IP or an address block), not a name; with a name, change this line to registration (user and password)";
export const BLOCK_TOO_WIDE_REASON =
  "a line recognized by IP accepts an address block of at most /16 (IPv4) or /32 (IPv6); enter the smaller blocks the provider publishes, or its IP";
export const OUTBOUND_BLOCK_REASON = "the outbound address must be one server (a name or an IP), not an address block";
export const OUTBOUND_ONLY_IN_IP_MODE_REASON =
  "an outbound address belongs to a line recognized by IP; with registration the calls go out to the server the line registers with";
/** Report which list item failed without echoing the full list. */
export const extraAddressReason = (position: number): string => `the extra inbound address ${position} is not an IP address or an address block`;
export const extraNameReason = (position: number): string =>
  `the extra inbound address ${position} is a name; inbound addresses must be numeric (an IP or an address block), and a provider name goes in the outbound address`;
export const extraTooWideReason = (position: number): string => `the extra inbound address ${position} is a block wider than /16 (IPv4) or /32 (IPv6); enter the smaller blocks the provider publishes`;

interface Inbound {
  /** The original `host` value controls registration and default outbound destination. */
  host: TrunkHost;
  /** Canonical, deduplicated ranges. Each creates a `match=` line in `identify`. */
  matches: string[];
  /** Outbound call destination, or `null` for an inbound-only line. */
  destination: TrunkHost | null;
}

/**
 * Read inbound and outbound addressing from `host`, `match_extra`, and `outbound_host`. Only
 * numeric addresses enter `identify`. Keep registration hostnames out of it. `trunkProblem` already
 * excludes hostnames and overly broad ranges on IP lines. Registration `match_extra` entries only
 * allow inbound traffic through `allowedAddresses`, so they are excluded from both registration
 * `line` selection and shared-address rules for `identify`.
 */
function readInbound(trunk: TrunkConfig, host: TrunkHost): Inbound {
  const matches: string[] = [];
  for (const value of [trunk.host, ...(trunk.authMode === "ip" ? (trunk.matchExtra ?? []) : [])]) {
    const parsed = parseTrunkHost(value);
    if (parsed?.kind !== "address") continue;
    if (!matches.includes(parsed.match)) matches.push(parsed.match);
  }
  const destination = parseTrunkHost(trunk.outboundHost ?? trunk.host);
  return { host, matches, destination: destination !== null && destination.uri !== null ? destination : null };
}

/**
 * Builds the full file and records excluded trunks with reasons in `skipped`. `allowed` contains
 * each line's addresses from `computeAllowed`, which supply endpoint `deny` and `permit`. An empty
 * or missing set, or an effective off setting (`inboundFilterOn` for register lines with
 * `inboundFilter: false`), emits no filter. Group valid numeric lines by overlap for every address
 * or range. With one organization in a group, the lowest `id` gets `identify` and other `ip`
 * entries are omitted. Across organizations, omit all `ip` lines and all `identify` entries. Emit
 * `register` lines with their registration `line` in either case. Other invalid lines never enter a
 * group.
 */
export function renderTrunksConf(
  trunks: TrunkConfig[],
  allowed: ReadonlyMap<string, readonly string[]> = new Map(),
): { conf: string; skipped: Array<{ id: string; reason: string }>; emitted: string[] } {
  const skipped: Array<{ id: string; reason: string }> = [];
  const valid: Array<{ trunk: TrunkConfig; inbound: Inbound }> = [];
  for (const trunk of [...trunks].sort((a, b) => a.id.localeCompare(b.id))) {
    const host = parseTrunkHost(trunk.host);
    const reason = trunkProblem(trunk);
    if (reason !== null || !host) skipped.push({ id: trunk.id, reason: reason ?? "the host cannot be read" });
    else valid.push({ trunk, inbound: readInbound(trunk, host) });
  }

  // Shared-address grouping lives in `packages/core` (`addressPlaces`). The dashboard uses it to
  // warn before saving a line that would make another organization's IP line unavailable.
  const places = addressPlaces(valid.map((entry) => entry.trunk));
  const sections: string[] = [];
  const emitted: string[] = [];
  for (const entry of valid) {
    const identify = places.get(entry.trunk.id)?.identify ?? false;
    if (!identify && entry.trunk.authMode === "ip") skipped.push({ id: entry.trunk.id, reason: SHARED_HOST_REASON });
    else {
      // `permit` is validated again under contract 2. Accept only numeric IP or a range within the
      // prefix limit. With effective filtering off (contract 11), add no `permit` and emit an
      // unfiltered endpoint.
      const permit = inboundFilterOn(entry.trunk) ? canonicalAddresses(allowed.get(entry.trunk.id) ?? []) : [];
      sections.push(renderTrunk(entry.trunk, entry.inbound, identify, permit));
      emitted.push(entry.trunk.id);
    }
  }
  skipped.sort((a, b) => a.id.localeCompare(b.id));
  const header = "; Generated by Arcanex Voice from the phone lines configured in the dashboard. Changes are overwritten.";
  return { conf: `${[header, ...sections].join(NL + NL)}${NL}`, skipped, emitted };
}

/**
 * Builds a line's allowed source addresses (R14) in canonical `parseTrunkHost` form, unique, and
 * confined to IPs and ranges within `isBlockTooWide` limits. Start with a numeric `host` or the
 * stable-order `fromName` for a registration hostname, then add current `match_extra` for either
 * mode. An omitted line has an empty set. Both filter and dashboard use the output from
 * `computeAllowed` (contract 6).
 */
export function allowedAddresses(trunk: Pick<TrunkConfig, "host" | "matchExtra">, fromName: readonly string[] = []): string[] {
  const host = parseTrunkHost(trunk.host);
  const fromHost = host?.kind === "address" ? [trunk.host] : [...fromName].map((value) => parseTrunkHost(value)).flatMap((parsed) => (parsed?.kind === "address" ? [parsed.match] : [])).sort();
  return canonicalAddresses([...fromHost, ...(trunk.matchExtra ?? [])]);
}

/**
 * Maximum addresses accepted from a hostname (contract 9). Together with 16 extra addresses and
 * `host`, the total is 33.
 */
export const MAX_FROM_NAME = 16;

/**
 * Canonical unique addresses from DNS in stable order, limited to `MAX_FROM_NAME`. `over` reports
 * excess addresses.
 */
export function nameAddresses(resolved: readonly string[]): { addresses: string[]; over: boolean } {
  const all = canonicalAddresses(resolved).sort();
  return { addresses: all.slice(0, MAX_FROM_NAME), over: all.length > MAX_FROM_NAME };
}

/**
 * How long an address from a hostname remains allowed after it was last seen. Round-robin DNS can
 * return different subsets, so using only the latest answer would make `permit` reject calls from
 * other valid addresses.
 */
export const NAME_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Latest time each resolved address appeared in a DNS response (ISO 8601). */
export type SeenAt = Record<string, string>;

/**
 * After successful DNS resolution, combine its addresses with those seen during `NAME_WINDOW_MS`.
 * If there are more than `MAX_FROM_NAME`, keep current answers in canonical order first, then most
 * recently seen. `over` identifies truncation. Missing times count as unseen. Future times count so
 * a clock rollback does not shrink the set. Return addresses canonically and `seen` only for
 * retained entries.
 */
export function nameWindow(resolved: readonly string[], previous: readonly string[], previousSeen: Readonly<SeenAt>, now: Date): { addresses: string[]; seen: SeenAt; over: boolean } {
  const current = nameAddresses(resolved);
  const nowIso = now.toISOString();
  const since = now.getTime() - NAME_WINDOW_MS;
  const older = canonicalAddresses(previous)
    .filter((address) => !current.addresses.includes(address))
    .flatMap((address) => {
      const at = Date.parse(previousSeen[address] ?? "");
      return Number.isFinite(at) && at >= since ? [{ address, at }] : [];
    })
    .sort((a, b) => b.at - a.at || (a.address < b.address ? -1 : 1));
  const room = MAX_FROM_NAME - current.addresses.length;
  const kept = older.slice(0, Math.max(room, 0));
  const seen: SeenAt = {};
  for (const address of current.addresses) seen[address] = nowIso;
  for (const { address } of kept) seen[address] = previousSeen[address] as string;
  return { addresses: [...current.addresses, ...kept.map(({ address }) => address)].sort(), seen, over: current.over || older.length > kept.length };
}

function canonicalAddresses(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const parsed = parseTrunkHost(value);
    if (parsed?.kind !== "address" || isBlockTooWide(parsed) || out.includes(parsed.match)) continue;
    out.push(parsed.match);
  }
  return out;
}

/** Injects hostname IP resolution so tests do not use the network. */
export type ResolveName = (name: string) => Promise<string[]>;

/** Treat a per-host timeout as resolution failure and retain the last known set. */
export const RESOLVE_TIMEOUT_MS = 3000;

const NO_RECORD = new Set(["ENODATA", "ENOTFOUND", "NODATA", "NOTFOUND"]);

/**
 * Resolve A and AAAA for the hostname and for targets from SRV `_sip._udp.<nome>`, where carriers
 * announce SIP over UDP. Missing record types are normal. Other errors and responses with no usable
 * address fail resolution so partial data cannot shrink the set.
 */
export async function resolveSipName(name: string): Promise<string[]> {
  const lookup = async (query: () => Promise<string[]>): Promise<string[]> => {
    try {
      return await query();
    } catch (error) {
      if (NO_RECORD.has((error as { code?: string }).code ?? "")) return [];
      throw error;
    }
  };
  const addressesOf = async (target: string): Promise<string[]> => (await Promise.all([lookup(() => dns.resolve4(target)), lookup(() => dns.resolve6(target))])).flat();
  const srv = await lookup(async () => (await dns.resolveSrv(`_sip._udp.${name}`)).map((record) => record.name).filter((target) => target !== "" && target !== "."));
  const found = (await Promise.all([addressesOf(name), ...srv.map(addressesOf)])).flat();
  if (found.length === 0) throw new Error("the name resolves to no address");
  return found;
}

/** Prefix of the reason stored on DNS failure. Health checks preserve it. */
const UNRESOLVED = "The provider name could not be resolved";
/** Prefix for an active line with an empty set. Its filter is off (contract 8). */
export const EMPTY_ALLOWED = "The telephony server does not know yet which addresses this line receives calls from";
/** Prefix when a hostname resolves beyond its address cap (contract 9). */
export const TOO_MANY_FROM_NAME = `The provider name resolves to more than ${MAX_FROM_NAME} addresses`;
/** Health checks preserve address set warnings until the cause clears. */
const ALLOWED_WARNINGS = [UNRESOLVED, EMPTY_ALLOWED, TOO_MANY_FROM_NAME];
const isAllowedWarning = (text: string | null | undefined): boolean => ALLOWED_WARNINGS.some((start) => text?.startsWith(start) === true);

interface Allowed {
  addresses: string[];
  /**
   * Keep DNS-derived addresses separately in `trunks.inbound_from_name`. Only this part uses the
   * retained-set rule (contract 7) and the response window union (`nameWindow`). It is empty for a
   * numeric `host`.
   */
  fromName: string[];
  /** Last DNS encounter for each `fromName` address, persisted in `trunks.inbound_from_name_seen`. */
  seen: SeenAt;
  /** Why the set could not be updated, was empty, or exceeded the cap. The line is `warn`. */
  problem?: string;
}

function withDeadline<T>(promise: Promise<T>, ms: number, schedule: Schedule): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = schedule(() => reject(new Error(`no answer in ${ms / 1000} s`)), ms);
    promise.then(
      (value) => (cancel(), resolve(value)),
      (error: unknown) => (cancel(), reject(error instanceof Error ? error : new Error(String(error)))),
    );
  });
}

/**
 * Computes the set for each emitted line using one timed query per hostname. Use real time for DNS
 * timeouts rather than injected `schedule`. Always use the current numeric `host` and `match_extra`
 * with the DNS portion (contract 7). On success, merge current addresses with the previous 24 hours
 * via `nameWindow` and `previousSeen`. On failure, retain only the old DNS portion
 * (`previousFromName`, from `inbound_from_name`) without expiration. Deleted extras still
 * disappear. A hostname that has never resolved has NO filter even with extras, because using those
 * alone could reject calls from the registration server. Leave its set empty and mark it `warn`
 * (contract 8), as for a hostname above the cap (contract 9).
 */
export async function computeAllowed(
  deps: Pick<TrunksDeps, "resolve">,
  trunks: readonly TrunkConfig[],
  previousFromName: ReadonlyMap<string, readonly string[]>,
  { previousSeen = new Map(), now = new Date() }: { previousSeen?: ReadonlyMap<string, Readonly<SeenAt>>; now?: Date } = {},
): Promise<Map<string, Allowed>> {
  const pending = new Map<string, Promise<string[]>>();
  const resolveOnce = (name: string): Promise<string[]> => {
    let found = pending.get(name);
    if (!found) pending.set(name, (found = withDeadline(Promise.resolve().then(() => deps.resolve(name)), RESOLVE_TIMEOUT_MS, realSchedule)));
    return found;
  };
  const entries = await Promise.all(
    trunks.map(async (trunk): Promise<[string, Allowed]> => {
      const host = parseTrunkHost(trunk.host);
      if (host?.kind !== "name") return [trunk.id, { addresses: allowedAddresses(trunk), fromName: [], seen: {} }];
      // Resolve the hostname without the port, so `sip.operadora.example:5080` is looked up as
      // `sip.operadora.example`.
      const name = host.uri.split(":")[0] ?? host.uri;
      const previous = previousFromName.get(trunk.id) ?? [];
      const seenBefore = previousSeen.get(trunk.id) ?? {};
      let fromName: { addresses: string[]; seen: SeenAt; over: boolean };
      let problem: string | undefined;
      try {
        const resolved = await resolveOnce(name);
        // A lookup without usable addresses is a resolution failure.
        if (nameAddresses(resolved).addresses.length === 0) throw new Error("the name resolves to no address");
        fromName = nameWindow(resolved, previous, seenBefore, now);
        if (fromName.over) {
          problem = `${TOO_MANY_FROM_NAME} (${name}); only the first ${MAX_FROM_NAME} are accepted. Add to Extra addresses the ones the provider uses to deliver calls.`;
        }
      } catch (error) {
        const kept = nameAddresses(previous);
        fromName = { ...kept, seen: Object.fromEntries(kept.addresses.flatMap((address) => (seenBefore[address] === undefined ? [] : [[address, seenBefore[address]]]))) };
        problem = `${UNRESOLVED} (${name}: ${messageOf(error)}). The line keeps the addresses it had; check the name with the provider.`;
      }
      // Without any DNS-derived addresses, extra addresses alone do not enable filtering (contract
      // 8).
      const addresses = fromName.addresses.length === 0 ? [] : allowedAddresses(trunk, fromName.addresses);
      if (addresses.length === 0) {
        problem = `${EMPTY_ALLOWED}; its filter stays off until the name ${name} resolves.${problem === undefined ? "" : ` ${problem}`}`;
      }
      return [trunk.id, { addresses, fromName: fromName.addresses, seen: fromName.seen, ...(problem === undefined ? {} : { problem }) }];
    }),
  );
  return new Map(entries);
}

export interface FileOwner {
  uid: number;
  gid: number;
}

/**
 * Atomic replacement prevents Asterisk reading a partial file. With `owner`, set ownership and mode
 * 0640. The voice worker writes as root and Asterisk runs as another user. `#tryinclude` silently
 * skips unreadable `root 0640` files even though reload reports success. With insufficient
 * privileges to set ownership, such as a local dev process, use the existing 0644 fallback so
 * Asterisk can read it. Return the final mode.
 */
export async function writeFileAtomic(file: string, content: string, owner?: FileOwner): Promise<{ mode: number; chownError?: string }> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o640 });
    let result: { mode: number; chownError?: string } = { mode: 0o640 };
    if (owner) {
      try {
        await chown(temporary, owner.uid, owner.gid);
      } catch (error) {
        await chmod(temporary, 0o644);
        result = { mode: 0o644, chownError: messageOf(error) };
      }
    }
    await rename(temporary, file);
    return result;
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

const NL = String.fromCharCode(10);
// The dashboard recognizes the omission by this prefix (`apps/panel/src/ui/trunk-status.ts`).
const LEFT_OUT = "This line was left out of the telephony configuration";

export interface TrunksDeps {
  db: Db;
  ari: AriClient;
  clock: Clock;
  secretKey: Buffer;
  /** Path where Asterisk reads the trunk configuration. */
  file: string;
  /**
   * Installation public IP from the environment, with `network.public_ip` taking precedence per
   * organization.
   */
  publicIp: string | null;
  /** User running Asterisk inside its container, which owns the trunk file. */
  owner?: FileOwner;
  schedule?: Schedule;
  /** Resolves the registration `host`, using `resolveSipName` in production. */
  resolve: ResolveName;
  log: Logger;
}

// Asterisk can take a moment after reload to list new endpoints.
const LOAD_CHECKS = 5;
const LOAD_CHECK_INTERVAL_MS = 400;
const NOT_LOADED =
  "The telephony server (Asterisk) reloaded but does not list this line. Probable cause: it cannot read the generated lines file (owner or permissions), or the file has a syntax error. Check the Asterisk log";

async function setStatus(deps: TrunksDeps, updates: TrunkHealth[]): Promise<void> {
  if (updates.length === 0) return;
  await withSystem(deps.db, async (q) => {
    for (const update of updates) {
      await q.exec(
        `update trunks set status = $2, last_error = $3, last_check_at = $4
          where id = $1 and (status is distinct from $2 or last_error is distinct from $3)`,
        [update.id, update.status, update.status === "ok" ? null : update.detail, deps.clock.now()],
      );
    }
  });
}

export interface TrunksPlan {
  conf: string;
  skipped: Array<{ id: string; reason: string }>;
  emitted: string[];
  /**
   * Allowed addresses for each database line. An omitted line gets an empty set, and an emitted
   * line gets its computed set.
   */
  allowed: Map<string, Allowed>;
  /**
   * Persisted values used to skip unchanged writes. Keep the read-time `host` and `authMode`
   * because the dashboard clears the columns if the line target changes.
   */
  stored: Map<string, { allowed: string[]; fromName: string[]; seen: SeenAt; lastError: string | null; host: string; authMode: string }>;
}

/** Reads the lines, renders the file, and calculates allowed addresses for each, without writing. */
async function planTrunks(deps: TrunksDeps): Promise<TrunksPlan> {
  const rows = await withSystem(deps.db, (q) =>
    q.many<{
      id: string;
      organization_id: string;
      host: string;
      username: string | null;
      secret_enc: string | null;
      auth_mode: "register" | "ip";
      match_extra: string[] | null;
      outbound_host: string | null;
      inbound_allowed: string[] | null;
      inbound_from_name: string[] | null;
      inbound_from_name_seen: SeenAt | null;
      inbound_filter: boolean;
      last_error: string | null;
      public_ip: unknown;
    }>(
      `select t.id, t.organization_id, t.host, t.username, t.secret_enc, t.auth_mode, t.match_extra, t.outbound_host, t.inbound_allowed, t.inbound_from_name, t.inbound_from_name_seen, t.inbound_filter, t.last_error,
              (select s.value from settings s where s.organization_id = t.organization_id and s.key = 'network.public_ip') as public_ip
         from trunks t
        -- A linha da organização com lápide (exclusão pedida, R8 fatia 9b) sai do arquivo antes da
        -- cascata: o relógio de 5 minutos percebe que o conjunto de linhas mudou e aplica de novo.
        where not exists (select from organizations o where o.id = t.organization_id and o.deleting_at is not null)
        order by t.id`,
    ),
  );
  const unreadable: Array<{ id: string; reason: string }> = [];
  const trunks: TrunkConfig[] = [];
  for (const row of rows) {
    try {
      trunks.push({
        organizationId: row.organization_id,
        id: row.id,
        host: row.host.trim(),
        username: row.username?.trim() || null,
        password: row.secret_enc ? decryptSecret(row.secret_enc, deps.secretKey) : null,
        authMode: row.auth_mode,
        matchExtra: (row.match_extra ?? []).map((extra) => extra.trim()).filter((extra) => extra !== ""),
        outboundHost: row.outbound_host?.trim() || null,
        publicIp: typeof row.public_ip === "string" ? row.public_ip : deps.publicIp,
        // The plan holds the effective filter (contract 11) rather than the stored flag.
        inboundFilter: inboundFilterOn({ authMode: row.auth_mode, inboundFilter: row.inbound_filter }),
      });
    } catch (error) {
      unreadable.push({ id: row.id, reason: `the saved password cannot be read (${messageOf(error)})` });
    }
  }
  // The first pass selects which lines to emit independently of their allowed addresses.
  const { skipped: invalid, emitted } = renderTrunksConf(trunks);
  const stored = new Map(
    rows.map((row) => [row.id, { allowed: row.inbound_allowed ?? [], fromName: row.inbound_from_name ?? [], seen: row.inbound_from_name_seen ?? {}, lastError: row.last_error, host: row.host, authMode: row.auth_mode }]),
  );
  const emittedSet = new Set(emitted);
  const computed = await computeAllowed(
    deps,
    trunks.filter((trunk) => emittedSet.has(trunk.id)),
    new Map([...stored].map(([id, entry]) => [id, entry.fromName])),
    { previousSeen: new Map([...stored].map(([id, entry]) => [id, entry.seen])), now: deps.clock.now() },
  );
  const allowed = new Map(rows.map((row) => [row.id, computed.get(row.id) ?? { addresses: [], fromName: row.inbound_from_name ?? [], seen: row.inbound_from_name_seen ?? {} }]));
  // The filter uses the newly calculated set (contracts 6 and 8), matching the dashboard.
  const { conf } = renderTrunksConf(trunks, new Map([...computed].map(([id, entry]) => [id, entry.addresses])));
  return { conf, skipped: [...unreadable, ...invalid], emitted, allowed, stored };
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, index) => value === b[index]);
const sameSeen = (a: Readonly<SeenAt>, b: Readonly<SeenAt>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([address, at]) => Date.parse(b[address] ?? "") === Date.parse(at));

/**
 * Writes each set only when it changed, using `is distinct from` like `setStatus`, and stores the
 * time. Persist DNS-derived addresses and last-seen timestamps separately. Update only if `host`
 * and mode still match the original read, so a dashboard edit that reset the fields cannot regain
 * old addresses. Use `warn` while a reason is present and clear it afterward.
 */
async function recordAllowed(deps: TrunksDeps, plan: TrunksPlan): Promise<void> {
  const now = deps.clock.now();
  await withSystem(deps.db, async (q) => {
    for (const [id, { addresses, fromName, seen }] of plan.allowed) {
      const stored = plan.stored.get(id);
      if (!stored) continue;
      if (!sameList(stored.allowed, addresses)) {
        await q.exec(
          "update trunks set inbound_allowed = $2, inbound_resolved_at = $3 where id = $1 and host = $4 and auth_mode = $5 and inbound_allowed is distinct from $2",
          [id, addresses, now, stored.host, stored.authMode],
        );
      }
      // Every DNS response updates address timestamps. Save the DNS portion together with those
      // times.
      if (!sameList(stored.fromName, fromName) || !sameSeen(stored.seen, seen)) {
        await q.exec(
          "update trunks set inbound_from_name = $2, inbound_from_name_seen = $3::jsonb where id = $1 and host = $4 and auth_mode = $5",
          [id, fromName, storableJsonText(seen), stored.host, stored.authMode],
        );
      }
    }
  });
  const problems = [...plan.allowed].flatMap(([id, entry]) => (entry.problem === undefined ? [] : [{ id, status: "warn" as const, detail: entry.problem }]));
  await setStatus(deps, problems);
  for (const { id, detail } of problems) deps.log("error", "the allowed addresses of a line need attention", { trunkId: id, detail });
  const recovered = [...plan.allowed].filter(([id, entry]) => entry.problem === undefined && isAllowedWarning(plan.stored.get(id)?.lastError));
  if (recovered.length === 0) return;
  await withSystem(deps.db, async (q) => {
    for (const [id] of recovered) {
      await q.exec("update trunks set status = 'unverified', last_error = null where id = $1 and status = 'warn' and last_error = $2", [id, plan.stored.get(id)?.lastError]);
    }
  });
}

/**
 * On the 5-minute tick, resolve names and reapply if a line's set changed because the file governs
 * filtering. Without a change, update or clear the DNS warning only. Return whether configuration
 * was applied.
 */
export async function refreshAllowed(deps: TrunksDeps): Promise<boolean> {
  const plan = await planTrunks(deps);
  const changed = [...plan.allowed].some(([id, entry]) => !sameList(plan.stored.get(id)?.allowed ?? [], entry.addresses));
  const linesChanged = plannedLinesChanged(lastPlanned.get(deps), plan);
  if (linesChanged) {
    const result = await applyTrunks(deps);
    deps.log(result.applied ? "info" : "error", "the set of lines changed; trunks applied again", { applied: result.applied, detail: result.detail });
    return true;
  }
  if (changed) {
    const result = await applyTrunks(deps);
    deps.log(result.applied ? "info" : "error", "the addresses of a line changed; trunks applied again", { applied: result.applied, detail: result.detail });
    return true;
  }
  await recordAllowed(deps, plan);
  return false;
}

/**
 * Keep IDs from the latest applied plan per `TrunksDeps`, one per voice process. The 5-minute timer
 * detects when a line drops from the plan without an operator save, as for an organization
 * tombstone (R8, slice 9b). With no prior plan, apply it.
 */
const lastPlanned = new WeakMap<TrunksDeps, string>();
const plannedIds = (plan: Pick<TrunksPlan, "stored">): string => [...plan.stored.keys()].sort().join(",");

/** Whether planned line IDs differ from those in the last applied plan. */
export function plannedLinesChanged(previous: string | undefined, plan: Pick<TrunksPlan, "stored">): boolean {
  return previous !== plannedIds(plan);
}

/** De quanto em quanto tempo o processo de voz resolve de novo os nomes das linhas. */
export const REFRESH_ALLOWED_MS = 5 * 60_000;

/**
 * Rewrites the trunk file for all organizations and asks Asterisk to reload PJSIP. If Asterisk is
 * down, keep the file and report reload as pending.
 */
export async function applyTrunks(deps: TrunksDeps): Promise<{ applied: boolean; detail: string; skipped: Array<{ id: string; reason: string }> }> {
  const plan = await planTrunks(deps);
  const written = await writeFileAtomic(deps.file, plan.conf, deps.owner);
  lastPlanned.set(deps, plannedIds(plan));
  if (written.chownError !== undefined) {
    deps.log("error", "could not hand the lines file to the Asterisk user; left it readable by everyone (0644) instead", { file: deps.file, owner: deps.owner, error: written.chownError });
  }
  const { skipped, emitted } = plan;
  await setStatus(deps, skipped.map(({ id, reason }) => ({ id, status: "fail" as const, detail: `${LEFT_OUT}: ${reason}.` })));
  for (const { id, reason } of skipped) deps.log("error", "trunk left out of the generated configuration", { trunkId: id, reason });
  await recordAllowed(deps, plan);

  try {
    await deps.ari.reloadModule("res_pjsip.so");
  } catch (error) {
    return { applied: false, detail: `The lines were written, but the telephony server did not reload them: ${messageOf(error)}`, skipped };
  }

  // Treat reload as successful only when Asterisk lists every emitted line. Its reload command can
  // report success for a file it could not read.
  let missing = emitted;
  for (let attempt = 0; attempt < LOAD_CHECKS && missing.length > 0; attempt++) {
    if (attempt > 0) await new Promise<void>((resolve) => void (deps.schedule ?? realSchedule)(resolve, LOAD_CHECK_INTERVAL_MS));
    try {
      const loaded = new Set((await deps.ari.listEndpoints("PJSIP")).map((endpoint) => endpoint.resource));
      missing = emitted.filter((id) => !loaded.has(trunkEndpointName(id)));
    } catch (error) {
      return { applied: false, detail: `The lines were written, but the telephony server could not be asked whether it loaded them: ${messageOf(error)}`, skipped };
    }
  }
  if (missing.length > 0) {
    await setStatus(deps, missing.map((id) => ({ id, status: "fail" as const, detail: `${NOT_LOADED}.` })));
    deps.log("error", "asterisk reloaded but does not list the written lines", { missing: missing.length, written: emitted.length, file: deps.file });
    return { applied: false, detail: `${NOT_LOADED} (${missing.length} of ${emitted.length} line(s) missing).`.replace("this line", "the written lines"), skipped };
  }
  return { applied: true, detail: `${emitted.length} line(s) written, reloaded and listed by the telephony server.`, skipped };
}

/**
 * Records each trunk's status from ARI endpoint qualification in `trunks`. Asterisk marks the
 * endpoint `online` when the provider responds. shortcut: ARI does not expose REGISTER status, so a
 * provider that responds to qualification but refuses registration still shows `ok`. Read
 * registration via AMI if users need to distinguish these states.
 */
export async function checkTrunks(deps: TrunksDeps): Promise<TrunkHealth[]> {
  const rows = await withSystem(deps.db, (q) => q.many<{ id: string; last_error: string | null }>("select id, last_error from trunks order by id"));
  const ids = rows.map((row) => row.id);
  // Keep the reason for omitted lines rather than reporting them as unloaded.
  const leftOut = new Map(rows.flatMap((row) => (row.last_error?.startsWith(LEFT_OUT) ? [[row.id, row.last_error] as const] : [])));
  // An address set warning (DNS failure, empty set, or exceeded cap) requires attention without
  // marking the line down.
  const unresolved = new Map(rows.flatMap((row) => (isAllowedWarning(row.last_error) ? [[row.id, row.last_error] as const] : [])));
  let health: TrunkHealth[];
  try {
    const states = new Map((await deps.ari.listEndpoints("PJSIP")).map((endpoint) => [endpoint.resource, endpoint.state ?? "unknown"]));
    health = ids.map((id) => {
      const state = states.get(trunkEndpointName(id));
      if (state === "online") return unresolved.has(id) ? { id, status: "warn", detail: unresolved.get(id) ?? "" } : { id, status: "ok", detail: "The provider answers." };
      if (state === "offline") return { id, status: "fail", detail: "The provider does not answer. Check the host, the user and the password, and whether the provider allows this server's IP." };
      if (state === undefined) return { id, status: "fail", detail: leftOut.get(id) ?? `${NOT_LOADED}.` };
      return { id, status: "warn", detail: "The line is loaded, but the provider has not been checked yet. Try again in a minute." };
    });
  } catch (error) {
    health = ids.map((id) => ({ id, status: "fail", detail: `The telephony server (Asterisk) did not answer: ${messageOf(error)}` }));
  }
  await setStatus(deps, health);
  return health;
}
