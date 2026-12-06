import type { SimulatedScript } from "@deskvoice/voice-engine";

/** The simulator enables the tools in the script regardless of the agent's tool list. */
export const DEMO_TOOLS = ["create_task", "notify_human", "request_approval", "transfer_to_human", "end_call"];

/**
 * Caller notes are off by default (record 0020, decision 1A). Offer and use the note tool in a
 * simulation only if the agent has it selected, so the operator sees the feature only by choice and
 * no note is saved otherwise.
 */
export const DEMO_NOTE_TOOL = "remember_caller_note";
export const DEMO_NOTE = "Prefers Friday morning appointments.";

/**
 * How long the demo waits for a dashboard decision before applying the operator's default, which is
 * denial unless changed.
 */
export const DEMO_APPROVAL_TIMEOUT_SECONDS = 60;

/**
 * Demonstration script for a typical local business call. The simulation follows the script without
 * speech recognition or model decisions, but runs the tools normally so the dashboard shows
 * notifications and approvals. The engine first plays the composed opening with the recording
 * notice and the agent's greeting if set. `greet` adds a scripted greeting after the notice only
 * when the agent has none. `canTransfer` means a transfer number exists; otherwise finish with a
 * farewell. `note` means `remember_caller_note` is enabled and the script records a caller note.
 */
export function demoScript(options: { greet: boolean; canTransfer: boolean; note?: boolean }): SimulatedScript {
  return [
    ...(options.greet ? [{ say: "Good morning, this is Lia, the virtual receptionist at Clínica Bem Viver. How can I help?" }] : []),
    {
      expectUserAudio: 3000,
      text: "Good morning, this is Marina Duarte. I have a facial booked for Thursday at two and need to reschedule. Could I get a discount if I book the three-session package?",
    },
    { say: "Of course, Marina. I’ll ask reception to confirm a new time with you." },
    // The follow-up appears in the dashboard assigned to the agent's configured owner.
    {
      toolCall: {
        name: "create_task",
        args: {
          title: "Confirm Marina Duarte’s new facial appointment",
          details: "She has a facial booked for Thursday at 2 p.m. and would prefer Friday morning. Call back to confirm the new time.",
        },
      },
    },
    ...(options.note ? [{ toolCall: { name: DEMO_NOTE_TOOL, args: { text: DEMO_NOTE } } }] : []),
    {
      toolCall: {
        name: "notify_human",
        args: {
          message: "Marina Duarte asked to move her Thursday 2 p.m. facial to Friday morning. Call her back to confirm the new time.",
          urgency: "normal",
        },
      },
    },
    { say: "I’ve let reception know you’d like to reschedule. I’ll need to check whether we can offer a discount on the package." },
    {
      toolCall: {
        name: "request_approval",
        args: {
          question: "May I offer 10% off the three-session facial package?",
          context: "Marina Duarte wants to book the three-session package today and asked for a discount. She is on the line waiting for an answer.",
          timeout_seconds: DEMO_APPROVAL_TIMEOUT_SECONDS,
        },
      },
    },
    { expectUserAudio: 1000 },
    { say: "Thanks for waiting, Marina. I have the decision, and reception will confirm the package details with you." },
    ...(options.canTransfer
      ? [
          { say: "One moment, please. I’ll transfer you to reception to confirm the time." },
          {
            toolCall: {
              name: "transfer_to_human",
              args: {
                reason: "The caller wants reception to confirm the new appointment and package.",
                summary: "Marina Duarte wants to move her Thursday 2 p.m. facial to Friday morning and book the three-session package. The 10% discount request was reviewed. See Approvals for the decision.",
              },
            },
          },
        ]
      : [
          { say: "Reception will call you back today to confirm the new time. Thanks for calling, Marina. Have a good day." },
          { toolCall: { name: "end_call", args: { reason: "The request was recorded and the caller said goodbye." } } },
        ]),
  ];
}
