// Shared rule for overlapping trunk addresses (R8, slice 10). The voice process builds the Asterisk
// configuration (`renderTrunksConf`) and the panel warns before saving when a line would take
// another organization's IP-based line offline. One rule keeps rendering and warnings consistent.
import { recordInstallationEvent } from "./installation";
import { decryptSecret } from "./secrets";
import type { Db } from "./types";
import { withSystem } from "./with-org";
import { hostsOverlap, isBlockTooWide, parseTrunkHost, type TrunkHost } from "./trunk-host";

/** Line fields this rule needs: owning organization, identification mode, and inbound addresses. */
export interface AddressedTrunk {
  id: string;
  organizationId: string;
  host: string;
  authMode: "register" | "ip";
  matchExtra?: readonly string[];
}

/** The line's placement after grouping by address. */
export interface AddressPlace {
  /** The line receives its group's `identify` rule. */
  identify: boolean;
  /** Its group includes lines from multiple organizations. */
  mixedOrganizations: boolean;
}

/**
 * Addresses used in `identify`: the `host` and `match_extra` for IP-based lines. Only numeric
 * addresses qualify. Registration-based hostnames are excluded. Addresses added to
 * registration-based lines allow ingress only and do not enter the overlap check for `identify`.
 */
function identifyHosts(trunk: AddressedTrunk): TrunkHost[] {
  const hosts: TrunkHost[] = [];
  for (const value of [trunk.host, ...(trunk.authMode === "ip" ? (trunk.matchExtra ?? []) : [])]) {
    const parsed = parseTrunkHost(value);
    if (parsed?.kind === "address") hosts.push(parsed);
  }
  return hosts;
}

/**
 * Groups lines by overlapping address entries. A line with multiple blocks belongs to all groups
 * they touch. Callers supply only lines that can be written after the voice process removes invalid
 * lines with `trunkProblem`. - A group in one organization assigns `identify` to the line with the
 * lowest `id`. - A group across organizations receives no `identify`. Omit an IP-based line without
 * `identify` from the configuration. Always emit a registration-based line; its registration `line`
 * identifies it (see the opening comment in `apps/voice/src/trunks.ts`).
 */
export function addressPlaces(trunks: readonly AddressedTrunk[]): Map<string, AddressPlace> {
  const entries = [...trunks].sort((a, b) => a.id.localeCompare(b.id)).map((trunk, group) => ({ trunk, hosts: identifyHosts(trunk), group }));
  const overlap = (a: TrunkHost[], b: TrunkHost[]): boolean => a.some((mine) => b.some((theirs) => hostsOverlap(mine, theirs)));
  // Overlap is not transitive: a block can join two addresses that do not overlap each other. Use
  // connected components as groups. Shortcut: O(n²) is enough for the dozens of lines in an
  // installation. Revisit if that scale changes.
  for (let merged = true; merged; ) {
    merged = false;
    for (const a of entries) {
      for (const b of entries) {
        if (a.group !== b.group && overlap(a.hosts, b.hosts)) {
          const from = Math.max(a.group, b.group);
          const to = Math.min(a.group, b.group);
          for (const entry of entries) if (entry.group === from) entry.group = to;
          merged = true;
        }
      }
    }
  }
  const places = new Map<string, AddressPlace>();
  for (const entry of entries) {
    const group = entries.filter((other) => other.group === entry.group);
    const mixedOrganizations = group.some((other) => other.trunk.organizationId !== entry.trunk.organizationId);
    // `entries` is sorted by ID, so the first entry in a group has the lowest ID.
    places.set(entry.trunk.id, { identify: !mixedOrganizations && group[0] === entry, mixedOrganizations });
  }
  return places;
}

/** IP-based lines omitted from the configuration because of address overlap across organizations. */
export function ipTrunksOutByOverlap(trunks: readonly AddressedTrunk[]): Set<string> {
  const places = addressPlaces(trunks);
  return new Set(trunks.filter((trunk) => trunk.authMode === "ip" && places.get(trunk.id)?.mixedOrganizations).map((trunk) => trunk.id));
}

/** Line as read from the database by the voice process (`planTrunks`), with the password decrypted. */
export interface GroupedTrunk extends AddressedTrunk {
  username: string | null;
  password: string | null;
  outboundHost?: string | null;
}

// Same rules as `trunkProblem` (`apps/voice/src/trunks.ts`). `trunks-overlap-agrees.test.ts` checks
// that they agree case by case.
const SIP_USERNAME = /^[A-Za-z0-9._+@-]{1,80}$/;
const LINE_BREAKERS = new Set([0x7f, 0x85, 0x2028, 0x2029]);
const hasControl = (text: string): boolean => [...text].some((char) => (char.codePointAt(0) ?? 0) < 0x20 || LINE_BREAKERS.has(char.codePointAt(0) ?? 0));

/**
 * Whether the line participates in address grouping. Matches whether the voice process's
 * `trunkProblem` accepts it, ignoring the ID. A rejected line belongs to no group and stays out of
 * the config. The panel warning must use the same test. Counting an omitted line can hide an outage
 * caused by saving another line. Missing a line that would be written can let a conflicting change
 * go through.
 */
