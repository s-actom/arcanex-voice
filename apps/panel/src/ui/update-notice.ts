/** Fields from the `GET /system/update` response used by the sidebar. */
export interface UpdateStatus {
  running: { version: string; updatable: boolean };
  published: { ok: true; latest: string | null; newer: Array<{ version: string }> } | { ok: false };
}

/**
 * The sidebar shows a highlighted update, the unhighlighted running version, or nothing.
 *
 * Highlight only for users who can request the update (`canUpdate`, the same rule as the version page's
 * button). A "Atualização disponível" would invite other roles to perform an action they cannot take.
 */
export function updateNotice(status: UpdateStatus, canUpdate: boolean, showVersion: boolean): { version: string; newer: boolean } | null {
  const newer = canUpdate && status.running.updatable && status.published.ok && status.published.newer.length > 0;
  if (newer && status.published.ok && status.published.latest) return { version: status.published.latest, newer: true };
  return showVersion ? { version: status.running.version, newer: false } : null;
}
