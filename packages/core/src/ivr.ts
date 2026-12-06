import { spokenLanguageOf, type SpokenLanguage } from "./spoken-language";
import type { OrgQuery } from "./types";

/**
 * Phone keypad menu (IVR), slice 1 (#223): one level, one announcement, and an action for each key.
 * A number in `phone_numbers.mode = 'ivr'` uses the menu instead of the agent. An option can reach
 * an AI agent, transfer to a person's E.164 number, or hang up. Every menu needs an option that
 * reaches a person (`personExitOf`). The application checks this when saving options and when
 * setting a number to `ivr` because a `check` cannot see other rows. A keypress is caller data and
 * might be part of a CPF, card number, or password. Record an event only for a key matching an
 * option. Never record the full sequence.
 */
export const IVR_ACTIONS = ["agent", "transfer", "hangup"] as const;
export type IvrAction = (typeof IVR_ACTIONS)[number];

export const IVR_NO_CHOICE_ACTIONS = ["person", "hangup"] as const;
export type IvrNoChoice = (typeof IVR_NO_CHOICE_ACTIONS)[number];

/** Keys in keypad order. The first option is first in this order. */
export const IVR_DIGITS = "1234567890*#";

/**
 * Maximum announcement duration is 60 s or 960 000 bytes of 8 kHz PCM16, enforced by the table's
 * `check`.
 */
export const IVR_MAX_PROMPT_MS = 60_000;
/**
 * Minimum duration is 200 ms. A file the browser opens at close to zero duration could become a
 * one-sample WAV and save silence as the announcement. The panel (`announcement-audio.ts`) and
 * upload route reject files below the same limit.
 */
export const IVR_MIN_PROMPT_MS = 200;
export const IVR_MAX_PROMPT_BYTES = 960_000;

/**
 * Limits from the migration's `check`s, shared by the API and panel so they agree with the
 * database.
 */
export const IVR_NAME_MAX = 60;
export const IVR_LABEL_MAX = 60;
export const IVR_TIMEOUT_MS = { min: 2000, max: 15_000, default: 5000 } as const;
export const IVR_ATTEMPTS = { min: 1, max: 5, default: 3 } as const;

export interface IvrOption {
  digit: string;
  label: string;
  action: IvrAction;
  agentId: string | null;
  transferE164: string | null;
}

/** Menu data for the voice process, read in one pass in the inbound transaction. */
export interface IvrMenu {
  id: string;
  name: string;
  language: SpokenLanguage;
  /** Headerless 8 kHz mono PCM16. Null until the operator uploads the announcement. */
  promptAudio: Buffer | null;
  timeoutMs: number;
  maxAttempts: number;
  onNoChoice: IvrNoChoice;
  /** Na ordem do teclado (`IVR_DIGITS`). */
  options: IvrOption[];
}

const keyOrder = (digit: string): number => {
  const at = IVR_DIGITS.indexOf(digit);
  return at === -1 ? IVR_DIGITS.length : at;
};

/** Options in keypad order. */
export function inKeyOrder<T extends { digit: string }>(options: readonly T[]): T[] {
  return [...options].sort((a, b) => keyOrder(a.digit) - keyOrder(b.digit));
}

/** Exit to a person: the first `transfer` option in keypad order. The menu requires one. */
export function personExitOf<T extends { digit: string; action: string }>(options: readonly T[]): T | undefined {
  return inKeyOrder(options).find((option) => option.action === "transfer");
}

/**
 * Reads menu and options within the transaction's organization, isolated by RLS. Returns `null`
 * when the menu does not exist in that organization.
 */
export async function loadIvrMenu(q: OrgQuery, menuId: string): Promise<IvrMenu | null> {
  const menu = await q.one<{
    id: string;
    name: string;
    language: string;
    prompt_audio: Buffer | null;
    timeout_ms: number;
    max_attempts: number;
    on_no_choice: IvrNoChoice;
  }>("select id, name, language, prompt_audio, timeout_ms, max_attempts, on_no_choice from ivr_menus where organization_id = $1 and id = $2", [q.organizationId, menuId]);
  if (!menu) return null;
  const options = await q.many<{ digit: string; label: string; action: IvrAction; agent_id: string | null; transfer_e164: string | null }>(
    "select digit, label, action, agent_id, transfer_e164 from ivr_options where organization_id = $1 and menu_id = $2",
    [q.organizationId, menuId],
  );
  return {
    id: menu.id,
    name: menu.name,
    language: spokenLanguageOf(menu.language),
    promptAudio: menu.prompt_audio,
    timeoutMs: menu.timeout_ms,
    maxAttempts: menu.max_attempts,
    onNoChoice: menu.on_no_choice,
    options: inKeyOrder(options.map((row) => ({ digit: row.digit, label: row.label, action: row.action, agentId: row.agent_id, transferE164: row.transfer_e164 }))),
  };
}
