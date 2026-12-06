import { spokenLanguageOf, type SpokenLanguage } from "./spoken-language";

// The panel also imports this file (`@deskvoice/core/drop-follow-up`), so it has no database
// dependency.

/**
 * Maximum length of a WhatsApp follow-up message to the caller (`agents.drop_follow_up_message`).
 * The database enforces the same limit.
 */
export const DROP_FOLLOW_UP_MESSAGE_MAX = 300;

/**
 * Per-organization message limits protect the number (design section 3.3): at most 3 messages to
 * callers per rolling 60 minutes and 20 per rolling 24 hours. Limits are fixed. The review checks
 * them and the panel shows the same values.
 */
export const CALLER_MESSAGE_ORG_PER_HOUR = 3;
export const CALLER_MESSAGE_ORG_PER_DAY = 20;

/**
 * Default WhatsApp text for a dropped call when the agent has no custom text
 * (`agents.drop_follow_up_message` is null). 2026-11-16-follow-up-da-ligacao-que-caiu design,
 * section 3.5. The system substitutes only the operator's organization name (`organizations.name`)
 * to identify the sender. No conversation data goes to a number that could have been spoofed or
 * belong to someone else answering a landline. An agent's custom text has no substitution. Review
 * selects the answering agent's language via `spokenLanguageOf`, as for other fixed messages. The
 * panel shows the same text.
 */
export const DROP_FOLLOW_UP_DEFAULT_MESSAGE: Record<SpokenLanguage, (organization: string) => string> = {
  "pt-BR": (organization) => `Olá, aqui é ${organization}. Sua ligação para nós caiu antes de terminarmos. Se ainda precisar, ligue de novo neste número.`,
  en: (organization) => `Hello, this is ${organization}. Your call to us dropped before we finished. If you still need anything, please call this number again.`,
  es: (organization) => `Hola, le escribe ${organization}. Su llamada con nosotros se cortó antes de terminar. Si todavía lo necesita, vuelva a llamar a este número.`,
};

/**
 * Default message in the agent's language (`agents.language`, free text such as `en-US`), with the
 * organization name.
 */
export const dropFollowUpDefaultMessage = (agentLanguage: unknown, organization: string): string => DROP_FOLLOW_UP_DEFAULT_MESSAGE[spokenLanguageOf(agentLanguage)](organization);

/**
 * Callback mode (`call_back`, 2026-11-16-follow-up-da-ligacao-que-caiu design, section 3.6,
 * decision on 18/11, DESA-121, request 1 = A). Make 1 attempt 30 minutes after the call ends if
 * that falls inside the outbound calling window. Do not defer to the next window. These values are
 * fixed in code. The cap is 3 (`CALL_BACK_MAX_ATTEMPTS`) and the interval is always at least 30
 * minutes. A test enforces both and the database enforces the same cap on `call_backs.attempt`.
 */
export const CALL_BACK_ATTEMPTS = 1;
export const CALL_BACK_INTERVAL_MINUTES = 30;
export const CALL_BACK_MAX_ATTEMPTS = 3;
export const CALL_BACK_MIN_INTERVAL_MINUTES = 30;
/**
 * A `due` callback that the voice process has not dialed within 1 hour, for example if the service
 * stopped, becomes `expired` without dialing.
 */
export const CALL_BACK_EXPIRE_AFTER_MINUTES = 60;

/**
 * Fixed instruction added when a call is a callback (`calls.call_back_of` is non-null), using the
 * agent's language (`spokenLanguageOf`). It passes nothing from the earlier conversation.
 */
export const CALL_BACK_INSTRUCTION: Record<SpokenLanguage, string> = {
  "pt-BR": "Esta é uma ligação de retorno: uma ligação deste número para cá caiu antes de terminar. Apresente-se, diga que está retornando e pergunte se a pessoa ainda precisa de ajuda.",
  en: "This is a return call: a call from this number to us dropped before it ended. Introduce yourself, say that you are calling back, and ask whether the person still needs help.",
  es: "Esta es una llamada de retorno: una llamada de este número hacia nosotros se cortó antes de terminar. Preséntese, diga que está devolviendo la llamada y pregunte si la persona todavía necesita ayuda.",
};

/** Callback instruction in the agent's language (`agents.language`, free text such as `en-US`). */
export const callBackInstruction = (agentLanguage: unknown): string => CALL_BACK_INSTRUCTION[spokenLanguageOf(agentLanguage)];
