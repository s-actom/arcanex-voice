"use client";

import { BRAND_NAME, BrandMark } from "./brand";
import { Buildings, SignOut } from "@phosphor-icons/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import en from "../i18n/en/common";
import es from "../i18n/es/common";
import { fill } from "../i18n/locales";
import ptBR from "../i18n/pt-BR/common";
import { useDict } from "../i18n/provider";
import { api, useApi } from "./api";
import { Button, Notice, PageHeader, Panel } from "./kit";
import { MeContext, type Membership } from "./me";
import { LocaleSelect } from "./shell";
import type { Me } from "./types";

/**
 * Panel for an organization that is suspended (section 3.3 of the R8 design). Users with only this
 * membership see the name and reason. Those with other memberships can switch. Installation admins can still
 * enter the installation area to reactivate it.
 *
 * Skip `Shell`. Navigation, notifications, approvals, and health belong to the organization, and API returns
 * 409 `organization_suspended` for them.
 */
export function SuspendedShell({ me, organization, children }: { me: Me; organization: { name: string; reason: string | null }; children: ReactNode }) {
  const t = useDict(ptBR, en, es);
  const pathname = usePathname();
  const onInstallation = me.installationAdmin === true && (pathname === "/installation" || pathname.startsWith("/installation/"));
  const { data } = useApi<Membership[]>("/auth/organizations");
  const others = (data ?? []).filter((membership) => !membership.current);
  const [busy, setBusy] = useState(false);

  return (
    <MeContext.Provider value={me}>
      <div className="min-h-dvh">
        <header className="flex items-center gap-2 border-b border-line bg-surface px-4 py-3 lg:px-10">
          <span className="mr-auto flex items-center gap-2 text-[1.13rem] font-bold tracking-[-0.01em]">
            <BrandMark size={24} />
            {BRAND_NAME}
          </span>
          <LocaleSelect />
          <button
            type="button"
            aria-label={t.actions.signOut}
            title={t.actions.signOut}
            className="grid size-8 cursor-pointer place-items-center rounded-xs text-muted hover:bg-sunken hover:text-ink"
            onClick={() => void api("/auth/logout", { method: "POST" }).finally(() => window.location.assign("/login"))}
          >
            <SignOut size={18} weight="duotone" aria-hidden />
          </button>
        </header>
        <main className="rise mx-auto grid max-w-[1160px] gap-8 px-4 py-6 lg:px-10 lg:py-10">
          {onInstallation ? (
            <>
              <Notice tone="warn">{fill(t.suspended.lead, { name: organization.name })}</Notice>
              {children}
            </>
          ) : (
            <>
            <PageHeader title={t.suspended.title} lead={fill(t.suspended.lead, { name: organization.name })} />
            <Panel>
              <div className="grid gap-4">
                <div className="grid gap-1">
                  <p className="font-bold">{t.suspended.reason}</p>
                  <p className="whitespace-pre-line">{organization.reason ?? t.suspended.noReason}</p>
                </div>
                {others.length > 0 ? (
                  <div className="grid gap-2">
                    <p>{t.suspended.others}</p>
                    <div className="flex flex-wrap gap-2">
                      {others.map((membership) => (
                        <Button
                          key={membership.organizationId}
                          busy={busy}
                          onClick={() => {
                            setBusy(true);
                            void api("/auth/switch", { body: { organizationId: membership.organizationId } }).then(
                              () => window.location.assign("/calls"),
                              () => window.location.reload(),
                            );
                          }}
                        >
                          {fill(t.suspended.open, { name: membership.organizationName })}
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {me.installationAdmin ? (
                  <Link href="/installation" className="flex items-center gap-2 font-bold text-accent-strong underline underline-offset-4">
                    <Buildings size={18} weight="duotone" aria-hidden />
                    {t.suspended.installation}
                  </Link>
                ) : null}
              </div>
            </Panel>
            </>
          )}
        </main>
      </div>
    </MeContext.Provider>
  );
}
