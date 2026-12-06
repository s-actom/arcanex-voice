import { z } from "zod";

/**
 * O desfecho comercial de uma ligação, em vocabulário fechado.
 *
 * `unknown` não é falha: é a resposta honesta quando a conversa não sustenta uma afirmação sobre o
 * cliente. Um relatório que chuta "não tinha interesse" em cima de um "tudo bem, obrigado" é pior
 * do que um relatório que admite não saber.
 */
export const CALL_OUTCOMES = ["booked", "callback_requested", "message_taken", "not_interested", "info_only", "unknown"] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];

export interface OutcomeGuess {
  outcome: CallOutcome;
  /** 0 a 1, como o provedor declarou. */
  confidence: number;
  /** A fala que sustenta o palpite, copiada da conversa. Vazia em `unknown`. */
  evidence: string;
}

/** Abaixo disto o palpite não vale como afirmação sobre o cliente. */
export const OUTCOME_MIN_CONFIDENCE = 0.6;

export const UNKNOWN_OUTCOME: OutcomeGuess = { outcome: "unknown", confidence: 0, evidence: "" };

/** A forma exata que pedimos ao provedor — e a única que aceitamos de volta. */
export const outcomeGuess = z.object({
  outcome: z.enum(CALL_OUTCOMES),
  confidence: z.number().min(0).max(1),
  // O teto vai no pedido, mas o schema enviado não o impõe: uma citação mais longa é cortada, e não
  // derruba o palpite inteiro por um caractere.
  evidence: z.string().transform((evidence) => evidence.slice(0, 280)),
});

export const OUTCOME_GUESS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["outcome", "confidence", "evidence"],
  properties: {
    outcome: { type: "string", enum: CALL_OUTCOMES },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    evidence: { type: "string" },
  },
} as const;

/**
 * O mesmo pedido para o Google, sem `additionalProperties`: o `responseSchema` do Gemini aceita um
 * subconjunto de OpenAPI e recusa o campo. Mandar o schema do OpenAI para lá daria 400 em toda
 * ligação, e a classificação nunca aconteceria.
 */
export const OUTCOME_GUESS_SCHEMA_GOOGLE = {
  type: "object",
  required: ["outcome", "confidence", "evidence"],
  properties: {
    outcome: { type: "string", enum: CALL_OUTCOMES },
    confidence: { type: "number" },
    evidence: { type: "string" },
  },
} as const;

/** Lê o que o provedor devolveu sem confiar nele: fora da forma, `null`. */
export function readOutcomeGuess(raw: unknown): OutcomeGuess | null {
  const parsed = outcomeGuess.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Aplica o piso de confiança e a exigência de prova.
 *
 * Palpite fraco, ou sem a fala que o sustenta, não vira afirmação sobre o cliente: o desfecho é
 * rebaixado para `unknown`, mas guarda a confiança e a evidência que o provedor deu — é o que
 * permite, depois, medir se o classificador está bom ou só parece bom.
 */
export function settleOutcome(guess: OutcomeGuess): OutcomeGuess {
  if (guess.outcome === "unknown") return guess;
  if (guess.confidence < OUTCOME_MIN_CONFIDENCE || guess.evidence.trim() === "") {
    return { outcome: "unknown", confidence: guess.confidence, evidence: guess.evidence };
  }
  return guess;
}

/**
 * O pedido é o mesmo para todos os provedores: mesma tarefa, mesmas opções, mesma forma de
 * resposta. Quem muda é só o transporte.
 */
export function outcomePrompt(input: { transcript: string; tools: readonly string[] }): string {
  return [...outcomeInstructions(input), "", "Transcript:", input.transcript].join("\n");
}

/** As instruções do desfecho, sem a transcrição: o pedido completo (`analysisPrompt`) começa por elas. */
export function outcomeInstructions(input: { tools: readonly string[] }): string[] {
  const tools = input.tools.length > 0 ? input.tools.join(", ") : "none";
  return [
    "Read the call transcript and classify its business outcome.",
    "",
    "Choose one outcome:",
    "- booked: the caller scheduled an appointment or visit, or closed a deal.",
    "- callback_requested: the caller asked for a callback or said they would call back.",
    "- message_taken: the caller left a message so someone else could call back.",
    "- not_interested: the caller declined or asked not to be contacted again.",
    "- info_only: the caller asked for information and ended the call without booking.",
    "- unknown: the conversation does not support any of the other outcomes.",
    "",
    "Rules:",
    "- Use only what was said in the transcript. Do not invent details.",
    "- If you are unsure between two options, use unknown with low confidence.",
    `- Tools called during the call: ${tools}. A confirmed appointment supports booked. A failed tool call does not support it.`,
    "- In evidence, quote the caller's words supporting the outcome, up to 280 characters. Leave it empty for unknown.",
  ];
}
