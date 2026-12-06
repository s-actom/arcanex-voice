import { handle } from "../../../../server/context";

// A follow-up notification has a fixed body and looks up the title by follow-up ID. Retention deletion
// cascades to the notification so it cannot point to a missing follow-up.
export const GET = handle({}, ({ q }) =>
  q.many(
    `select n.id, n.call_id as "callId", n.body, n.created_at as "createdAt", n.read_at as "readAt", n.subject,
            n.follow_up_id as "followUpId", f.title as "followUpTitle", f.status as "followUpStatus"
       from notifications n left join follow_ups f on f.id = n.follow_up_id
      where n.channel = 'panel' order by (n.read_at is null) desc, n.created_at desc limit 50`,
  ),
);
