"use client";

import { useEffect, useRef, type ReactNode } from "react";
import en from "../../../i18n/en/settings";
import es from "../../../i18n/es/settings";
import ptBR from "../../../i18n/pt-BR/settings";
import { useDict } from "../../../i18n/provider";

/** The agent's "Confiar no número" notice links to the anchor that opens the block. */
export const ADVANCED_ANCHOR = "avancado";

/**
 * "Avançado" uses a native `<details>` for technical options, closed by default. It opens on mount when the
 * URL contains `#avancado`. `open` is uncontrolled, so the user can close it.
 */
export function Advanced({ children }: { children: ReactNode }) {
  const t = useDict(ptBR, en, es);
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const details = ref.current;
    if (!details || window.location.hash !== `#${ADVANCED_ANCHOR}`) return;
    details.open = true;
    details.scrollIntoView({ block: "start" });
  }, []);
  return (
    <details ref={ref} id={ADVANCED_ANCHOR}>
      <summary className="cursor-pointer font-bold">{t.advanced}</summary>
      <div className="mt-4 grid gap-5">{children}</div>
    </details>
  );
}
