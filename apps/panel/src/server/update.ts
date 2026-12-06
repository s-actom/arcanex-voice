import { createHash, timingSafeEqual } from "node:crypto";
import { enqueueTask, withOrg, withSystem, type OrgQuery } from "@deskvoice/core";
import { z } from "zod";
import type { ServerDeps } from "./context";

/**
 * The containerized panel records an update request without accessing host Docker. The kit agent
 * (`install/agent.sh`) checks every minute, reports the installed version, and receives three booleans: an
 * update is requested, WhatsApp is wanted, and calling over WhatsApp is wanted. It receives no command,
 * version, image, or address.
 *
 * Updates affect the whole installation. Use `withSystem` because agent reports and stale request expiration
 * apply to all organizations.
 */

/** Expire a request that the agent never picked up. This indicates the agent is not checking in. */
export const PICKUP_MINUTES = 15;
/** Expire a request the agent accepted without completing it so another can be made. */
export const RUN_MINUTES = 30;
/** The agent checks in every minute. After this interval, the panel reports it as unresponsive. */
export const AGENT_SILENT_MINUTES = 5;

export const REQUEST_COLUMNS = `id, status, from_version as "fromVersion", target_version as "targetVersion", to_version as "toVersion", detail, output_kept as "outputKept",
  requested_at as "requestedAt", accepted_at as "acceptedAt", finished_at as "finishedAt"`;

export const WHATSAPP_SERVICE_STATES = ["absent", "running", "failed"] as const;
/** Reasons an optional service could not be enabled or disabled: image pull failed, service failed to start, or container failed to stop. */
export const WHATSAPP_SERVICE_REASONS = ["no_disk", "pull_failed", "start_failed", "remove_failed"] as const;
/** Status details that are not failures: installed with low memory, or removed with the image still on disk. */
export const WHATSAPP_SERVICE_WARNINGS = ["low_memory", "image_kept"] as const;
const megabytes = z.number().int().min(0).max(100_000_000);

/** Optional service report. Treat unknown codes as absent. */
const serviceReport = z
  .object({
    state: z.enum(WHATSAPP_SERVICE_STATES),
    reason: z.enum(WHATSAPP_SERVICE_REASONS).optional().catch(undefined),
    warning: z.enum(WHATSAPP_SERVICE_WARNINGS).optional().catch(undefined),
    // Numbers only. Disk space available and required when the service ran out of space.
    freeDiskMb: megabytes.optional().catch(undefined),
    neededDiskMb: megabytes.optional().catch(undefined),
  })
  .optional()
  .catch(undefined);

/**
 * Optional installation service (WhatsApp through QR Code, or calling through WhatsApp) as shown by the
 * panel. `absent` means not requested. `preparing` means requested and not started yet. `running` is active.
 * `failed` means the agent tried and failed. `removing` means no longer requested but still running.
 */
export type ServiceState = "absent" | "preparing" | "running" | "failed" | "removing";
export interface ServiceView {
  service: ServiceState;
  /** Só em `failed`: o código que o agente contou. */
  serviceReason: string | null;
  /** Status warning: `low_memory` means installed with low memory and `image_kept` means removed with the image still on disk. */
  serviceWarning: string | null;
  /** Only with `serviceReason: "no_disk"`. Space available and required, in MB. */
  disk: { freeMb: number; neededMb: number } | null;
  /** The server agent that installs and removes the service is responding, silent, or has never checked in. */
  agent: "responding" | "silent" | "never";
}
/** Service report columns in `update_agent_status`, for either `whatsapp` or `whatsapp_calls`. */
type ServiceColumn = "whatsapp" | "whatsapp_calls";

