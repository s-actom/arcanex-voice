/**
 * Queries outside `packages/core/src/accounts.ts` that read `users` without `kind = 'member'`.
 *
 * Installation support memberships (`kind = 'support'`, R8 section 3.6) share the `users` table
 * with team members. Filter by `kind = 'member'` in queries that select, count, list, or notify
 * people. The exceptions below report who already acted, read the current session, or look up a
 * membership by an `id` another query already verified. Each entry explains its reason.
 *
 * `query` matches a substring of the SQL with whitespace collapsed. Each exception applies only
 * to that query in the named file. Repository checks still cover new queries in the same file.
 */
export interface PeopleQueryException {
  file: string;
  query: string;
  reason: string;
}

export const PEOPLE_QUERIES_ALLOWLIST: PeopleQueryException[] = [
  { file: "apps/panel/src/app/api/v1/analysts/store.ts", query: "(select u.name from users u where u.id = provider_confirmed_by)", reason: "shows who confirmed the provider" },
  { file: "apps/panel/src/app/api/v1/approvals/route.ts", query: "left join users u on u.id = p.decided_by", reason: "shows who decided the approval" },
  { file: "apps/panel/src/app/api/v1/auth/me/route.ts", query: "from users u join organizations o on o.id = u.organization_id", reason: "reads the current user by session ID" },
  { file: "apps/panel/src/app/api/v1/auth/me/route.ts", query: "select ${COLUMNS} from users where id = $1", reason: "reads the current user by session ID" },
  { file: "apps/panel/src/app/api/v1/follow-ups/route.ts", query: "select id, name from users where id in (", reason: "shows names mentioned in follow-up events" },
  { file: "apps/panel/src/app/api/v1/privacy/route.ts", query: "left join users u on u.id = e.actor_user_id", reason: "shows who acted in the privacy event" },
  { file: "apps/panel/src/app/api/v1/team/invites/route.ts", query: "select 1 from users where email = $1", reason: "rejects an invitation to an email with an existing membership. Slice 5c handles support memberships" },
  { file: "apps/panel/src/app/api/v1/team/route.ts", query: "left join users u on u.id = i.created_by", reason: "shows who created the invitation" },
  { file: "apps/panel/src/app/api/v1/team/users/[id]/route.ts", query: "delete from users where id = $1", reason: "removes the ID that `loadMember` already identified as a `member`" },
  { file: "apps/panel/src/app/api/v1/team/users/[id]/route.ts", query: "select account_id as \"accountId\" from users where id = $1", reason: "reads the caller’s account by session ID" },
  { file: "apps/panel/src/app/api/v1/whatsapp/test/route.ts", query: "select whatsapp_e164 as whatsapp from users where id = $1", reason: "reads the current user’s WhatsApp number for the test message" },
  { file: "apps/panel/src/server/context.ts", query: "insert into sessions", reason: "creates a session for the membership sign-in already selected" },
  { file: "apps/panel/src/server/follow-ups.ts", query: "left join users o on o.id = f.owner_user_id left join users c on c.id = f.closed_by", reason: "shows the assignee and the person who closed the follow-up" },
  { file: "apps/panel/src/server/synthesizers.ts", query: "select u.name from users u where u.id::text = $1", reason: "shows who gave consent" },
  { file: "packages/core/src/caller-history.ts", query: "left join users u on u.id = f.owner_user_id", reason: "shows the assignee of the open follow-up" },
  { file: "packages/core/src/installation.ts", query: "select distinct account_id as id from users where organization_id = $1", reason: "during organization deletion, every account with a membership of any `kind` may lose its final membership" },
  { file: "packages/core/src/installation.ts", query: "not exists (select from users u where u.account_id = a.id)", reason: "a membership of any `kind` preserves the account during deletion, as in `deleteOrphanAccount`" },
  { file: "packages/core/src/installation.ts", query: "(select account_id from users where id = $2)", reason: "reads the account of the membership that the same query already filtered as `member`" },
  { file: "packages/core/src/invites.ts", query: "exists (select from users u where u.account_id =", reason: "deliberately checks whether the account has a membership of any `kind`" },
  { file: "packages/core/src/invites.ts", query: "select 1 from users where organization_id = $1 and account_id = $2", reason: "allows one membership per account and organization (`users_one_membership_idx`). Slice 5c handles support memberships" },
  { file: "packages/core/src/support-access.ts", query: "select id, kind from users where organization_id = $1 and account_id = $2", reason: "reads the account’s organization membership of any `kind` to reject `member` or reactivate `support`" },
  { file: "packages/core/src/share-links.ts", query: "left join users u on u.id = s.created_by", reason: "shows who created the link" },
];
