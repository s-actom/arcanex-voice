import { randomUUID } from "node:crypto";
import {
  DEFAULT_SPOKEN_LANGUAGE,
  organizationGone,
  organizationSuspended,
  recordCallToDeletedOrganization,
  recordEvent,
  SPEND_CAP_REACHED,
  spendCapReached,
  spokenLanguageOf,
  toE164,
  withOrg,
  type Clock,
  type Db,
} from "@deskvoice/core";
import type { PeerConfig } from "werift";
import { startCallSession, type CallSession, type CallSessionDeps } from "./call-session";
import { inboundLimitReached, limitNoticedLately, SPEND_CAP_NOTICE } from "./inbound";
import { messageOf, type Logger } from "./log";
import { panelNotice } from "./panel-notice";
import type { Schedule } from "./transport";
import { playUnavailable, type UnavailableJob } from "./unavailable";
import {
  WacallsError,
  isPaired,
  listenWacalls,
  organizationOfSession,
  phoneOfJid,
  wacallsAcceptCall,
  wacallsAttachPeer,
  wacallsEndCall,
  wacallsCreateSession,
  wacallsDeleteSession,
  wacallsListSessions,
  wacallsLogoutSession,
  wacallsSessionName,
  type WacallsEvent,
  type WacallsEvents,
  type WacallsOptions,
  type WacallsSession,
} from "./wacalls-client";
import { openWhatsAppTransport, type CallerAudio, type WhatsAppTransport } from "./whatsapp-transport";

/**
 * Voice-side WhatsApp operations pair by QR Code, report status, disconnect, and answer incoming
 * calls. Pairing itself does not write to the database. The voice process passes current WaCalls
 * status to the dashboard, which compares it with saved status and notifies the operator like it
 * does for WAHA. QR Code only arrives through SSE, so keep it in memory by WaCalls session and
 * expose it through the internal API. An incoming call creates a `calls` row like a carrier call.
 */
export type WhatsAppCallsStatus = "starting" | "qr" | "connected" | "logged_out";
export interface WhatsAppCallsState {
  /** `null` means the organization has no WaCalls session. */
  session: { id: string; status: WhatsAppCallsStatus; qr: string | null; phone: string | null } | null;
}
export type WhatsAppCallsRefusal = { code: "wacalls_not_configured" | "wacalls_unreachable" | "wacalls_refused"; message: string };

export interface WhatsAppCallsHandlers {
  state(input: { organizationId: string }): Promise<WhatsAppCallsState | WhatsAppCallsRefusal>;
  connect(input: { organizationId: string }): Promise<WhatsAppCallsState | WhatsAppCallsRefusal>;
  disconnect(input: { organizationId: string }): Promise<WhatsAppCallsState | WhatsAppCallsRefusal>;
}

/**
 * Maximum wait for the SSE connection in `connect` before creating a session, so the first QR Code
 * is not lost.
 */
const READY_WAIT_MS = 3000;

interface Pairing {
  qr: string | null;
  /**
   * WaCalls returned `logged_out` because the code expired before scanning or the device was
   * unpaired.
   */
  ended: boolean;
}

/** Incoming call dependencies. Without them, as in pairing tests, the process answers no calls. */
export interface WhatsAppAnswerDeps {
  db: Db;
  clock: Clock;
  /** Monotonic clock in milliseconds for audio pacing. */
  now: () => number;
  session: CallSessionDeps;
  /** Tracks each active conversation so process shutdown can end it. */
  onSession(session: CallSession): void;
  /** Test only: the fake WebRTC peer listens on loopback. */
  peerConfig?: Partial<PeerConfig>;
}

export interface WhatsAppCalls extends WhatsAppCallsHandlers {
  /** Begins listening to WaCalls at startup when any organization enabled the service. */
  listen(): void;
  close(): void;
}

