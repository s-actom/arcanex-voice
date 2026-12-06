import { handle } from "../../../../../server/context";

/** All roles receive the IDs and names of active team members who can own a follow-up. Exclude support memberships. */
export const GET = handle({}, ({ q }) => q.many("select id, name from users where kind = 'member' and disabled_at is null order by name"));
