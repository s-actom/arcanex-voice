import type { SimulatedScript } from "@deskvoice/voice-engine";

/** As ferramentas que o roteiro usa. A chamada simulada as habilita, seja qual for a lista do agente. */
export const DEMO_TOOLS = ["create_task", "notify_human", "request_approval", "transfer_to_human", "end_call"];

/**
 * A nota do agente vem desligada (registro 0020, 1A): o roteiro só a usa, e a simulada só a habilita,
 * quando o agente a tem marcada. Assim a simulada mostra a nota a quem a ligou, e não guarda dado novo
 * para quem não escolheu.
 */
export const DEMO_NOTE_TOOL = "remember_caller_note";
export const DEMO_NOTE = "Prefers Friday morning appointments.";

/** Quanto a aprovação da demonstração espera por alguém no painel antes de valer o padrão do operador (negar, se ele não mudou). */
export const DEMO_APPROVAL_TIMEOUT_SECONDS = 60;

/**
 * Roteiro da chamada simulada: uma ligação verossímil para um negócio local, que passa pelo que o
 * produto faz. O motor simulado não ouve nem decide: ele segue estes passos, e as ferramentas
 * rodam de verdade (o aviso chega ao painel, a aprovação espera a decisão de uma pessoa).
 *
 * Antes do primeiro passo o motor fala a abertura que a conversa montou: o aviso de gravação e,
 * se o agente tiver, a saudação dele.
 *
 * `greet`: fala a saudação do roteiro, depois do aviso; falso quando o agente já tem a dele.
 * `canTransfer`: o agente tem número de transferência; sem ele o roteiro termina em despedida.
 * `note`: o agente tem `remember_caller_note` marcada; o roteiro guarda uma nota sobre quem ligou.
 */
export function demoScript(options: { greet: boolean; canTransfer: boolean; note?: boolean }): SimulatedScript {
  return [
    ...(options.greet ? [{ say: "Good morning, this is Lia, the virtual receptionist at Clínica Bem Viver. How can I help?" }] : []),
    {
      expectUserAudio: 3000,
      text: "Good morning, this is Marina Duarte. I have a facial booked for Thursday at two and need to reschedule. Could I get a discount if I book the three-session package?",
    },
    { say: "Of course, Marina. I’ll ask reception to confirm a new time with you." },
    // A pendência vai para a lista do painel, com o dono configurado no agente.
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