export function createWhatsAppCalls(options: WacallsOptions, deps: { schedule: Schedule; log: Logger; answer?: WhatsAppAnswerDeps }): WhatsAppCalls {
  const answering = deps.answer ? createAnswering(options, deps.answer, deps.schedule, deps.log) : null;
  // Track QR Code state by WaCalls session ID. One SSE stream serves the installation, but lookup
  // uses the session name with the requesting organization's ID.
  const pairing = new Map<string, Pairing>();
  let events: WacallsEvents | null = null;

  // Start SSE when WhatsApp calling is in use. An idle installation without the service should not
  // log a failed connection every 30 seconds.
  const listening = (): WacallsEvents => {
    events ??= listenWacalls(
      options,
      (event) => {
        if (event.type !== "auth-state") return answering?.onEvent(event);
        if (event.paired) pairing.delete(event.sessionId);
        else if (event.state === "logged_out") pairing.set(event.sessionId, { qr: null, ended: true });
        else if (event.qr) pairing.set(event.sessionId, { qr: event.qr, ended: false });
      },
      deps,
    );
    return events;
  };

  const ours = async (organizationId: string): Promise<WacallsSession[]> => {
    const name = wacallsSessionName(organizationId);
    return (await wacallsListSessions(options)).filter((session) => session.name === name);
  };

  function stateOf(sessions: WacallsSession[]): WhatsAppCallsState {
    const session = sessions.find(isPaired) ?? sessions.at(-1);
    if (!session) return { session: null };
    if (isPaired(session)) return { session: { id: session.id, status: "connected", qr: null, phone: phoneOfJid(session.jid) } };
    const known = pairing.get(session.id);
    if (session.state === "logged_out" || known?.ended) return { session: { id: session.id, status: "logged_out", qr: null, phone: null } };
    return { session: { id: session.id, status: known?.qr ? "qr" : "starting", qr: known?.qr ?? null, phone: null } };
  }

  /** Map WaCalls failures to a refusal the dashboard can translate. Unexpected errors propagate. */
  async function guarded(run: () => Promise<WhatsAppCallsState>): Promise<WhatsAppCallsState | WhatsAppCallsRefusal> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof WacallsError)) throw error;
      if (error.code === "not_configured") return { code: "wacalls_not_configured", message: error.message };
      if (error.code === "unreachable" || error.code === "timeout") return { code: "wacalls_unreachable", message: error.message };
      deps.log("error", "wacalls refused a request", { code: error.code, error: error.message });
      return { code: "wacalls_refused", message: error.message };
    }
  }

  return {
    state: ({ organizationId }) =>
      guarded(async () => {
        const sessions = await ours(organizationId);
        // For pairing across a voice process restart, the code still arrives only over SSE.
        if (sessions.length > 0) listening();
        return stateOf(sessions);
      }),

    connect: ({ organizationId }) =>
      guarded(async () => {
        const current = await ours(organizationId);
        if (current.some(isPaired)) return stateOf(current);
        const ready = listening().ready();
        await new Promise<void>((resolve) => {
          const cancel = deps.schedule(resolve, READY_WAIT_MS);
          void ready.then(() => {
            cancel();
            resolve();
          });
        });
        // Delete and recreate a session that never paired, such as a prior attempt with an expired
        // code.
        for (const stale of current) {
          await wacallsDeleteSession(options, stale.id);
          pairing.delete(stale.id);
        }
        await wacallsCreateSession(options, wacallsSessionName(organizationId));
        return stateOf(await ours(organizationId));
      }),

    disconnect: ({ organizationId }) =>
      guarded(async () => {
        for (const session of await ours(organizationId)) {
          // Follow the DeskcommCRM order. Log out while the session is paired to unlink the device
          // on the phone.
          if (isPaired(session)) await wacallsLogoutSession(options, session.id);
          await wacallsDeleteSession(options, session.id);
          pairing.delete(session.id);
        }
        return { session: null };
      }),

    listen() {
      if (options.token) listening();
    },

    close() {
      events?.stop();
    },
  };
}

type Refusal = "no_agent" | "agent_disabled" | "inbound_limit_reached";

