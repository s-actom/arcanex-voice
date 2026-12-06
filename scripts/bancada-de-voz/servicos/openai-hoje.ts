/**
 * Measure the OpenAI Realtime side-channel recognizer (`gpt-4o-mini-transcribe`) through
 * `packages/voice-engine/src/engines/openai-realtime.ts`. See the engine header for source and
 * verification limits. Use the engine’s pricing reference (developers.openai.com/api/docs/pricing,
 * November 12, 2026).
 *
 * Reserve US$ 0.10 per minute of audio sent for the cap, assuming audio input at US$ 32 per million
 * tokens and one model response at US$ 64 per million. Report the cost from provider `usage`.
 */
import { servicoDoMotor, type MotorDeHoje } from "./_motor-de-hoje";

export const OPENAI_DE_HOJE: MotorDeHoje = {
  id: "openai-hoje",
  rotulo: "OpenAI Realtime current engine (with gpt-4o-mini-transcribe)",
  carregar: async () => (await import("../../../packages/voice-engine/src/engines/openai-realtime")).default,
  modelo: "gpt-realtime-2.1 + gpt-4o-mini-transcribe (engine default)",
  variavelDaChave: "BANCADA_OPENAI_API_KEY",
  piorCasoUsdPorMinuto: 0.1,
  fontePreco: "engine pricing for openai-realtime (developers.openai.com/api/docs/pricing)",
  conferidoEm: "2026-11-12",
};

export default servicoDoMotor(OPENAI_DE_HOJE);
