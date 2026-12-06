/**
 * Até quantos caracteres o modelo escreve nos campos de texto livre das ferramentas que avisam a
 * equipe, pedem aprovação, abrem pendência ou transferem. O texto vai ao banco, à linha do tempo e,
 * nos avisos, ao WhatsApp da equipe: sem teto, uma ligação enche tudo isso com um texto só.
 *
 * O excesso é recusado, nunca cortado: o modelo ouve o limite e reescreve mais curto. O registro dos
 * argumentos na linha do tempo (`tool_called`) também tem teto, `TOOL_CALLED_ARGS_MAX`.
 */
export const TEXT_MAX = {
  notifyMessage: 1000,
  approvalQuestion: 300,
  approvalContext: 1000,
  taskDetails: 2000,
  transferReason: 300,
  transferSummary: 2000,
  endCallReason: 300,
} as const;

/**
 * Até quantos caracteres do `JSON.stringify` dos argumentos o `tool_called` grava. Acima disso grava
 * só a marca `{ omitted: "too_long", chars }`, sem nenhum pedaço do texto, valha a ferramenta que for
 * (inclusive a que não existe ou não está ligada).
 *
 * A regra do número: fica acima do maior argumento válido das ferramentas em que todo campo de texto
 * tem limite, contado com o pior escape do JSON (`\uXXXX`, 6 caracteres por caractere de texto). Hoje
 * o maior é o do `transfer_to_human` ((300 + 2000) × 6, perto de 13.830). Os campos que seguem sem
 * limite de propósito (`call_webhook.name` e `payload`, `send_whatsapp.to`) viram a marca quando passam
 * dele.
 */
export const TOOL_CALLED_ARGS_MAX = 16000;

/** A recusa que o modelo ouve (dentro de "Argumentos inválidos para …" do `runTool`). */
export function tooLong(max: number): string {
  return `text is too long. The maximum is ${max} characters. Nothing was done or truncated. Summarize and try again`;
}