const NOTICE: Record<Refusal, (from: string, to: string, limit: number) => string> = {
  no_agent: (from, to) =>
    `A WhatsApp call from ${from} to ${to} kept ringing on the phone because no agent was assigned to the number. Assign an agent in Phone line → WhatsApp calls.`,
  agent_disabled: (from, to) =>
    `A WhatsApp call from ${from} to ${to} kept ringing on the phone because its assigned agent is disabled. Enable it or choose another agent under Phone line → WhatsApp calls.`,
  inbound_limit_reached: (from, to, limit) =>
    `A WhatsApp call from ${from} to ${to} kept ringing on the phone because ${limit} carrier and WhatsApp calls were already in progress, the limit in Settings. Other calls with this reason over the next 10 minutes appear only in Calls.`,
};

/**
 * Minimum connected time without a nonzero caller sample before recording `caller_audio_missing`
 * (DESA-591). A silent caller also qualifies because WhatsApp DTX inactive frames become exact
 * zeros. This is a warning rather than a failure.
 */
export const CALLER_AUDIO_MIN_CONNECTED_MS = 10_000;

/** Owner identifier for each call this process answers, used to identify it in `call-list`. */
const CLIENT_PREFIX = "deskvoice-call-";

/** Data kept by this process for a WaCalls call it is answering. */
interface Live {
  transport: WhatsAppTransport | null;
  /** WaCalls reported hang-up before the answer flow finished. */
  ended: boolean;
}

/**
 * Answers incoming WhatsApp calls immediately (design decision 4A). Derive the organization from
 * the WaCalls session name (`deskvoice_<organization id>`), created by this process using the
 * token, without searching across organizations. If no enabled agent can answer or concurrency is
 * full, record refusal and notify the dashboard without touching WaCalls, so the call still rings
 * on the phone. Rejecting from a linked device might end it everywhere, which was not tested.
 * Exchange SDP and then answer, as in DeskcommCRM. If either fails, the phone keeps ringing. Check
 * suspension before agent selection. A suspended call is recorded as `organization_suspended`;
 * answer only to play the unavailable prompt and hang up (`unavailable.ts`), without an engine.
 * Then check monthly spend (slice 7c). At the cap use `spend_cap_reached` and send one dashboard
 * notice per 10-minute window. Without a cap, skip summing spend.
 */
