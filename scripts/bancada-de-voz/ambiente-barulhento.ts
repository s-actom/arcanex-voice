/**
 * Compare current providers in noisy conditions (DESA-24 design slice 5), using `normal` and `noisy`
 * with and without the silence guard. Run outside CI and the product. See this directory’s README
 * for usage and limits.
 *
 *   pnpm exec tsx scripts/bancada-de-voz/ambiente-barulhento.ts --teto-usd 0 \
 *     [--motores openai-hoje,gemini-hoje] [--frases 1] [--niveis 15,5,0] [--partes resposta,interrupcao,longa]
 *
 * `barulho-no-provedor.ts` implements the cap, silence guard, three measurements, and report table.
 * Those tests need no network. This entry point wires in `servicos/` engines, audio from
 * `plano-do-barulho.ts` (Piper and noise), and the system clock.
 *
 * Skip an engine without `BANCADA_OPENAI_API_KEY` or `BANCADA_GEMINI_API_KEY`. If no engine can run,
 * Piper is never called.
 */
import { realSchedule } from "../../apps/voice/src/transport";
import { bancadaContraOProvedor } from "./barulho-no-provedor";
import { montarPlano } from "./plano-do-barulho";
import { semAsChaves } from "./rodada";
import { GEMINI_DE_HOJE } from "./servicos/gemini-hoje";
import { OPENAI_DE_HOJE } from "./servicos/openai-hoje";
import { relogioDoSistema } from "./tempo-real";

bancadaContraOProvedor(process.argv.slice(2), {
  motores: [OPENAI_DE_HOJE, GEMINI_DE_HOJE],
  montarPlano,
  relogio: { ...relogioDoSistema, agendar: realSchedule },
  hoje: () => new Date().toISOString().slice(0, 10),
  saida: (linha) => void process.stdout.write(`${linha}\n`),
  progresso: (texto) => void process.stderr.write(`${texto}\n`),
}).catch((erro: unknown) => {
  process.stderr.write(`${semAsChaves(erro instanceof Error ? (erro.stack ?? erro.message) : String(erro))}\n`);
  process.exit(1);
});
