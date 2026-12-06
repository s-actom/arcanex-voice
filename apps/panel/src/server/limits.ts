import { assertBelowLimit, MAX_COUNT_LIMIT, MAX_SPEND_CAP_CENTS, ORGANIZATION_LIMIT_REACHED, type LimitKind, type OrgQuery } from "@deskvoice/core";
import { z } from "zod";
import { ApiError } from "./context";

// `null` removes the limit. `outboundAllowed` is yes or no, never null because the column is `not null`. The
// monthly cap uses US cents, the ledger currency, up to Postgres's maximum `integer`. Reject unknown fields.
// Limits come from core and are also validated by the `defaults.limits` read.
const limit = z.number().int().min(0).max(MAX_COUNT_LIMIT).nullable();
const spendCap = z.number().int().min(0).max(MAX_SPEND_CAP_CENTS).nullable();

/**
 * `PUT` body shared by an organization's limits (`installation/organizations/[id]/limits`) and the defaults
 * for new organizations (`installation/defaults/limits`).
 */
export const limitsBody = z.object({ maxTrunks: limit, maxAgents: limit, outboundAllowed: z.boolean().optional(), monthlySpendCapCents: spendCap.optional() }).strict();

const NOUN: Record<LimitKind, string> = { trunks: "phone lines", agents: "agents" };

/**
 * Reject creation of an agent or phone line when it exceeds the limit set by the installation admin (section
 * 3.4 of R8). Call before `insert` in the same transaction. The `assertBelowLimit` organization lock lasts
 * until the transaction ends. Only creation performs the check. Editing, enabling, or disabling an existing
 * item does not go through it.
 */
export async function requireBelowLimit(q: OrgQuery, kind: LimitKind): Promise<void> {
  const result = await assertBelowLimit(q, kind);
  if (result.ok) return;
  throw new ApiError(
    409,
    ORGANIZATION_LIMIT_REACHED,
    `This organization already has ${result.count} ${NOUN[kind]}; the limit set by the installation administration is ${result.limit}.`,
    { kind, count: result.count, limit: result.limit },
  );
}
