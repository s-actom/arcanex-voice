import { CALLER_MEMORY_AGENT_SETTING, callerMemoryAgentOf, recordOrgEvent } from "@deskvoice/core";
import { z } from "zod";
import { handle } from "../../../../../server/context";

const body = z.object({ enabled: z.boolean() }).strict();

/**
 * Toggle whether the agent remembers this number (decision 4B, revised in #272, record 0020, item 4). Record
 * who changed it and the old and new values without free text. Absent is off, the factory default. The
 * change applies in either direction starting with the next call. Existing notes keep their scheduled
 * retention.
 */
export const PUT = handle({ body, configure: true }, async ({ q, body, session, deps }) => {
  const now = deps.clock.now();
  const stored = await q.one<{ value: unknown }>("select value from settings where key = $1", [CALLER_MEMORY_AGENT_SETTING]);
  const previous = callerMemoryAgentOf(stored?.value);
  if (previous === body.enabled) return { enabled: previous };

  if (body.enabled)
    await q.exec(
      `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, 'true', false, $3)
       on conflict (organization_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [q.organizationId, CALLER_MEMORY_AGENT_SETTING, now],
    );
  else await q.exec("delete from settings where key = $1", [CALLER_MEMORY_AGENT_SETTING]);
  await recordOrgEvent(q, "caller_memory_changed", { from: previous, to: body.enabled }, now, session.userId);
  return { enabled: body.enabled };
});
