import { z } from "zod";
import { handle } from "../../../../../server/context";
import { sendTest } from "../../../../../server/whatsapp";
import { DEFAULT_LOCALE, LOCALES } from "../../../../../i18n/locales";

// The panel sends its locale to select the server-side test message.
export const POST = handle(
  { body: z.object({ locale: z.enum(LOCALES).default(DEFAULT_LOCALE) }), configure: true, after: (to: string | null, { deps, session, body }) => sendTest(deps, session, to, body.locale) },
  async ({ q, session }) => {
    const user = await q.one<{ whatsapp: string | null }>("select whatsapp_e164 as whatsapp from users where id = $1", [session.userId]);
    return user?.whatsapp ?? null;
  },
);
