import { CALLER_NOTE_MAX, saveCallerNote } from "@deskvoice/core";
import { z } from "zod";
import { defineTool } from "../define-tool";

/**
 * Guarda uma nota sobre quem está na linha, para a equipe ver na próxima ligação do mesmo número
 * (fatia 3 do desenho de 13/11, registro 0020). O telefone vem da chamada, nunca do modelo; o texto
 * mora só em `caller_notes`, onde o prazo da memória, o prazo de guarda e o apagamento a pedido do
 * titular o alcançam. O resultado devolvido ao modelo não repete a nota.
 */
export default defineTool({
  name: "remember_caller_note",
  description:
    "Saves a short note for a future call from the same number. The team can see it on the call screen. Use only for information the caller shared that will matter next time, such as a preference for morning appointments or an order number. Use create_task for team actions. Do not store sensitive data such as passwords, card numbers or diagnoses.",
  inputSchema: z.object({
    text: z.string().trim().min(1).max(CALLER_NOTE_MAX).describe(`The note in one or two sentences, up to ${CALLER_NOTE_MAX} characters.`),
  }),
  // A nota fala de quem ligou: fica só em `caller_notes`, e não nos argumentos gravados na linha do tempo.
  personalTextArgs: true,
  // Vem desligada: o agente só a tem quando alguém a marca na tela dele (registro 0020, 1A).
  offByDefault: true,
  async run(input, ctx) {
    const saved = await saveCallerNote(ctx.q, { callId: ctx.callId, text: input.text }, ctx.clock.now());
    switch (saved.status) {
      case "saved":
        return { ok: true, message: "The note was saved for future calls from this number. Continue without reading it aloud.", data: { noteId: saved.id } };
      case "no_number":
        return {
          ok: false,
          noEffect: true,
          message: "This call has no identified phone number, so nothing was saved. Continue without saying you saved a note.",
        };
      case "limit":
        return { ok: false, noEffect: true, message: "This call reached the note limit and the note was not saved. Continue without saying you saved it." };
      case "not_found":
        return { ok: false, noEffect: true, message: "The note could not be saved. Continue without saying you saved it." };
    }
  },
});
