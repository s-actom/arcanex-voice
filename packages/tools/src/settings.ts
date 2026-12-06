import type { OrgQuery } from "@deskvoice/core";

/** Setting value for the transaction's organization, or `null` if absent. */
export async function readSetting(q: OrgQuery, key: string): Promise<unknown> {
  const row = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [q.organizationId, key]);
  return row?.value ?? null;
}
