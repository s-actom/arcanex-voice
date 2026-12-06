import { whatsappCallsWanted, type Clock, type Db } from "@deskvoice/core";
import type { Tool } from "@deskvoice/tools";
import type { DecisionModel, VoiceEngine } from "@deskvoice/voice-engine";
import { agentTestState, startAgentTest } from "./agent-test";
import { createApprovalWaiter } from "./approvals";
import type { AriClient, AriEvent } from "./ari";
import { AsteriskCalls } from "./asterisk-transport";
import { startCallBacks } from "./call-backs";
import { startAudioSocketServer } from "./audiosocket";
import { startCallSession, stopRecordingOfLiveCall, type CallSession, type CallSessionDeps } from "./call-session";
import { handleInbound } from "./inbound";
import { startIvrSession, type IvrSession } from "./ivr-session";
import { startInternalApi } from "./internal-api";
import { messageOf, silentLogger, type Logger } from "./log";
import { startOutboundCall } from "./outbound";
import { removePartialRecordings } from "./recording";
import { closeOrphanCalls, closeOrphanTestRuns } from "./reconcile";
import { startSimulatedCall } from "./simulate";
import { realSchedule, type Schedule } from "./transport";
import { applyTrunks, checkTrunks, REFRESH_ALLOWED_MS, refreshAllowed, resolveSipName, type ResolveName, type TrunksDeps } from "./trunks";
import type { WacallsOptions } from "./wacalls-client";
import { playUnavailable } from "./unavailable";
import { startVoicemailSession, type VoicemailSession } from "./voicemail";
import { startWebCalls } from "./web-calls";
import { createWhatsAppCalls } from "./whatsapp-calls";
import { unpairDeletingOrganizations, WHATSAPP_CALLS_UNPAIR_MS } from "./whatsapp-calls-deletion";

export interface VoiceServerDeps {
  db: Db;
  clock: Clock;
  engines: Map<string, VoiceEngine>;
  tools: Map<string, Tool>;
  /** Decision models for the speech filter (R12, slice 6). It cannot open without them. */
  decisionModels?: Map<string, DecisionModel>;
  ari: AriClient;
  secretKey: Buffer;
  audioSocketPort: number;
  internalPort: number;
  /** Public WebSocket port serving browser calls. */
  webPort: number;
  internalToken: string | undefined;
  trunksFile: string;
  /** Recording directory. If absent, the process does not record calls. */
  recordingsDir?: string;
  publicIp: string | null;
  /** Asterisk user that needs access to the trunk file. Without it, ownership is left unchanged. */
  trunksOwner?: { uid: number; gid: number };
  host?: string;
  schedule?: Schedule;
  /**
   * Resolves the registration `host`. Allows injection, with real DNS via `resolveSipName` by
   * default.
   */
  resolveName?: ResolveName;
  /**
   * Installation WaCalls connection for WhatsApp calling. Without a token this service is
   * unavailable.
   */
  wacalls?: WacallsOptions;
  /** Monotonic clock in milliseconds for audio pacing. */
  now?: () => number;
  log?: Logger;
  /**
   * Enables simulated pipeline transcription and voice only for tests
   * (`CallSessionDeps.simulatedPieces`).
   */
  simulatedPieces?: boolean;
}

export interface VoiceServer {
  audioSocketPort: number;
  internalPort: number;
  webPort: number;
  /** As chamadas do Asterisk em curso; `inbound.ts` e `outbound.ts` registram nelas. */
  calls: AsteriskCalls;
  /** Encerra as chamadas em curso de forma limpa e solta portas e escutas. */
  close(): Promise<void>;
}

/**
 * Starts the voice process and connects AudioSocket, ARI events, and the internal API to
 * conversations.
 */
