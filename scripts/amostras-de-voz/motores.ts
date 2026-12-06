import type { MotorDasAmostras } from "./amostras";

/**
 * Use the engine’s call default (`DEFAULT_MODEL`) by omitting `model` from `connect`. The name here
 * appears only in the manifest. `amostras.test.ts` fails if it no longer matches the engine
 * default.
 */
export const MOTORES: readonly MotorDasAmostras[] = [
  {
    id: "gemini-live",
    modelo: "gemini-3.8-live",
    variavelDaChave: "AMOSTRAS_GEMINI_API_KEY",
    carregar: async () => (await import("../../packages/voice-engine/src/engines/gemini-live")).default,
  },
  {
    id: "openai-realtime",
    modelo: "gpt-realtime-2.1",
    variavelDaChave: "AMOSTRAS_OPENAI_API_KEY",
    carregar: async () => (await import("../../packages/voice-engine/src/engines/openai-realtime")).default,
  },
];
