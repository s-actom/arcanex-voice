import { handle } from "../../../../../../server/context";
import { optionList, readMenu, replaceOptions } from "../../store";

// Replace all keys in one transaction and reject any set without a key that routes to a person.
export const PUT = handle({ body: optionList, configure: true }, async ({ q, params, body, deps }) => {
  const menu = await readMenu(q, params.id ?? "");
  await replaceOptions(q, menu.id, body);
  await q.exec("update ivr_menus set updated_at = $2 where id = $1", [menu.id, deps.clock.now()]);
  return readMenu(q, menu.id);
});