export function trunkEntersGroups(given: Omit<GroupedTrunk, "id" | "organizationId">): boolean {
  const trunk = normalized(given);
  const host = parseTrunkHost(trunk.host);
  if (!host) return false;
  if (trunk.username !== null && !SIP_USERNAME.test(trunk.username)) return false;
  if (trunk.password !== null && (trunk.password.length > 128 || hasControl(trunk.password) || trunk.password.startsWith(">") || trunk.password !== trunk.password.trim())) {
    return false;
  }
  if (trunk.authMode === "register" && (!trunk.username || !trunk.password || host.uri === null)) return false;
  if (trunk.authMode === "ip" && (host.kind === "name" || isBlockTooWide(host))) return false;
  if (trunk.authMode !== "ip" && trunk.outboundHost != null) return false;
  for (const extra of trunk.matchExtra ?? []) {
    const parsed = parseTrunkHost(extra);
    if (!parsed || parsed.kind === "name" || isBlockTooWide(parsed)) return false;
  }
  if (trunk.outboundHost != null && parseTrunkHost(trunk.outboundHost)?.uri == null) return false;
  return true;
}

/** Same filter the voice process applies to a line in `planTrunks`. */
function normalized<T extends Omit<GroupedTrunk, "organizationId" | "id">>(trunk: T): T {
  return {
    ...trunk,
    host: trunk.host.trim(),
    username: trunk.username?.trim() || null,
    matchExtra: (trunk.matchExtra ?? []).map((extra) => extra.trim()).filter((extra) => extra !== ""),
    outboundHost: trunk.outboundHost?.trim() || null,
  };
}

/** Line as it would be saved: address, mode, and credentials with the password in plaintext. */
export type TrunkCandidate = Omit<GroupedTrunk, "id" | "organizationId"> & { id?: string };

// A new line does not have an ID yet. This placeholder is never a UUID, so it cannot collide with
// stored IDs.
const NEW_TRUNK = "candidate";

/**
 * Whether saving the organization's `candidate` would take any currently working IP-based line
 * offline. The cross-organization check (R8 design, section 3.9) returns a boolean only. It never
 * reveals another line's ID, name, address, or organization. With one organization the answer is
 * always no. Both before and after states use the config rule (`trunkEntersGroups`) with decrypted
 * passwords. A stored line that cannot enter a group, for example because it lacks a password, is
 * excluded from before. An edit that makes it eligible, such as saving a password, may take the
 * other line offline.
 */
export async function trunkOverlapWarning(db: Db, secretKey: Buffer, organizationId: string, candidate: TrunkCandidate): Promise<{ stops: boolean }> {
  const rows = await withSystem(db, (q) =>
    q.many<{
      id: string;
      organization_id: string;
      host: string;
      auth_mode: "register" | "ip";
      match_extra: string[] | null;
      username: string | null;
      secret_enc: string | null;
      outbound_host: string | null;
    }>(
      // The voice process already omits lines belonging to organizations marked for deletion.
      `select t.id, t.organization_id, t.host, t.auth_mode, t.match_extra, t.username, t.secret_enc, t.outbound_host
         from trunks t
        where not exists (select from organizations o where o.id = t.organization_id and o.deleting_at is not null)
        order by t.id`,
    ),
  );
  const before: GroupedTrunk[] = [];
  for (const row of rows) {
    let password: string | null;
    try {
      password = row.secret_enc ? decryptSecret(row.secret_enc, secretKey) : null;
    } catch {
      // The voice process omits lines whose password cannot be decrypted.
      continue;
    }
    const trunk = normalized({
      id: row.id,
      organizationId: row.organization_id,
      host: row.host,
      authMode: row.auth_mode,
      matchExtra: row.match_extra ?? [],
      username: row.username,
      password,
      outboundHost: row.outbound_host,
    });
    if (trunkEntersGroups(trunk)) before.push(trunk);
  }
  const proposed: GroupedTrunk = normalized({ ...candidate, id: candidate.id ?? NEW_TRUNK, organizationId });
  // A line that cannot join a group is removed only from the before state. Removing it cannot take
  // another line offline.
  const after = [...before.filter((trunk) => trunk.id !== proposed.id), ...(trunkEntersGroups(proposed) ? [proposed] : [])];
  const outBefore = ipTrunksOutByOverlap(before);
  const outAfter = ipTrunksOutByOverlap(after);
  return { stops: [...outAfter].some((id) => !outBefore.has(id)) };
}

/**
 * Records an overlap check that found a line would go offline. A refusal awaiting confirmation
 * records `trunk_overlap_refused`. Saving after confirmation records `trunk_overlap_confirmed`.
 * Exceeding the organization's daily number of checks records `trunk_overlap_many_checks` once per
 * day, regardless of result. Runs in a separate `withSystem` transaction so an audit entry survives
 * a 409 and no line write. Records the requesting organization and account with an empty `payload`.
 */
export async function recordTrunkOverlap(
  db: Db,
  at: Date,
  kind: "trunk_overlap_refused" | "trunk_overlap_confirmed" | "trunk_overlap_many_checks",
  organizationId: string,
  userId: string,
): Promise<void> {
  await withSystem(db, async (q) => {
    const person = await q.one<{ accountId: string }>(`select account_id as "accountId" from users where id = $1 and organization_id = $2 and kind = 'member'`, [
      userId,
      organizationId,
    ]);
    await recordInstallationEvent(q, at, kind, { actorAccountId: person?.accountId ?? null, organizationId, payload: {} });
  });
}
