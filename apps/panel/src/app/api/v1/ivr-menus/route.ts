import { handle } from "../../../../server/context";
import { MENU_COLUMNS, menuCreateSettings, optionList, optionsOf, readMenu, replaceOptions, type MenuRow } from "./store";

// List menus with their keys and announcement duration. Audio is available only through `audio`.
export const GET = handle({}, async ({ q }) => {
  const menus = await q.many<MenuRow>(`select ${MENU_COLUMNS} from ivr_menus order by name, created_at`);
  const options = await optionsOf(
    q,
    menus.map((menu) => menu.id),
  );
  return menus.map((menu) => ({ ...menu, options: options.get(menu.id) ?? [] }));
});

const body = menuCreateSettings.extend({ options: optionList });

// Create the menu with its keys in the same transaction, so it cannot be saved without a key that routes to
// a person.
export const POST = handle({ body, configure: true }, async ({ q, body, deps }) => {
  const now = deps.clock.now();
  const created = await q.one<{ id: string }>(
    "insert into ivr_menus (organization_id, name, language, timeout_ms, max_attempts, on_no_choice, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $7) returning id",
    [q.organizationId, body.name, body.language, body.timeoutMs, body.maxAttempts, body.onNoChoice, now],
  );
  if (!created) throw new Error("ivr menu was not created");
  await replaceOptions(q, created.id, body.options);
  return readMenu(q, created.id);
});
