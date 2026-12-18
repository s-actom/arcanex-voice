/**
 * Central word normalization rules for the benchmark. Each result names the rule it used
 * (`REGRA_DE_NORMALIZACAO`). Change the rule identifier when changing its behavior.
 *
 * For word error rate (WER), apply these steps to the reference and the transcript:
 *   1. Lowercase the text and retain accents and cedillas. “mendonça” and “mendonca” are different.
 *   2. Replace punctuation with spaces. Remove thousands separators (“10.348”) and time separators
 *      (“3:15”, “3h15”) between digits instead.
 *   3. Replace number words with digits. For instance, “dez mil trezentos e quarenta e oito” becomes
 *      “10348”. Convert “um” and “uma” in both the reference and the transcript as well.
 *   4. Merge adjacent digits, including those separated only by “e”. This equates “quatro sete dois”,
 *      “472”, and “quatrocentos e setenta e dois”. Both “três e quinze” and “3:15” become “315”. It
 *      matches words with digits without guessing how the speaker grouped them.
 *
 * Names require exact matching in `termoExato`, including case, accents, cedillas, and word
 * boundaries. “Mendonca” is wrong. As the design specifies, only the manifest’s `numeros` entries
 * use normalized comparisons.
 */

export const REGRA_DE_NORMALIZACAO = "pt-br-v1";

const UNIDADES: Record<string, number> = {
  zero: 0, um: 1, uma: 1, dois: 2, duas: 2, três: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9,
  dez: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16, dezessete: 17,
  dezoito: 18, dezenove: 19,
};
const DEZENAS: Record<string, number> = { vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80, noventa: 90 };
const CENTENAS: Record<string, number> = {
  cem: 100, cento: 100, duzentos: 200, duzentas: 200, trezentos: 300, trezentas: 300, quatrocentos: 400, quatrocentas: 400,
  quinhentos: 500, quinhentas: 500, seiscentos: 600, seiscentas: 600, setecentos: 700, setecentas: 700,
  oitocentos: 800, oitocentas: 800, novecentos: 900, novecentas: 900,
};

/** Magnitude of a word in a three-digit group: 3 hundreds, 2 tens, 1 units. */
function ordem(palavra: string): number {
  if (palavra in CENTENAS) return 3;
  if (palavra in DEZENAS) return 2;
  if (palavra in UNIDADES) return (UNIDADES[palavra] ?? 0) >= 10 ? 2 : 1;
  return 0;
}

function valor(palavra: string): number {
  return CENTENAS[palavra] ?? DEZENAS[palavra] ?? UNIDADES[palavra] ?? 0;
}

/**
 * Read a spelled-out number from `inicio`. Return its value and word count, or nothing if no number
 * starts there. The Portuguese conjunction “e” continues the number only before a smaller
 * magnitude, as in “cento e dois” or “mil e vinte”. In “três e quinze”, stop at “três”.
 */
function lerExtenso(palavras: readonly string[], inicio: number): { valor: number; usadas: number } | null {
  let total = 0;
  let grupo = 0;
  let ultimaOrdem = 4; // Before reading a word, accept any magnitude.
  let i = inicio;
  let lidas = 0;
  while (i < palavras.length) {
    const palavra = palavras[i] ?? "";
    if (palavra === "mil" && (grupo > 0 || lidas === 0)) {
      total += (grupo || 1) * 1000;
      grupo = 0;
      ultimaOrdem = 4;
      i++;
      lidas = i - inicio;
      continue;
    }
    if (palavra === "e" && lidas > 0) {
      const proxima = palavras[i + 1] ?? "";
      const o = ordem(proxima);
      if (o > 0 && o < ultimaOrdem) {
        i++;
        continue;
      }
      break;
    }
    const o = ordem(palavra);
    if (o === 0 || o >= ultimaOrdem) break;
    // Numbers can follow “e” or another number directly, as in “vinte e um” or colloquial “cento
    // vinte”. Without “e”, continue only when the magnitude drops. “Quatro sete” is two numbers.
    grupo += valor(palavra);
    ultimaOrdem = o;
    i++;
    lidas = i - inicio;
  }
  if (lidas === 0) return null;
  return { valor: total + grupo, usadas: lidas };
}

/** Normalized words in order, as compared by WER. */
export function normalizar(texto: string): string[] {
  const limpo = texto
    .toLowerCase()
    .normalize("NFC")
    .replace(/(\d)[.:h](?=\d)/g, "$1") // 10.348, 3:15, 3h15
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const palavras = limpo.length > 0 ? limpo.split(/\s+/) : [];

  const comNumeros: string[] = [];
  for (let i = 0; i < palavras.length; ) {
    const lido = lerExtenso(palavras, i);
    if (lido) {
      comNumeros.push(String(lido.valor));
      i += lido.usadas;
    } else {
      comNumeros.push(palavras[i] ?? "");
      i++;
    }
  }

  // Join adjacent digits, including when separated only by “e”.
  const saida: string[] = [];
  for (let i = 0; i < comNumeros.length; i++) {
    const palavra = comNumeros[i] ?? "";
    const anterior = saida[saida.length - 1];
    const ehNumero = /^\d+$/.test(palavra);
    if (ehNumero && anterior !== undefined && /^\d+$/.test(anterior)) {
      saida[saida.length - 1] = anterior + palavra;
      continue;
    }
    if (palavra === "e" && anterior !== undefined && /^\d+$/.test(anterior) && /^\d+$/.test(comNumeros[i + 1] ?? "")) continue;
    saida.push(palavra);
  }
  return saida;
}

/** Require an exact term match with case, accents, and cedillas, bounded by word boundaries. */
export function termoExato(transcricao: string, termo: string): boolean {
  const escapado = termo.normalize("NFC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapado}(?![\\p{L}\\p{N}])`, "u").test(transcricao.normalize("NFC"));
}

/** Match the number in the normalized transcript whether it appeared in words or digits. */
export function numeroPresente(transcricao: string, numero: string): boolean {
  const alvo = normalizar(numero).join(" ");
  return ` ${normalizar(transcricao).join(" ")} `.includes(` ${alvo} `);
}