/** Combine the organization's desired service state with the agent's last report. */
export async function readServiceView(q: OrgQuery, column: ServiceColumn, wanted: boolean, now: Date): Promise<ServiceView> {
  // The agent's last report. Every organization in the installation reads the same row.
  const told = await q.one<{ lastSeenAt: Date; service: string | null; reason: string | null; warning: string | null; freeMb: number | null; neededMb: number | null }>(
    `select last_seen_at as "lastSeenAt", ${column}_service as service, ${column}_service_reason as reason, ${column}_service_warning as warning,
            ${column}_service_free_mb as "freeMb", ${column}_service_needed_mb as "neededMb" from update_agent_status`,
  );
  const service: ServiceState = wanted ? (told?.service === "running" ? "running" : told?.service === "failed" ? "failed" : "preparing") : told?.service === "running" ? "removing" : "absent";
  return {
    service,
    serviceReason: service === "failed" ? (told?.reason ?? null) : null,
    // Show warnings only in the relevant state: low memory while the service is running, or image retained
    // while it is stopped.
    serviceWarning: (service === "running" && told?.warning === "low_memory") || (service === "absent" && told?.warning === "image_kept") ? told.warning : null,
    disk: service === "failed" && told?.reason === "no_disk" && told.freeMb !== null && told.neededMb !== null ? { freeMb: told.freeMb, neededMb: told.neededMb } : null,
    agent: !told ? "never" : now.getTime() - told.lastSeenAt.getTime() > AGENT_SILENT_MINUTES * 60_000 ? "silent" : "responding",
  };
}

const DETAIL_MAX = 8000;
const short = (max: number) => z.string().transform((value) => value.slice(0, max));

/**
 * What the agent sends. It always reports from the version before the panel's because it runs the update and
 * reports the result to the newly updated panel. New fields must be optional, and existing meanings remain
 * stable. Truncate text instead of rejecting an oversized report that would otherwise be retried
 * indefinitely.
 */
export const agentReport = z.object({
  version: short(40),
  /** Version the server would update to now. Empty or absent means the server is already on the latest version it sees. */
  target: short(40).optional(),
  result: z
    .object({
      outcome: z.enum(["succeeded", "nothing_to_do", "rolled_back", "failed"]),
      toVersion: short(40).optional(),
      /** The agent saved full output on the server in deploy/agent/last-update.log. If absent, it did not save it. */
      outputKept: z.boolean().optional(),
      detail: z.string().default("").transform((value) => value.slice(-DETAIL_MAX)),
    })
    .optional(),
  lastFailure: z.object({ at: z.string(), detail: short(500) }).optional(),
  /**
   * Server state for WhatsApp using a closed set of codes. Absent means the agent predates support for the
   * service. Treat codes this panel does not know as absent so a WhatsApp report cannot cause the update
   * result to be rejected.
   */
  whatsapp: serviceReport,
  /** The same for calls over WhatsApp (WaCalls). Absent means the agent predates the service. */
  whatsappCalls: serviceReport,
});
export type AgentReport = z.output<typeof agentReport>;

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

/** Compare the agent secret in constant time. With no configured secret, reject every request. */
export function isAgent(request: Request, deps: ServerDeps): boolean {
  if (deps.agentToken === "") return false;
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  return timingSafeEqual(digest(given), digest(deps.agentToken));
}

export const STARTED = "The Arcanex Voice update has started. The system will be offline for a few minutes, and active calls will end. Installation administrators can check the result in Administer the installation → Update.";
export const FINISHED: Record<NonNullable<AgentReport["result"]>["outcome"] | "expired" | "superseded", (version: string) => string> = {
  succeeded: (version) => `Arcanex Voice has updated to version ${version}.`,
  nothing_to_do: () => "The server was already running the latest release. No update was needed.",
  rolled_back: () => "The update did not go through. Arcanex Voice is responding on the previous version. Installation administrators can check the reason in Administer the installation → Update.",
  failed: () => "The Arcanex Voice update failed. Some services may still be down. Installation administrators can check Administer the installation → Update and inspect the server.",
  superseded: () => "Arcanex Voice skipped the update because a newer release was published after the request and still needs approval. The installation is unchanged. Installation administrators can review the release notes and request the update in Administer the installation → Update.",
  expired: () => "The Arcanex Voice update request expired without a result. Installation administrators can review the details and request another update in Administer the installation → Update.",
};

interface Notice {
  body: string;
  /** Only update notices have a subject, which gives installation admins a link in the notification bell. */
  subject?: "installation_update";
}

