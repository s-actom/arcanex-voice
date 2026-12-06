import type { AgentTestTurns } from "@deskvoice/core";
import type { SimulatedScript } from "@deskvoice/voice-engine";

/**
 * O teste da Lia que o `pnpm demo` roda depois da chamada (item 7, fatia 7a). A expectativa foi
 * escrita como um operador escreveria, a partir do pedido da cliente, e não copiada do roteiro:
 * ela confere só o que importa (a pendência fala da Marina e da sexta, a ligação termina com um
 * motivo), e o roteiro é livre no resto. Trocar a ferramenta ou o argumento no roteiro reprova.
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
 * O roteiro do motor simulado no teste: faz o papel do modelo. No motor simulado quem decide a
 * ferramenta é este roteiro, e não as instruções da Lia; com um motor real (fatia 7b), quem decide
 * é o modelo.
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