export async function startVoiceServer(deps: VoiceServerDeps): Promise<VoiceServer> {
  const { db, clock, ari } = deps;
  const log = deps.log ?? silentLogger;
  // Clear state orphaned by the prior process before answering calls.
  await closeOrphanCalls(db, clock, log);
  // Test runs left in progress by the previous voice process cannot finish.
  await closeOrphanTestRuns(db, clock, log);
  // Remove unfinished recording files (`.part`) from a process that crashed.
  if (deps.recordingsDir) {
    const removed = await removePartialRecordings(deps.recordingsDir).catch((error: unknown) => {
      log("error", "could not remove partial recordings", { error: messageOf(error) });
      return 0;
    });
    if (removed > 0) log("info", "removed partial recordings left by a previous process", { removed });
  }
  const approvals = await createApprovalWaiter(db, { schedule: deps.schedule, log });
  const sessionDeps: CallSessionDeps = { db, clock, engines: deps.engines, tools: deps.tools, secretKey: deps.secretKey, approvals, schedule: deps.schedule, log, recordingsDir: deps.recordingsDir, decisionModels: deps.decisionModels, ...(deps.simulatedPieces === true && { simulatedPieces: true }) };
  const trunksDeps: TrunksDeps = { db, ari, clock, secretKey: deps.secretKey, file: deps.trunksFile, publicIp: deps.publicIp, owner: deps.trunksOwner, schedule: deps.schedule, resolve: deps.resolveName ?? resolveSipName, log };
  const calls = new AsteriskCalls({ ari, db, clock, log, schedule: deps.schedule });
  const sessions = new Set<CallSession>();
  // Active voicemails use their own lifecycle. They cannot receive requests through
  // `stopRecordingOfLiveCall`.
  const voicemails = new Set<VoicemailSession>();
  // Active keypad menus. Once handed off, the conversation is tracked through `sessions`.
  const ivrs = new Set<IvrSession>();

  const track = (session: CallSession): void => {
    sessions.add(session);
    void session.done.then((outcome) => {
      sessions.delete(session);
      log("info", "call ended", { ...outcome });
    });
  };

  const trackVoicemail = (session: VoicemailSession): void => {
    voicemails.add(session);
    void session.done.then((outcome) => {
      voicemails.delete(session);
      log("info", "voicemail ended", { ...outcome });
    });
  };

  const trackIvr = (session: IvrSession): void => {
    ivrs.add(session);
    void session.done.then((outcome) => {
      ivrs.delete(session);
      log("info", "ivr finished", { ...outcome });
    });
  };

  const audioSocket = await startAudioSocketServer({
    port: deps.audioSocketPort,
    host: deps.host,
    schedule: deps.schedule,
    now: deps.now,
    log,
    onConnection(connection) {
      // An unanswered transfer's returned audio belongs to its existing conversation.
      if (calls.resume(connection)) return;
      const attached = calls.attach(connection);
      if (!attached) {
        // No call is waiting for this connection, such as after a restart or if it is not Asterisk.
        // Closing returns the channel to Stasis, which hangs up.
        log("error", "audiosocket connection for a call nobody expects; closing", { callId: connection.id });
        connection.close();
        return;
      }
      const { call, transport } = attached;
      if (call.unavailable) {
        void playUnavailable(transport, { callId: call.callId, ...call.unavailable }, log);
        return;
      }
      if (call.ivr) {
        const { organizationId, callId } = call;
        trackIvr(
          startIvrSession(
            {
              db,
              clock,
              schedule: deps.schedule,
              now: deps.now,
              log,
              // The `agent` option starts the conversation on the same transport and tracks it as a
              // regular conversation.
              startAgent: (agentId, keypad) => track(startCallSession(sessionDeps, { organizationId, callId, agentId, transport: keypad })),
            },
            { organizationId, callId, ...call.ivr, transport },
          ),
        );
        return;
      }
      if (call.voicemail) {
        trackVoicemail(
          startVoicemailSession(
            { db, clock, recordingsDir: deps.recordingsDir, schedule: deps.schedule, log },
            { organizationId: call.organizationId, callId: call.callId, ...call.voicemail, transport },
          ),
        );
        return;
      }
      if (!call.agentId) {
        // With neither agent nor voicemail, the call entry is invalid. Closing returns the channel
        // to Stasis, which disconnects it.
        log("error", "audiosocket connection for a call with neither agent nor voicemail; closing", { callId: call.callId });
        connection.close();
        return;
      }
      track(startCallSession(sessionDeps, { organizationId: call.organizationId, callId: call.callId, agentId: call.agentId, transport }));
    },
  });

  const onEvent = async (event: AriEvent): Promise<void> => {
    if (event.type === "Dial" && event.caller) return calls.transferDialed(event.caller.id, event.dialstatus ?? "");
    const channel = event.channel;
    if (!channel) return;
    if (event.type === "ChannelDestroyed") return calls.channelDestroyed(channel.id, event.cause_txt);
    if (event.type !== "StasisStart") return;
    const [kind, detail] = event.args ?? [];
    if (kind === "inbound") return handleInbound({ db, ari, clock, calls, log }, channel);
    if (kind === "after-audio") return calls.afterAudio(channel.id);
    if (kind === "transfer-ended") return calls.transferEnded(channel.id, detail ?? "");
    // A channel in Stasis without a recognized reason would stay open indefinitely.
    log("error", "channel entered the app with an unknown argument; hanging up", { channelId: channel.id, args: event.args });
    await ari.hangup(channel.id);
  };
  ari.onEvent((event) => void onEvent(event).catch((error: unknown) => log("error", "could not handle a telephony event", { type: event.type, error: messageOf(error) })));

  // At startup and after reconnect, reapply because Asterisk could have restarted without loading
  // any trunks.
  const reapply = (): void =>
    void applyTrunks(trunksDeps).then(
      (result) => log(result.applied ? "info" : "error", "trunks applied", result),
      (error: unknown) => log("error", "could not apply the trunks", { error: messageOf(error) }),
    );
  ari.onConnected(reapply);
  reapply();
  // DNS for a registration hostname can change without a dashboard edit. Recompute the allowed set
  // every 5 minutes and reapply if it changes.
  const schedule = deps.schedule ?? realSchedule;
  let stopRefresh = (): void => undefined;
  let closed = false;
  const refreshLater = (): void => {
    if (closed) return;
    stopRefresh = schedule(() => {
      void refreshAllowed(trunksDeps)
        .catch((error: unknown) => log("error", "could not refresh the addresses of the lines", { error: messageOf(error) }))
        .finally(refreshLater);
    }, REFRESH_ALLOWED_MS);
  };
  refreshLater();

  // Browser calls and WhatsApp calls bypass Asterisk.
  const whatsappCalls = createWhatsAppCalls(deps.wacalls ?? { token: "" }, {
    schedule: deps.schedule ?? realSchedule,
    log,
    answer: { db, clock, now: deps.now ?? (() => performance.now()), session: sessionDeps, onSession: track },
  });
  // When any organization enabled WhatsApp calls, listen to WaCalls SSE from startup rather than
  // waiting for the dashboard. If WaCalls is still starting, retry.
  if (await whatsappCallsWanted(db)) whatsappCalls.listen();

  // Only this process holds the WaCalls token needed to clear a deleted organization's session.
  // Deletion waits for confirmation on the row (slice 9b2). Check at startup and once per minute
  // without opening SSE or relying on Asterisk.
  let stopUnpair = (): void => undefined;
  const unpairLater = (): void => {
    if (closed) return;
    stopUnpair = schedule(() => {
      void unpairDeletingOrganizations({ db, options: deps.wacalls ?? { token: "" }, log, now: () => clock.now() }).finally(unpairLater);
    }, WHATSAPP_CALLS_UNPAIR_MS);
  };
  void unpairDeletingOrganizations({ db, options: deps.wacalls ?? { token: "" }, log, now: () => clock.now() }).finally(unpairLater);

  const webCalls = await startWebCalls({ db, clock, session: sessionDeps, port: deps.webPort, host: deps.host, schedule: deps.schedule, now: deps.now, log, onSession: track });

  const api = await startInternalApi({
    port: deps.internalPort,
    host: deps.host,
    token: deps.internalToken,
    log,
    handlers: {
      async health() {
        const status = ari.status();
        return { asterisk: { status: status.connected ? "ok" : "fail", detail: status.detail }, web: webCalls.health(), trunks: await checkTrunks(trunksDeps) };
      },
      // One trunk file serves the installation. Applying one organization's line rewrites all
      // lines.
      applyTrunks: () => applyTrunks(trunksDeps),
      outbound: (input) => startOutboundCall({ db, ari, clock, calls, log }, input),
      web: (input) => webCalls.request(input),
      stopRecording: (input) => stopRecordingOfLiveCall(sessions, input),
      whatsappCalls,
      async runAgentTest(input) {
        const started = await startAgentTest({ db, clock, engines: deps.engines, tools: deps.tools, secretKey: deps.secretKey, schedule: deps.schedule, log }, input);
        if (!("runId" in started)) return started;
        // The test runs asynchronously and records its own outcome. On crash, the next startup
        // closes it.
        started.done.catch((error: unknown) => log("error", "could not finish an agent test run", { runId: started.runId, error: messageOf(error) }));
        return { runId: started.runId };
      },
      agentTestState: (input) => agentTestState({ db, engines: deps.engines, tools: deps.tools, secretKey: deps.secretKey, log }, input),
      async simulate(input) {
        const started = await startSimulatedCall(sessionDeps, input);
        if (!("callId" in started)) return started;
        track(started.session);
        return { callId: started.callId };
      },
    },
  });

  // Dropped-call callbacks listen on `call_backs` and scan `due` rows. Dial only through
  // `startOutboundCall`, enforcing policy at dial time (`call-backs.ts`).
  const callBacks = await startCallBacks({ db, ari, clock, calls, log, schedule: deps.schedule });

  return {
    audioSocketPort: audioSocket.port,
    internalPort: api.port,
    webPort: webCalls.port,
    calls,
    async close() {
      closed = true;
      stopRefresh();
      stopUnpair();
      await callBacks.close();
      ari.close();
      whatsappCalls.close();
      await api.close();
      for (const session of sessions) session.stop("shutdown");
      for (const session of voicemails) session.stop("shutdown");
      for (const session of ivrs) session.stop("shutdown");
      await Promise.all([...sessions].map((session) => session.done));
      await Promise.all([...voicemails].map((session) => session.done));
      await Promise.all([...ivrs].map((session) => session.done));
      await audioSocket.close();
      await webCalls.close();
      await approvals.close();
    },
  };
}