const SERVICE_NOTICE: Record<"whatsapp" | "whatsappCalls", Record<(typeof WHATSAPP_SERVICE_STATES)[number], string>> = {
  whatsapp: {
    running: "The WhatsApp service is installed on this server. Connect a number in Settings → WhatsApp.",
    failed: "The server could not install or remove the WhatsApp service. It will try again in a few minutes. Check the reason in Settings → WhatsApp.",
    absent: "The WhatsApp service was removed from this server.",
  },
  whatsappCalls: {
    running: "WhatsApp calling is installed on this server. Connect a number in Phone line.",
    failed: "The server could not install or remove WhatsApp calling. It will try again in a few minutes. Check the reason in Phone line.",
    absent: "WhatsApp calling was removed from this server.",
  },
};
/** Where each service request is stored and the prefix of its agent report columns. */
const SERVICES = [
  { key: "whatsapp", table: "whatsapp_sessions", column: "whatsapp" },
  { key: "whatsappCalls", table: "whatsapp_call_sessions", column: "whatsapp_calls" },
] as const;

/** Expire stalled requests across organizations and return the notices to show in the panel. */
async function expireStale(q: OrgQuery, now: Date): Promise<Notice[]> {
  const minutesAgo = (minutes: number): Date => new Date(now.getTime() - minutes * 60_000);
  const expired = await q.exec(
    `update update_requests set status = 'expired', finished_at = $1
      where (status = 'requested' and requested_at < $2) or (status = 'running' and accepted_at < $3)`,
    [now, minutesAgo(PICKUP_MINUTES), minutesAgo(RUN_MINUTES)],
  );
  return expired > 0 ? [{ body: FINISHED.expired(""), subject: "installation_update" }] : [];
}

/** Notify every organization because updating the installation interrupts them all. */
async function leaveNotices(deps: ServerDeps, notices: Notice[]): Promise<void> {
  if (notices.length === 0) return;
  const now = deps.clock.now();
  const organizations = await withSystem(deps.db, (q) => q.many<{ id: string }>("select id from organizations"));
  for (const { id } of organizations) {
    await withOrg(deps.db, id, async (q) => {
      for (const { body, subject } of notices) {
        const row = await q.one<{ id: string }>(
          "insert into notifications (organization_id, channel, body, subject, created_at) values ($1, 'panel', $2, $3, $4) returning id",
          [id, body, subject ?? null, now],
        );
        if (row) await enqueueTask(q, { kind: "deliver_notification", payload: { notificationId: row.id }, runAt: now });
      }
    });
  }
}

/** For panel routes, make expired requests show as failures before reading or requesting an update. */
export async function expireStaleUpdates(deps: ServerDeps): Promise<void> {
  await leaveNotices(deps, await withSystem(deps.db, (q) => expireStale(q, deps.clock.now())));
}

/**
 * On an agent check-in, record the check-in, close the request with its reported outcome, and return whether
 * an update is waiting and which optional services are requested. Return only those three booleans. The
 * panel sends no command, version, image, or address. The agent determines the version from repository tags
 * and gets service images from its Compose file.
 */
