// How the panel interprets and displays the per-call cost ceiling. Zero means "sem teto" in the voice
// session (`apps/voice/src/call-session.ts`), and less than half a cent rounds to zero. The hint explains
// that, and the warning calls out an entered value that leaves the agent uncapped (#610, 3.5).
import type { ReactNode } from "react";
import type ptBR from "../../../../i18n/en/agents";

/** Convert the form amount to cents using the same calculation as save, accepting a comma or period. */
export function costCeilingCents(text: string): number {
  return Math.round(Number(text.replace(",", ".")) * 100);
}

/** An entered amount that rounds to zero cents leaves the agent uncapped. */
export function costCeilingIsNone(text: string): boolean {
  return costCeilingCents(text) === 0;
}

/** The hint explains that zero means no ceiling. Highlight the warning when the entered amount produces that result. */
export function CostCeilingHint({ t, value }: { t: typeof ptBR; value: string }): ReactNode {
  return (
    <>
      {t.costCeilingHint}
      {costCeilingIsNone(value) ? <strong className="block font-bold text-ink">{t.costCeilingNone}</strong> : null}
    </>
  );
}
