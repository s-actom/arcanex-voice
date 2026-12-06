import { withOrg, type Db, type OrgQuery } from "@deskvoice/core";

/**
 * `OrgQuery` commits each query in its own transaction. `ToolContext` needs this `q` because a tool
 * can run for the duration of a call (`request_approval` can wait minutes). With one transaction
 * for the whole call, the panel could not see the approval and the queue could not see its task
 * until the call ended.
 */
export function autoCommitOrgQuery(db: Db, organizationId: string): OrgQuery {
  return {
    organizationId,
    many: (sql: string, params?: unknown[]) => withOrg(db, organizationId, (q) => q.many(sql, params)),
    one: (sql: string, params?: unknown[]) => withOrg(db, organizationId, (q) => q.one(sql, params)),
    exec: (sql: string, params?: unknown[]) => withOrg(db, organizationId, (q) => q.exec(sql, params)),
  };
}
