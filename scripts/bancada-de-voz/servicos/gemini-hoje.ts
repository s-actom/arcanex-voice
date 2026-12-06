/**
 * Measure the Gemini Live side-channel recognizer (`inputAudioTranscription`) through
 * `packages/voice-engine/src/engines/gemini-live.ts`. See the engine header for sources and
 * verification limits. Use the engine’s pricing reference (ai.google.dev/gemini-api/docs/pricing,
 * November 10, 2026).
 *
 * Reserve US$ 0.03 per minute of audio sent for the cap, covering input and one model response at
 * the engine’s rate. Report the cost from provider `usage`.
 */
import { servicoDoMotor, type MotorDeHoje } from "./_motor-de-hoje";

export const GEMINI_DE_HOJE: MotorDeHoje = {
  id: "gemini-hoje",
  rotulo: "Gemini Live current engine (inputAudioTranscription)",
  carregar: async () => (await import("../../../packages/voice-engine/src/engines/gemini-live")).default,
  modelo: "gemini-3.8-live (engine default)",
  variavelDaChave: "BANCADA_GEMINI_API_KEY",
  piorCasoUsdPorMinuto: 0.03,
  fontePreco: "engine pricing for gemini-live (ai.google.dev/gemini-api/docs/pricing)",
  conferidoEm: "2026-11-10",
};

export default servicoDoMotor(GEMINI_DE_HOJE);
