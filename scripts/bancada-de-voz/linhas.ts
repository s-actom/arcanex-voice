/**
 * The R12 design uses a narrowband and a wideband line. For narrowband, downsample the 16 kHz
 * phrase to 8 kHz with `resample` from `origin/main`, as in the bridge
 * (`apps/voice/src/transport.ts`). For the OpenAI engine’s service, also round-trip through μ-law.
 * If the service accepts only 16 kHz, upsample with the same `resample` (corrected in #161 to
 * prevent imaging), preserving telephone bandwidth. For wideband, use the original 16 kHz phrase
 * without the bridge.
 */
import { pcm16ToUlaw, resample, ulawToPcm16 } from "../../packages/voice-engine/src/resample";
import { TAXA_LARGA } from "./voz";

export type Linha = "estreita" | "larga";
export const LINHAS: readonly Linha[] = ["estreita", "larga"];

/**
 * The sample rate delivered to the service and whether it is processed through the OpenAI line’s
 * μ-law codec.
 */
export interface Entrega {
  taxaHz: 8000 | 16000;
  mulaw: boolean;
}

export const TAXA_DA_PONTE = 8000;

/**
 * Given the wideband phrase `pcm16_16k`, return the audio sent to the service at the delivery rate.
 */
export function passarPelaLinha(pcm16_16k: Buffer, linha: Linha, entrega: Entrega): Buffer {
  if (linha === "larga") {
    if (entrega.taxaHz !== TAXA_LARGA) throw new Error("wideband audio requires a service that accepts 16 kHz");
    return pcm16_16k;
  }
  let ponte = resample(pcm16_16k, TAXA_LARGA, TAXA_DA_PONTE);
  if (entrega.mulaw) ponte = ulawToPcm16(pcm16ToUlaw(ponte));
  return entrega.taxaHz === TAXA_DA_PONTE ? ponte : resample(ponte, TAXA_DA_PONTE, entrega.taxaHz);
}
