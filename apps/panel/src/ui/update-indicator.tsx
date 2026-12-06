"use client";

import { ArrowCircleUp } from "@phosphor-icons/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import en from "../i18n/en/common";
import es from "../i18n/es/common";
import { fill } from "../i18n/locales";
import ptBR from "../i18n/pt-BR/common";
import { useDict } from "../i18n/provider";
import { useApi } from "./api";
import { updatePath, useInstallationAdmin, useMe } from "./me";
import { updateNotice, type UpdateStatus } from "./update-notice";

/** The server agent checks tags every 10 minutes. Polling sooner returns the same result. */
const REFRESH_MS = 600_000;

/**
 * The sidebar shows the running version and pending updates beside system status.
 *
 * Previously, only operators who knew the update page (now `/installation/update`, previously
 * `/settings/system`) could see "há versão nova". The sidebar makes it visible from every page.
 *
 * The server decides whether an update is available. `publishedReleases` compares the published and running
 * versions and caches the result for a few minutes so opening a page does not keep calling GitHub. An
 * installation built locally from an unpublished version shows its version without a link because the update
 * page will not replace an unpublished version.
 *
 * Only installation admins see the highlighted action because only they can update. Other roles see the
 * running version.
 *
 * Use `showVersion: false` in tight spaces like the mobile header to show only the update notice when
 * present.
 */
export function UpdateIndicator({ showVersion = true }: { showVersion?: boolean }) {
  const t = useDict(ptBR, en, es).shell;
  const pathname = usePathname();
  const canUpdate = useInstallationAdmin();
  const href = updatePath(useMe());
  const { data, reload } = useApi<UpdateStatus>("/system/update");
  useEffect(() => {
    const timer = setInterval(reload, REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);

  // If the route does not respond, leave the version corner blank instead of showing an unrelated error on
  // the current page.
  if (!data) return null;

  const notice = updateNotice(data, canUpdate, showVersion);
  if (!notice) return null;
  const { version, newer } = notice;
  const label = fill(newer ? t.updateAvailable : t.versionShort, { version });

  const className = `flex h-9 min-w-0 items-center gap-2 rounded-xs px-2 text-[0.87rem] ${newer ? "font-medium text-accent" : "text-muted"}`;
  const content = (
    <>
      {newer ? (
        <ArrowCircleUp size={16} weight="fill" className="shrink-0" aria-hidden />
      ) : (
        <span className="size-2 shrink-0 rounded-full bg-line-strong" aria-hidden />
      )}
      <span className="truncate">{label}</span>
    </>
  );
  // The update page is in the installation area. Show the version without a link to people who cannot
  // administer the installation because that page would return "não encontrado".
  if (href === null) {
    return (
      <span title={label} className={className}>
        {content}
      </span>
    );
  }
  return (
    <Link
      href={href}
      aria-current={pathname === href ? "page" : undefined}
      title={label}
      className={`${className} hover:bg-sunken hover:text-ink aria-[current=page]:bg-sunken aria-[current=page]:text-ink`}
    >
      {content}
    </Link>
  );
}