export async function agentCheckIn(deps: ServerDeps, report: AgentReport): Promise<{ update: boolean; whatsapp: boolean; whatsappCalls: boolean }> {
  const now = deps.clock.now();
  const failureAt = report.lastFailure ? new Date(report.lastFailure.at) : null;
  const target = report.target || null;
  const outcome = await withSystem(deps.db, async (q) => {
    const notices: Notice[] = [];
    // Optional services belong to the installation and run if at least one organization requests them. These
    // are the last two booleans.
    const wanted = { whatsapp: false, whatsappCalls: false };
    const told: unknown[] = [];
    for (const { key, table, column } of SERVICES) {
      wanted[key] = (await q.one<{ wanted: boolean }>(`select exists (select 1 from ${table} where service_wanted) as wanted`))?.wanted ?? false;
      const before = await q.one<{ service: string | null }>(`select ${column}_service as service from update_agent_status limit 1`);
      const service = report[key]?.state ?? null;
      const reason = (service === "failed" && report[key]?.reason) || null;
      const noDisk = reason === "no_disk";
      // Notify only on changes. "fora" is relevant only to organizations that had the service running.
      if (service !== null && service !== (before?.service ?? null) && (service !== "absent" || before?.service === "running")) notices.push({ body: SERVICE_NOTICE[key][service] });
      told.push(service, reason, report[key]?.warning ?? null, noDisk ? (report[key]?.freeDiskMb ?? null) : null, noDisk ? (report[key]?.neededDiskMb ?? null) : null);
    }
    await q.exec(
      `insert into update_agent_status (organization_id, last_seen_at, announced_version, last_failure_at, last_failure_detail, target_version, whatsapp_service, whatsapp_service_reason,
                                        whatsapp_service_warning, whatsapp_service_free_mb, whatsapp_service_needed_mb, whatsapp_calls_service, whatsapp_calls_service_reason,
                                        whatsapp_calls_service_warning, whatsapp_calls_service_free_mb, whatsapp_calls_service_needed_mb)
       select id, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15 from organizations
       on conflict (organization_id) do update set last_seen_at = excluded.last_seen_at, announced_version = excluded.announced_version,
         target_version = excluded.target_version, whatsapp_service = excluded.whatsapp_service, whatsapp_service_reason = excluded.whatsapp_service_reason,
         whatsapp_service_warning = excluded.whatsapp_service_warning, whatsapp_service_free_mb = excluded.whatsapp_service_free_mb,
         whatsapp_service_needed_mb = excluded.whatsapp_service_needed_mb, whatsapp_calls_service = excluded.whatsapp_calls_service,
         whatsapp_calls_service_reason = excluded.whatsapp_calls_service_reason, whatsapp_calls_service_warning = excluded.whatsapp_calls_service_warning,
         whatsapp_calls_service_free_mb = excluded.whatsapp_calls_service_free_mb, whatsapp_calls_service_needed_mb = excluded.whatsapp_calls_service_needed_mb,
         last_failure_at = coalesce(excluded.last_failure_at, update_agent_status.last_failure_at),
         last_failure_detail = coalesce(excluded.last_failure_detail, update_agent_status.last_failure_detail)`,
      [now, report.version, failureAt && (Number.isNaN(failureAt.getTime()) ? now : failureAt), report.lastFailure?.detail ?? null, target, ...told],
    );

    if (report.result) {
      // The result belongs to the last request the agent accepted. If it already expired, use the actual
      // outcome so a late successful update does not stay "venceu".
      const closed = await q.exec(
        `update update_requests set status = $1, finished_at = $2, to_version = $3, detail = $4, output_kept = $5
          where id = (select id from update_requests where accepted_at is not null and status in ('running', 'expired') order by accepted_at desc limit 1)`,
        [report.result.outcome, now, report.result.toVersion ?? null, report.result.detail, report.result.outputKept ?? false],
      );
      if (closed > 0) notices.push({ body: FINISHED[report.result.outcome](report.result.toVersion ?? report.version), subject: "installation_update" });
    }

    notices.push(...(await expireStale(q, now)));
    // Compare in the panel so the agent still gets a boolean. The request stores the version the person
    // confirmed. If the server would update to a different version now, end the request here and return
    // "não". With no target, the server already reached it another way.
    const outdated = await q.many<{ status: "superseded" | "nothing_to_do" }>(
      `update update_requests set status = case when $2::text is null then 'nothing_to_do' else 'superseded' end, finished_at = $1
        where status = 'requested' and target_version is distinct from $2 returning status`,
      [now, target],
    );
    for (const { status } of outdated) notices.push({ body: FINISHED[status](""), subject: "installation_update" });
    const accepted = await q.exec("update update_requests set status = 'running', accepted_at = $1 where status = 'requested'", [now]);
    if (accepted > 0) notices.push({ body: STARTED, subject: "installation_update" });
    return { update: accepted > 0, ...wanted, notices };
  });
  // The agent has accepted the request. Failure to deliver a notice must not prevent the agent from
  // receiving its response.
  await leaveNotices(deps, outcome.notices).catch((error: unknown) => {
    process.stderr.write(`[panel] could not leave the update notice: ${error instanceof Error ? error.message : String(error)}\n`);
  });
  return { update: outcome.update, whatsapp: outcome.whatsapp, whatsappCalls: outcome.whatsappCalls };
}
