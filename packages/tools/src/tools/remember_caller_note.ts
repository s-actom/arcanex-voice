import { CALLER_NOTE_MAX, saveCallerNote } from "@deskvoice/core";
import { z } from "zod";
import { defineTool } from "../define-tool";

/**
 * Saves a note about the person on the line for the team to see on the next call from the same
 * number (13/11 design, slice 3, decision 0020). The phone number comes from the call. Text lives
 * only in `caller_notes`, which is covered by memory retention, transcript retention, and deletion
 * at the data subject's request. The model result does not repeat the note.
 */
export default defineTool({
  name: "remember_caller_note",
  description:
    "Saves a short note for a future call from the same number. The team can see it on the call screen. Use only for information the caller shared that will matter next time, such as a preference for morning appointments or an order number. Use create_task for team actions. Do not store sensitive data such as passwords, card numbers or diagnoses.",
  inputSchema: z.object({
    text: z.string().trim().min(1).max(CALLER_NOTE_MAX).describe(`The note in one or two sentences, up to ${CALLER_NOTE_MAX} characters.`),
  }),
  // The note contains personal text about the caller. Store it only in `caller_notes` and keep it
  // out of the timeline's recorded arguments.
  personalTextArgs: true,
  // Disabled by default. A person must enable it in the agent settings (decision 0020, 1A).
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