function createAnswering(options: WacallsOptions, deps: WhatsAppAnswerDeps, schedule: Schedule, log: Logger) {
  const { db, clock } = deps;
  const live = new Map<string, Live>();
  // Track every call the process tried to answer, including refusals. `incoming` and an SSE
  // reconnect snapshot can repeat it, and refused calls keep ringing in snapshots. Remove it once
  // absent from the snapshot.
  const seen = new Set<string>();

  function admit(event: { sessionId: string; id: string; peer: string; peerPhone?: string }): void {
    if (seen.has(event.id)) return;
    seen.add(event.id);
    const entry: Live = { transport: null, ended: false };
    live.set(event.id, entry);
    take(event, entry).then(
      (started) => {
        if (!started) live.delete(event.id);
      },
      (error: unknown) => {
        live.delete(event.id);
        log("error", "could not handle a WhatsApp call", { wacallsCall: event.id, error: messageOf(error) });
      },
    );
  }

  /**
   * Close the row of a call created here that never reached a conversation so it cannot hold a
   * concurrency slot.
   */
  async function closeUnanswered(organizationId: string, callId: string, reason: string, notice?: string): Promise<void> {
    await withOrg(db, organizationId, async (q) => {
      const closed = await q.exec("update calls set status = 'failed', end_reason = $2, ended_at = $3 where id = $1 and status = 'ringing'", [callId, reason, clock.now()]);
      if (closed === 1) await recordEvent(q, callId, "call_ended", { status: "failed", reason, channel: "whatsapp" }, clock.now());
      if (notice) await panelNotice(q, clock, callId, notice);
    });
  }

  /**
   * Open the transport, exchange SDP, then answer. On failure release resources and throw, leaving
   * the call ringing on the phone.
   */
  async function answer(event: { sessionId: string; id: string }, entry: Live, callId: string, onReleased?: (heard: CallerAudio) => void): Promise<WhatsAppTransport> {
    // Use a separate WaCalls owner per call. Reusing the process ID would cause concurrent answers
    // to get 409 (`handlers_call.go:113-116`).
    const clientId = `${CLIENT_PREFIX}${callId}`;
    let answered = false;
    try {
      const transport = await openWhatsAppTransport(
        {
          exchange: (offer) => wacallsAttachPeer(options, event.sessionId, event.id, clientId, offer),
          // If the call was never answered, leave it ringing on the phone.
          end: async () => {
            if (answered) await wacallsEndCall(options, event.sessionId, event.id);
          },
        },
        { schedule, now: deps.now, log, peerConfig: deps.peerConfig, onReleased },
      );
      entry.transport = transport;
      if (entry.ended) throw new Error("the caller hung up before the call was answered");
      await wacallsAcceptCall(options, event.sessionId, event.id, clientId);
      answered = true;
      return transport;
    } catch (error) {
      await entry.transport?.close();
      throw error;
    }
  }

  /**
   * Handles a call to a deleted organization's session (slice 9b2). Write nothing to `calls` or
   * `call_events`. Installation audit records the event without number or WaCalls ID. Play the
   * unavailable prompt in the default language because the agent is gone. Then unpair the session
   * because it has no owner.
   */
  async function answerDeleted(event: { sessionId: string; id: string }, entry: Live, organizationId: string, session: WacallsSession): Promise<boolean> {
    await recordCallToDeletedOrganization(db, organizationId, clock.now());
    // Without a database call row, allocate a new reference and WaCalls owner ID.
    const reference = randomUUID();
    log("info", "WhatsApp call to a deleted organization: playing the unavailable notice", { organizationId, reference });
    const unpair = async (): Promise<void> => {
      try {
        // Log out before removing the paired session so the phone unlinks the device.
        if (isPaired(session)) await wacallsLogoutSession(options, session.id);
        await wacallsDeleteSession(options, session.id);
      } catch (error) {
        log("error", "could not unpair the WhatsApp calls session of a deleted organization", { organizationId, error: messageOf(error) });
      }
    };
    let transport: WhatsAppTransport;
    try {
      transport = await answer(event, entry, reference);
    } catch (error) {
      log("error", "could not answer a WhatsApp call to a deleted organization to play the unavailable notice", { organizationId, error: messageOf(error) });
      await unpair();
      return false;
    }
    void playUnavailable(transport, { callId: reference, language: DEFAULT_SPOKEN_LANGUAGE }, log)
      .finally(unpair)
      .finally(() => live.delete(event.id));
    return true;
  }

  /**
   * After an agent-answered call ends, record `caller_audio_missing` if it had at least 10 s
   * connected without a nonzero caller sample. In the 30/11 case, inbound audio stopped and only
   * exact zeros appeared in the recording, with no report of the failure.
   */
  async function callerAudioMissing(organizationId: string, callId: string, heard: CallerAudio): Promise<void> {
    if (heard.connectedMs === null || heard.connectedMs < CALLER_AUDIO_MIN_CONNECTED_MS || heard.nonZero > 0) return;
    const { messages, samples } = heard;
    const connectedSeconds = Math.round(heard.connectedMs / 1000);
    log("warn", "WhatsApp call ended without any caller audio", { callId, messages, samples, connectedSeconds });
    await withOrg(db, organizationId, (q) => recordEvent(q, callId, "caller_audio_missing", { channel: "whatsapp", messages, samples, connectedSeconds }, clock.now()));
  }

  /**
   * Resolves `true` once the conversation starts. From then on finalization removes the call from
   * `live`.
   */
  async function take(event: { sessionId: string; id: string; peer: string; peerPhone?: string }, entry: Live): Promise<boolean> {
    const session = (await wacallsListSessions(options)).find((candidate) => candidate.id === event.sessionId);
    const organizationId = organizationOfSession(session?.name);
    // The connected number is the destination. Use it for inbound concurrency accounting.
    const to = phoneOfJid(session?.jid);
    if (!organizationId || !to) {
      log("error", "WhatsApp call on a session this installation did not create, or without its number; not answering", { wacallsSession: event.sessionId });
      return false;
    }
    // For hidden `@lid` numbers, use the phone number supplied in the offer. WhatsApp does not
    // confirm the value, just as a carrier may not confirm caller ID. Both feed `from_e164`.
    const callerPhone = phoneOfJid(event.peer) ?? phoneOfJid(event.peerPhone);
    const from = callerPhone ? toE164(callerPhone) : null;

    // The organization was deleted but its session still rang, for example after WaCalls recovered
    // or during a race. Handle it before `withOrg` because there is no organization row for `calls`
    // to reference.
    if (session && (await organizationGone(db, organizationId))) return answerDeleted(event, entry, organizationId, session);

    const outcome = await withOrg(db, organizationId, async (q) => {
      const chosen = await q.one<{ agent_id: string | null }>("select agent_id from whatsapp_call_sessions");
      const agentId = chosen?.agent_id ?? null;
      const suspended = await organizationSuspended(q);
      const cap = suspended ? null : await spendCapReached(q, clock.now());
      if (suspended || cap?.reached) {
        const reason = suspended ? "organization_suspended" : SPEND_CAP_REACHED;
        const capCents = cap?.reached ? cap.capCents : undefined;
        // Read the agent only for the prompt language. It will not answer even if enabled.
        const spoken = agentId ? await q.one<{ language: string | null }>("select language from agents where id = $1", [agentId]) : null;
        const call = await q.one<{ id: string }>(
          `insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, end_reason, started_at, ended_at)
           values ($1, $2, 'inbound', 'whatsapp', $3, $4, 'refused', $6, $5, $5) returning id`,
          [organizationId, agentId, from, to, clock.now(), reason],
        );
        if (!call) throw new Error("WhatsApp call was not created");
        await recordEvent(q, call.id, "call_refused", { reason, from, to, channel: "whatsapp", ...(capCents !== undefined && { capCents }) }, clock.now());
        // A suspended organization gets no dashboard notice because its users no longer have
        // dashboard access. A cap refusal gets one notice per window.
        if (capCents !== undefined && !(await limitNoticedLately(q, clock, SPEND_CAP_REACHED))) {
          await panelNotice(q, clock, call.id, SPEND_CAP_NOTICE(`${to}, pelo WhatsApp`, capCents));
        }
        const unavailable: UnavailableJob = { language: spokenLanguageOf(spoken?.language) };
        return { callId: call.id, agentId, refusal: null, unavailable, unavailableReason: reason };
      }
      const agent = agentId ? await q.one<{ enabled: boolean }>("select enabled from agents where id = $1", [agentId]) : null;
      let refusal: Refusal | null = !agent ? "no_agent" : !agent.enabled ? "agent_disabled" : null;
      let limit = 0;
      if (!refusal) {
        const checked = await inboundLimitReached(q, clock);
        limit = checked.limit;
        if (checked.reached) refusal = "inbound_limit_reached";
      }
      const call = await q.one<{ id: string }>(
        `insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, end_reason, started_at, ended_at)
         values ($1, $2, 'inbound', 'whatsapp', $3, $4, $5, $6, $7, $8) returning id`,
        [organizationId, agentId, from, to, refusal ? "refused" : "ringing", refusal, clock.now(), refusal ? clock.now() : null],
      );
      if (!call) throw new Error("WhatsApp call was not created");
      if (refusal) {
        const overLimit = refusal === "inbound_limit_reached";
        await recordEvent(q, call.id, "call_refused", { reason: refusal, from, to, channel: "whatsapp", ...(overLimit && { limit }) }, clock.now());
        if (!(overLimit && (await limitNoticedLately(q, clock)))) await panelNotice(q, clock, call.id, NOTICE[refusal](from ?? "an unreported WhatsApp number", to, limit));
      }
      return { callId: call.id, agentId, refusal, unavailable: null, unavailableReason: null };
    });
    if (outcome.unavailable) {
      const { callId, unavailable } = outcome;
      log("info", "WhatsApp call refused with the unavailable notice", { callId, reason: outcome.unavailableReason, language: unavailable.language });
      let transport: WhatsAppTransport;
      try {
        transport = await answer(event, entry, callId);
      } catch (error) {
        // The call is already refused. If the answer attempt failed, the prompt did not play and
        // the phone keeps ringing.
        log("error", "could not answer a WhatsApp call to play the unavailable notice", { callId, error: messageOf(error) });
        return false;
      }
      void playUnavailable(transport, { callId, ...unavailable }, log).finally(() => live.delete(event.id));
      return true;
    }
    if (outcome.refusal || !outcome.agentId) {
      log("info", "WhatsApp call not answered", { callId: outcome.callId, reason: outcome.refusal });
      return false;
    }
    const { callId, agentId } = outcome;

    let transport: WhatsAppTransport;
    try {
      // Check this only for an agent-answered call because the unavailable prompt never waits for
      // caller audio.
      transport = await answer(event, entry, callId, (heard) => {
        callerAudioMissing(organizationId, callId, heard).catch((error: unknown) => {
          log("error", "could not record that a WhatsApp call had no caller audio", { callId, error: messageOf(error) });
        });
      });
    } catch (error) {
      const detail = messageOf(error);
      log("error", "could not answer a WhatsApp call", { callId, error: detail });
      await closeUnanswered(
        organizationId,
        callId,
        entry.ended ? "caller_hangup" : "whatsapp_answer_failed",
        entry.ended ? undefined : `The agent could not answer a WhatsApp call from ${from ?? "an unreported WhatsApp number"}: ${detail}. It kept ringing on the phone. Check WhatsApp calls under Health.`,
      );
      return false;
    }
    const conversation = startCallSession(deps.session, { organizationId, callId, agentId, transport, started: { channel: "whatsapp" } });
    deps.onSession(conversation);
    void conversation.done.finally(() => live.delete(event.id));
    return true;
  }

  return {
    onEvent(event: Exclude<WacallsEvent, { type: "auth-state" }>): void {
      if (event.type === "call-list") {
        // A call answered before this process died can remain open in WaCalls until its reconnect
        // window expires (shutdown without SIGTERM cannot hang up). The caller hears silence. The
        // startup path already closed the row as `process_restarted`; hang up on WhatsApp here.
        // Leave calls still ringing alone. WaCalls assigns the owner before answering
        // (`handlers_call.go:118-127`), so a failed answer can leave our owner on a `ringing` call
        // that still rings on the phone.
        const present = new Set(event.calls.map((call) => call.callId));
        for (const id of seen) if (!present.has(id)) seen.delete(id);
        for (const call of event.calls) {
          const leftover = call.owner?.startsWith(CLIENT_PREFIX) && call.status !== "ringing" && call.status !== "ended";
          // If a call rang during SSE downtime, its `incoming` event was lost and the reconnect
          // snapshot is the only notice. Ignore ordinary change snapshots. New calls appear there
          // before their own `incoming` event (`session.go:101-106`), which handles the answer.
          if (event.initial && !call.owner && call.direction === "inbound" && call.status === "ringing" && call.peer) {
            admit({ sessionId: call.sessionId, id: call.callId, peer: call.peer, ...(call.peerPhone && { peerPhone: call.peerPhone }) });
            continue;
          }
          if (!leftover || live.has(call.callId)) continue;
          log("info", "ending a WhatsApp call left by a previous voice process", { wacallsCall: call.callId });
          wacallsEndCall(options, call.sessionId, call.callId).catch((error: unknown) => {
            log("error", "could not end a WhatsApp call left by a previous voice process", { wacallsCall: call.callId, error: messageOf(error) });
          });
        }
        return;
      }
      if (event.type === "incoming") {
        admit(event);
        return;
      }
      const entry = live.get(event.id);
      if (!entry) return;
      if (event.type === "call-status" && event.status === "connected") entry.transport?.mediaConnected();
      if (event.type === "call-ended" || (event.type === "call-status" && event.status === "ended")) {
        entry.ended = true;
        entry.transport?.remoteEnded();
      }
    },
  };
}
