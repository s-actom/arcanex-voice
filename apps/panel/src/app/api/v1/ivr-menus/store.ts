import { DEFAULT_SPOKEN_LANGUAGE, IVR_ACTIONS, IVR_ATTEMPTS, IVR_DIGITS, IVR_LABEL_MAX, IVR_NAME_MAX, IVR_NO_CHOICE_ACTIONS, IVR_TIMEOUT_MS, inKeyOrder, personExitOf, SPOKEN_LANGUAGES, type OrgQuery } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, notFound } from "../../../../server/context";
import { phone } from "../../../../server/shapes";

/**
 * Keypad menu (URA, #223) in the panel. The database already rejects invalid single-row states through the
 * `check` constraints and migration keys. Check cross-row rules here: a menu needs a key that reaches a
 * person, a `ivr` number cannot use a menu without an announcement, and menus and agents in use cannot be
 * removed. The list returns durations alone.
 */
export const MENU_COLUMNS = `id, name, language, timeout_ms as "timeoutMs", max_attempts as "maxAttempts", on_no_choice as "onNoChoice",
  prompt_audio_ms as "promptAudioMs", created_at as "createdAt", updated_at as "updatedAt"`;

export interface MenuRow {
  id: string;
  name: string;
  language: string;
  timeoutMs: number;
  maxAttempts: number;
  onNoChoice: string;
  promptAudioMs: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface OptionRow {
  digit: string;
  label: string;
  action: string;
  agentId: string | null;
  transferTo: string | null;
}

const name = z.string().trim().min(1).max(IVR_NAME_MAX);

export const menuSettings = z.object({
  name,
  language: z.enum(SPOKEN_LANGUAGES),
  timeoutMs: z.number().int().min(IVR_TIMEOUT_MS.min).max(IVR_TIMEOUT_MS.max),
  maxAttempts: z.number().int().min(IVR_ATTEMPTS.min).max(IVR_ATTEMPTS.max),
  onNoChoice: z.enum(IVR_NO_CHOICE_ACTIONS),
});

export const menuCreateSettings = menuSettings.extend({
  language: menuSettings.shape.language.default(DEFAULT_SPOKEN_LANGUAGE),
  timeoutMs: menuSettings.shape.timeoutMs.default(IVR_TIMEOUT_MS.default),
  maxAttempts: menuSettings.shape.maxAttempts.default(IVR_ATTEMPTS.default),
  onNoChoice: menuSettings.shape.onNoChoice.default("person"),
});

/** Each key can appear once, and the action field is present only for actions that use it. */
export const optionList = z
  .array(
    z
      .object({
        digit: z.string().refine((value) => value.length === 1 && IVR_DIGITS.includes(value), { message: "the key must be one of 0-9, * or #" }),
        label: z.string().trim().min(1).max(IVR_LABEL_MAX),
        action: z.enum(IVR_ACTIONS),
        agentId: z.uuid().nullable().optional(),
        transferTo: phone.nullable().optional(),
      })
      .transform((option, ctx) => {
        const agentId = option.action === "agent" ? (option.agentId ?? null) : null;
        const transferTo = option.action === "transfer" ? (option.transferTo ?? null) : null;
        if (option.action === "agent" && !agentId) ctx.addIssue({ code: "custom", message: `key ${option.digit}: choose the agent` });
        if (option.action === "transfer" && !transferTo) ctx.addIssue({ code: "custom", message: `key ${option.digit}: type the number to transfer to` });
        return { digit: option.digit, label: option.label, action: option.action, agentId, transferTo };
      }),
  )
  .max(IVR_DIGITS.length)
  .refine((options) => new Set(options.map((option) => option.digit)).size === options.length, { message: "each key can be used once" });

export type OptionInput = z.output<typeof optionList>[number];

/** The `check` cannot enforce this rule: without a `transfer` key, the caller cannot reach a person. */
export function requirePersonExit(options: readonly OptionInput[]): void {
  if (!personExitOf(options)) throw new ApiError(400, "ivr_no_person_exit", "The menu needs at least one key that transfers to a person.");
}

/** Replace all options in the route transaction. Either all are saved or none are. */
export async function replaceOptions(q: OrgQuery, menuId: string, options: readonly OptionInput[]): Promise<void> {
  requirePersonExit(options);
  await q.exec("delete from ivr_options where organization_id = $1 and menu_id = $2", [q.organizationId, menuId]);
  for (const option of inKeyOrder(options)) {
    await q.exec("insert into ivr_options (organization_id, menu_id, digit, label, action, agent_id, transfer_e164) values ($1, $2, $3, $4, $5, $6, $7)", [
      q.organizationId,
      menuId,
      option.digit,
      option.label,
      option.action,
      option.agentId,
      option.transferTo,
    ]);
  }
}

export async function optionsOf(q: OrgQuery, menuIds: readonly string[]): Promise<Map<string, OptionRow[]>> {
  const rows = await q.many<OptionRow & { menuId: string }>(
    `select menu_id as "menuId", digit, label, action, agent_id as "agentId", transfer_e164 as "transferTo" from ivr_options where menu_id = any($1::uuid[])`,
    [menuIds],
  );
  const byMenu = new Map<string, OptionRow[]>(menuIds.map((id) => [id, []]));
  for (const { menuId, ...option } of rows) byMenu.get(menuId)?.push(option);
  for (const [id, options] of byMenu) byMenu.set(id, inKeyOrder(options));
  return byMenu;
}

/** Return the menu settings, keys, and announcement duration for the panel. Exclude audio. */
export async function readMenu(q: OrgQuery, id: string): Promise<MenuRow & { options: OptionRow[] }> {
  const menu = await q.one<MenuRow>(`select ${MENU_COLUMNS} from ivr_menus where id = $1`, [id]);
  if (!menu) throw notFound();
  return { ...menu, options: (await optionsOf(q, [id])).get(id) ?? [] };
}

/** Numbers routed to this menu would have nothing to ring if the menu were deleted. */
export async function numbersUsing(q: OrgQuery, menuId: string): Promise<string[]> {
  const rows = await q.many<{ e164: string }>("select e164 from phone_numbers where ivr_menu_id = $1 order by e164", [menuId]);
  return rows.map((row) => row.e164);
}

/** Reject what the database would also reject (`on delete restrict`), and include the name of the item in use. */
export const menuInUse = (numbers: readonly string[]): ApiError =>
  new ApiError(409, "ivr_menu_in_use", numbers.join(", "));

