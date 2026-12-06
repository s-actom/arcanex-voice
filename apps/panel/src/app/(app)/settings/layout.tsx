"use client";

import { ArrowLeft } from "@phosphor-icons/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import commonEn from "../../../i18n/en/common";
import commonEs from "../../../i18n/es/common";
import commonPtBR from "../../../i18n/pt-BR/common";
import brainsEn from "../../../i18n/en/brains";
import en from "../../../i18n/en/settings";
import brainsEs from "../../../i18n/es/brains";
import es from "../../../i18n/es/settings";
import brainsPtBR from "../../../i18n/pt-BR/brains";
import ptBR from "../../../i18n/pt-BR/settings";
import analystsEn from "../../../i18n/en/analysts";
import speechFilterEn from "../../../i18n/en/speech-filter";
import analystsEs from "../../../i18n/es/analysts";
import speechFilterEs from "../../../i18n/es/speech-filter";
import analystsPtBR from "../../../i18n/pt-BR/analysts";
import speechFilterPtBR from "../../../i18n/pt-BR/speech-filter";
import voiceEn from "../../../i18n/en/voice";
import voiceEs from "../../../i18n/es/voice";
import voicePtBR from "../../../i18n/pt-BR/voice";
import { useDict } from "../../../i18n/provider";
import { ReadOnlyNotice } from "../../../ui/errors";
import { PageHeader } from "../../../ui/kit";
import { LimitsNotice } from "./limits-notice";

// Settings pages and their names, which become headings (settings hub, part 4). The hub replaces the tab bar
// and provides a return path. It has a card for every page except "Sua conta", which lives in the account
// menu as "Minha conta".
const SECTIONS = [
  { href: "/settings/ai", key: "ai" },
  { href: "/settings/after-call", key: "afterCall" },
  { href: "/settings/brains", key: "brains" },
  { href: "/settings/voice", key: "voice" },
  { href: "/settings/speech-filter", key: "speechFilter" },
  { href: "/settings/analysts", key: "analysts" },
  { href: "/settings/calls", key: "calls" },
  { href: "/settings/whatsapp", key: "whatsapp" },
  { href: "/settings/integrations", key: "integrations" },
  { href: "/settings/privacy", key: "privacy" },
  { href: "/settings/account", key: "account" },
] as const;

const ACCOUNT = "/settings/account";

export default function SettingsLayout({ children }: { children: ReactNode }) {
  const t = useDict(ptBR, en, es);
  // The Brains section name lives in its own dictionary with the page.
  const brains = useDict(brainsPtBR, brainsEn, brainsEs);
  const speechFilter = useDict(speechFilterPtBR, speechFilterEn, speechFilterEs);
  const analysts = useDict(analystsPtBR, analystsEn, analystsEs);
  const voice = useDict(voicePtBR, voiceEn, voiceEs);
  // Use the linking card's name for "Depois da ligação" so both locations have the same wording.
  const sectionLabel = (key: (typeof SECTIONS)[number]["key"]): string => (key === "brains" ? brains.menu : key === "voice" ? voice.menu : key === "speechFilter" ? speechFilter.menu : key === "analysts" ? analysts.menu : key === "afterCall" ? t.hub.cards.outcome.title : t.sections[key]);
  const common = useDict(commonPtBR, commonEn, commonEs);
  const pathname = usePathname();
  const section = SECTIONS.find(({ href }) => pathname === href || pathname.startsWith(`${href}/`));
  return (
    <>
      {/* Show the Settings title and summary in the hub. On a child page, show a return link above its heading, which identifies the page now that the tab bar is gone. */}
      {section ? (
        <div className="grid gap-2">
          <Link href="/settings" className="inline-flex w-fit items-center gap-1.5 rounded-xs text-[0.93rem] text-muted underline-offset-4 hover:text-ink hover:underline">
            <ArrowLeft size={16} aria-hidden />
            {common.nav.settings}
          </Link>
          <PageHeader title={sectionLabel(section.key)} />
        </div>
      ) : (
        <PageHeader title={t.title} lead={t.lead} />
      )}
      {/* Any role can change its own contact details and password. Users without configuration access can only read other sections. */}
      {pathname === ACCOUNT ? null : <ReadOnlyNotice />}
      {/* Show organization limits set by installation administrators when any exist. */}
      {pathname === ACCOUNT ? null : <LimitsNotice />}
      {children}
    </>
  );
}
