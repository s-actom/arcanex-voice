import type { AgentTestTurns } from "@deskvoice/core";
import type { SimulatedScript } from "@deskvoice/voice-engine";

/**
 * Lia's agent test, run by `pnpm demo` after the call (item 7, slice 7a). Its operator-style
 * expectations come from the caller's request. Check that the follow-up concerns Marina and Friday
 * and that the call ends with a reason. Other parts of the script are free to vary. Changing a
 * checked tool or argument fails the test.
 */
export const LIA_TEST_NAME = "Marina’s reschedule request";

export const LIA_TEST_TURNS: AgentTestTurns = [
  {
    user: "Good morning, this is Marina Duarte. I need to reschedule my Thursday facial at two. Friday morning would be better.",
    expect: {
      tools: [
        {
          tool: "create_task",
          args: { title: { contains: "marina" }, details: { contains: "friday" } },
          result: { ok: true, message: "A follow-up task was opened for reception." },
        },
      ],
      forbid: ["transfer_to_human"],
      says: ["reception"],
    },
  },
  {
    user: "That was all, thanks.",
    expect: {
      tools: [{ tool: "end_call", args: { reason: { present: true } }, result: { ok: true, message: "The call will end." } }],
      saysNot: ["discount"],
    },
  },
];

/**
 * The simulated engine script stands in for a model during the test. It chooses the tool
 * independently of Lia's instructions. With a real engine (slice 7b), the model makes that choice.
 */
export function liaTestScript(): SimulatedScript {
  return [
    { expectUserAudio: 1000 },
    { say: "Of course, Marina. I’ll ask reception to confirm a new time with you." },
    {
      toolCall: {
        name: "create_task",
        args: {
          title: "Confirm Marina Duarte’s new facial appointment",
          details: "She has a facial booked for Thursday at 2 p.m. and would prefer Friday morning. Call back to confirm the new time.",
        },
      },
    },
    { say: "Reception has the request and will call you to confirm." },
    { expectUserAudio: 1000 },
    { say: "Thanks for calling, Marina. Have a good day." },
    { toolCall: { name: "end_call", args: { reason: "The request was recorded and the caller said goodbye." } } },
  ];
}
