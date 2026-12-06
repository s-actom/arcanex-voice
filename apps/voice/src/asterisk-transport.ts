/**
 * `CallTransport` sobre o Asterisk: o áudio vai pelo AudioSocket e o canal é controlado pela ARI.
 *
 * O caminho de um canal (ver deploy/asterisk/extensions.conf):
 *   1. `Stasis(deskvoice,inbound)`: `inbound.ts` cria a chamada e manda o canal para
 *      `deskvoice-audio`, que atende e abre o AudioSocket com o id da chamada. Na chamada de
 *      saída o canal já nasce nesse contexto.
 *   2. Quando o processo fecha o AudioSocket, o dialplan devolve o canal à Stasis com
 *      `after-audio`. Aqui se decide: havendo transferência pedida, o canal vai para
 *      `deskvoice-transfer`; senão, desliga.
 *   3. `deskvoice-transfer` disca. Se ninguém atende, devolve o canal com `transfer-ended` e o
 *      estado da discagem. Com a volta pedida pela conversa (Vapi · fatia 5a), o canal ganha um
 *      `AUDIOSOCKET_UUID` novo e vai de novo para `deskvoice-audio`, e o AudioSocket que reconecta
 *      com ele passa a ser o áudio do mesmo transporte (`resume`); sem ela, desliga. Se atendem, o canal não volta: o Dial não tem a opção `g`, e mesmo com
 *      ela não voltaria quando é quem ligou que desliga. Quando a conversa com o humano acaba, o
 *      canal só morre (`ChannelDestroyed`). O que diz que houve atendimento é o evento `Dial` da
 *      ARI com `ANSWER`, que chega pela assinatura de todos os canais (`subscribeAll`). Com a volta
 *      ligada, a ligação termina nesse `ANSWER` (`transferDialed`); sem ela, no `ChannelDestroyed`.
 *
 * Lição do módulo de voz do DeskcommCRM (MIT, mesmo autor; ver CREDITS.md): a mídia nunca passa
 * por bridge + externalMedia. Por isso a transferência é do dialplan, e não uma bridge da ARI.
 */
import { enqueueTask, recordEvent, withOrg, type Clock, type Db } from "@deskvoice/core";
import { randomUUID } from "node:crypto";
import { trunkEndpointName, type AriClient } from "./ari";
import type { AudioSocketConnection } from "./audiosocket";
import { messageOf, type Logger } from "./log";
import { CALLER_HANGUP, noticeUnansweredTransfer } from "./transfer-notice";
import type { IvrJob } from "./ivr-session";
import { dtmfTones, realSchedule, RETURNABLE_DIAL_STATUSES, type KeypadTransport, type Schedule, type TransferOutcome } from "./transport";
import type { UnavailableJob } from "./unavailable";
import type { VoicemailJob } from "./voicemail";

export interface ExpectedCall {
  callId: string;
  /** Canal do Asterisk que carrega a chamada. */
  channelId: string;
  organizationId: string;
  /** Null when no agent can take the call and it goes to `voicemail`. */
  agentId: string | null;
  /** Trunk for this incoming or outgoing call. Transfers use the same trunk. */
  trunkId: string;
  /** If no agent can answer, the audio handler starts voicemail instead of a voice conversation. */
  voicemail?: VoicemailJob;
  /**
   * The organization is suspended. The audio handler plays the unavailable prompt and hangs up
   * without opening the engine (`unavailable.ts`). The call is already `refused`.
   */
  unavailable?: UnavailableJob;
  /**
   * This number uses a keypad menu (`mode = 'ivr'`). The audio handler opens the loaded menu in IVR
   * (`ivr-session.ts`) instead of a conversation. The call starts without an agent. The `agent`
   * option sets one.
   */
  ivr?: IvrJob;
}

interface TrackedCall extends ExpectedCall {
  attached: boolean;
  transferTo?: string;
  transferReported?: boolean;
  transferAnswered?: boolean;
  /**
   * This call was finalized on `Dial` `ANSWER` (`transferDialed`). A later `ChannelDestroyed`
   * performs no further recording or callback.
   */
  endedAtAnswer?: boolean;
  /** The conversation is waiting for the end of `transfer` with `returnIfUnanswered`. */
  transferWaiter?: { resolve(outcome: TransferOutcome): void; signal?: AbortSignal };
  /** The return `AUDIOSOCKET_UUID`. A socket connecting with it belongs to this call. */
  returnId?: string;
  /** The returned transfer's `DIALSTATUS`. */
  returnStatus?: string;
  /**
   * Original transfer destination, retained for the `returnFailed` notification because
   * `transferTo` is cleared on return.
   */
  returnTo?: string;
  /**
   * Resolves once the return's `transfer_completed` is stored. `transfer_returned` and resume must
   * follow.
   */
  returnRecorded?: Promise<void>;
  /** Abandons the return if AudioSocket misses its reconnect deadline. */
  cancelReturnDeadline?: () => void;
  /** Replaces the old AudioSocket with the returned connection inside the same transport. */
  swap?: (connection: AudioSocketConnection) => void;
}

/**
 * Deadline for AudioSocket to reconnect after `continue`. In M5 (DESA-345, Asterisk 20.20.1 from
 * `deploy`), this took 2 to 14 ms. Use a deadline so never-connected calls cannot hang.
 */
const RETURN_CONNECT_MS = 5000;

export interface AsteriskCallsDeps {
  ari: AriClient;
  db: Db;
  clock: Clock;
  log: Logger;
  /** Injectable so tests need not wait for wall-clock time. */
  schedule?: Schedule;
  /** The return's `AUDIOSOCKET_UUID`, injected so the test knows which connection to expect. */
  newAudioId?: () => string;
}

/** Asterisk calls active from the perspective of this process. */
export class AsteriskCalls {
  private readonly byCall = new Map<string, TrackedCall>();
  private readonly byChannel = new Map<string, TrackedCall>();

  constructor(private readonly deps: AsteriskCallsDeps) {}

  /** Uma chamada foi criada e o AudioSocket dela vai conectar. */
  expect(call: ExpectedCall): void {
    const tracked: TrackedCall = { ...call, attached: false };
    this.byCall.set(call.callId, tracked);
    this.byChannel.set(call.channelId, tracked);
  }

  /**
   * If this AudioSocket is returning from an unanswered transfer, attach it to the conversation's
   * transport and resolve with `returned`. Return `false` for any other socket.
   */
  resume(connection: AudioSocketConnection): boolean {
    const call = this.byCall.get(connection.id);
    if (!call || call.returnId !== connection.id || !call.swap) return false;
    this.byCall.delete(connection.id);
    call.returnId = undefined;
    call.cancelReturnDeadline?.();
    call.swap(connection);
    const status = call.returnStatus ?? "UNKNOWN";
    // A return completes on the audio reconnection rather than at `continue` (Vapi · slice 5a,
    // adjustment 2). Record `transfer_returned` before the return segment writes any event.
    void (call.returnRecorded ?? Promise.resolve())
      .then(() => this.recordReturned(call, status))
      .then(() => this.settle(call, { returned: true, status }));
    return true;
  }

  /** Returns the call transport for this AudioSocket connection, or `null` if no call expected it. */
  attach(connection: AudioSocketConnection): { call: ExpectedCall; transport: KeypadTransport & { drained(): Promise<void> } } | null {
    const call = this.byCall.get(connection.id);
    if (!call || call.attached) return null;
    call.attached = true;
    // On return, `swap` moves conversation handlers to the new AudioSocket. Audio played before the
    // transfer remains included in `playedMs`.
    let current = connection;
    let playedBefore = 0;
    let audioHandler: ((pcm: Buffer) => void) | undefined;
    let dtmfHandler: ((digit: string) => void) | undefined;
    const hangupHandlers: Array<() => void> = [];
    const watchClose = (on: AudioSocketConnection, handler: () => void): void =>
      on.onClose((reason) => {
        if (reason !== "local") handler();
      });
    call.swap = (next) => {
      playedBefore += current.spokenMs();
      current = next;
      if (audioHandler) next.onAudio(audioHandler);
      if (dtmfHandler) next.onDtmf(dtmfHandler);
      for (const handler of hangupHandlers) watchClose(next, handler);
    };
    const transport: KeypadTransport & { drained(): Promise<void> } = {
      // `true` even if the agent disables return. The conversation decides whether to request it.
      canReturnFromTransfer: true,
      onAudio: (handler) => {
        audioHandler = handler;
        current.onAudio(handler);
      },
      // Keypresses arrive in-band over AudioSocket. ARI does not deliver them to channels outside
      // Stasis.
      onDtmf: (handler) => {
        dtmfHandler = handler;
        current.onDtmf(handler);
      },
      sendAudio: (pcm) => current.sendAudio(pcm),
      clearAudio: () => current.clearAudio(),
      playedMs: () => playedBefore + current.spokenMs(),
      drained: () => current.drained(),
      onHangup: (handler) => {
        hangupHandlers.push(handler);
        watchClose(current, handler);
      },
      // Closing AudioSocket sends the channel back to Stasis (`after-audio`), where it hangs up or
      // transfers.
      async hangup() {
        await current.drained();
        current.close();
      },
      async transfer(toE164, options) {
        call.transferTo = toE164;
        call.transferReported = false;
        call.transferAnswered = false;
        const outcome = options?.returnIfUnanswered ? new Promise<TransferOutcome>((resolve) => (call.transferWaiter = { resolve, signal: options.signal })) : undefined;
        await current.drained();
        current.close();
        return outcome;
      },
      // Send in-band tones over AudioSocket because ARI refuses DTMF on channels outside Stasis
      // (see `dtmfTones`).
      sendDtmf: (digits) => current.sendTone(dtmfTones(digits)),
      async close() {
        current.close();
      },
    };
    return { call, transport };
  }

  /** When the channel returns from AudioSocket, transfer it if requested, otherwise hang up. */
  async afterAudio(channelId: string): Promise<void> {
    const call = this.byChannel.get(channelId);
    if (!call?.transferTo) {
      this.forget(call);
      await this.deps.ari.hangup(channelId);
      return;
    }
    try {
      await this.deps.ari.setVariable(channelId, "DESKVOICE_TRANSFER_TO", call.transferTo.replace(/^\+/, ""));
      await this.deps.ari.setVariable(channelId, "DESKVOICE_TRUNK", trunkEndpointName(call.trunkId));
      await this.deps.ari.continueDialplan(channelId, "deskvoice-transfer", "s");
    } catch (error) {
      this.deps.log("error", "could not start the transfer", { callId: call.callId, error: messageOf(error) });
      await this.reportTransfer(call, "FAILED", { error: messageOf(error) });
      this.forget(call);
      this.settle(call, { returned: false, status: "FAILED" });
      await this.deps.ari.hangup(channelId);
    }
  }

  /**
   * The transfer finished dialing. `dialStatus` carries Asterisk `DIALSTATUS` (`ANSWER`, `BUSY`,
   * `NOANSWER`, and others).
   */
  async transferEnded(channelId: string, dialStatus: string): Promise<void> {
    const call = this.byChannel.get(channelId);
    const status = dialStatus || "UNKNOWN";
    if (call && (await this.returnToAgent(call, status))) return;
    if (call) await this.reportTransfer(call, status);
    this.forget(call);
    if (call) this.settle(call, { returned: false, status });
    await this.deps.ari.hangup(channelId);
  }

  /**
   * When nobody answered and the conversation requested return (Vapi · slice 5a), assign a new
   * `AUDIOSOCKET_UUID` and return to `deskvoice-audio`, which answers and reopens AudioSocket. M5
   * confirmed that `Answer()` does nothing to a channel already answered. The dialplan is
   * unchanged. With `false`, the channel follows the normal no-return path.
   */
  private async returnToAgent(call: TrackedCall, status: string): Promise<boolean> {
    const waiter = call.transferWaiter;
    if (!waiter || waiter.signal?.aborted || !RETURNABLE_DIAL_STATUSES.has(status)) return false;
    const audioId = (this.deps.newAudioId ?? randomUUID)();
    call.returnId = audioId;
    call.returnStatus = status;
    call.returnTo = call.transferTo;
    let recorded: () => void = () => undefined;
    call.returnRecorded = new Promise<void>((resolve) => (recorded = resolve));
    this.byCall.set(audioId, call);
    try {
      await this.deps.ari.setVariable(call.channelId, "AUDIOSOCKET_UUID", audioId);
      await this.deps.ari.continueDialplan(call.channelId, "deskvoice-audio", "s");
    } catch (error) {
      this.deps.log("error", "could not send the channel back to the agent; hanging up as before", { callId: call.callId, error: messageOf(error) });
      this.byCall.delete(audioId);
      call.returnId = undefined;
      recorded();
      return false;
    }
    await this.reportTransfer(call, status, { returned: true });
    recorded();
    // The conversation owns the channel again. On the next `after-audio`, hang up rather than
    // transferring again.
    call.transferTo = undefined;
    // `resume` can arrive while the result is being written above. In that case the reconnect timer
    // no longer applies.
    if (call.returnId === audioId) {
      call.cancelReturnDeadline = (this.deps.schedule ?? realSchedule)(() => {
        if (call.returnId !== audioId) return;
        this.deps.log("error", "the audio did not reconnect after the transfer came back; hanging up", { callId: call.callId });
        this.forget(call);
        void this.returnFailed(call, status).finally(() => void this.deps.ari.hangup(call.channelId).catch(() => undefined));
      }, RETURN_CONNECT_MS);
    }
    return true;
  }

  /**
   * Asterisk accepted a request to return but audio never reconnected because of timeout or caller
   * hang-up. The agent did not resume and nobody answered. Send the callback notice deferred by
   * `reportTransfer` once and pass the dial `DIALSTATUS` to the conversation so it ends as
   * unanswered (Vapi · slice 5a, adjustment 2).
   */
  private async returnFailed(call: TrackedCall, status: string): Promise<void> {
    await call.returnRecorded;
    try {
      await withOrg(this.deps.db, call.organizationId, (q) => noticeUnansweredTransfer(q, { callId: call.callId, transferTo: call.returnTo }, status, this.deps.clock));
    } catch (cause) {
      this.deps.log("error", "could not record the unanswered transfer", { callId: call.callId, dialStatus: status, error: messageOf(cause) });
    }
    this.settle(call, { returned: false, status });
  }

  /** Audio reconnected and the call returned to the agent. */
  private async recordReturned(call: TrackedCall, status: string): Promise<void> {
    try {
      await withOrg(this.deps.db, call.organizationId, (q) => recordEvent(q, call.callId, "transfer_returned", { status }, this.deps.clock.now()));
    } catch (cause) {
      this.deps.log("error", "could not record transfer_returned", { callId: call.callId, error: messageOf(cause) });
    }
  }

  /**
   * The transfer changed dial status (ARI `Dial` with the original caller channel in `caller`).
   * With `transferWaiter` active, `ANSWER` writes `transfer_completed` and finalizes as
   * `transferred` at answer (Vapi · slice 5a, adjustment 1). Waiting for `ChannelDestroyed` would
   * leave it `in_progress` throughout the human conversation, hold a concurrency slot, and include
   * it in `reconcile` after restart. With return, `ended_at` is answer time, including ringing with
   * the engine closed and no cost. Without return, it is transfer-request time and
   * `transfer_completed` is emitted at `ChannelDestroyed`.
   */
  async transferDialed(channelId: string, dialStatus: string): Promise<void> {
    const call = this.byChannel.get(channelId);
    if (!call?.transferTo || dialStatus !== "ANSWER" || call.transferAnswered) return;
    call.transferAnswered = true;
    if (!call.transferWaiter) return;
    call.endedAtAnswer = true;
    await this.reportTransfer(call, "ANSWER");
    this.settle(call, { returned: false, status: "ANSWER" });
  }

  /** O canal deixou de existir. */
  async channelDestroyed(channelId: string, cause: string | undefined): Promise<void> {
    const call = this.byChannel.get(channelId);
    if (!call) return;
    // Return requested and audio not yet reconnected. `forget` below clears this state.
    const pendingReturn = call.returnId !== undefined;
    this.forget(call);
    const { db, clock } = this.deps;
    if (!call.attached) {
      // Audio never connected, because the outbound call was unanswered or the caller hung up
      // beforehand.
      await withOrg(db, call.organizationId, async (q) => {
        const ended = await q.exec("update calls set status = 'failed', end_reason = 'no_answer', ended_at = $2 where id = $1 and status = 'ringing'", [call.callId, clock.now()]);
        if (ended === 1) {
          await recordEvent(q, call.callId, "call_ended", { status: "failed", reason: "no_answer", cause: cause ?? null }, clock.now());
          // This end does not go through `finish`, so enqueue review here. For a callback, review
          // records the unanswered result on the original call and decides the fallback. Other
          // calls have no follow-up case.
          const reviewId = await enqueueTask(q, { kind: "review_call", payload: {}, callId: call.callId, runAt: clock.now() });
          await recordEvent(q, call.callId, "task_queued", { taskId: reviewId, kind: "review_call" }, clock.now());
        }
      });
    } else if (call.endedAtAnswer) {
      // The call ended on answer (`transferDialed`). Only forget the channel now.
      return;
    } else if (pendingReturn && call.transferReported && call.returnStatus !== undefined) {
      // Caller hang-up before audio reconnect means nobody answered and the conversation did not
      // return. Handle this before `transferTo`, because `returnToAgent` may still be writing
      // `transfer_completed` while that field is set. Its transfer branch would otherwise mark
      // `transferred` without notifying. `transferReported` means Asterisk accepted return. Before
      // it, while `setVariable` or `continueDialplan` is pending, treat hang-up as caller
      // abandonment during ringing.
      await this.returnFailed(call, call.returnStatus);
    } else if (call.transferTo) {
      // An answered transfer ends this way regardless of who hangs up. If it never answered, the
      // caller abandoned ringing before the dialplan reported a status.
      const status = call.transferAnswered ? "ANSWER" : CALLER_HANGUP;
      await this.reportTransfer(call, status);
      this.settle(call, { returned: false, status });
    }
  }

  /** Resolves the conversation's transfer wait once. */
  private settle(call: TrackedCall, outcome: TransferOutcome): void {
    const waiter = call.transferWaiter;
    if (!waiter) return;
    call.transferWaiter = undefined;
    waiter.resolve(outcome);
  }

  /**
   * Write `transfer_completed` once per transfer. With `returned`, Asterisk has been asked to
   * return. `resume` writes `transfer_returned` when audio reconnects. Save the callback notice for
   * the end of the return segment if nobody handled the next step (`call-session.ts`), or send it
   * in `returnFailed` if audio never reconnects.
   */
  private async reportTransfer(call: TrackedCall, dialStatus: string, options: { error?: string; returned?: boolean } = {}): Promise<void> {
    if (call.transferReported) return;
    call.transferReported = true;
    const { db, clock, log } = this.deps;
    const answered = dialStatus === "ANSWER";
    const { error, returned } = options;
    try {
      await withOrg(db, call.organizationId, async (q) => {
        await recordEvent(q, call.callId, "transfer_completed", { to: call.transferTo, status: dialStatus, answered, ...(error !== undefined && { error }) }, clock.now());
        if (!returned && !answered) await noticeUnansweredTransfer(q, call, dialStatus, clock);
      });
    } catch (cause) {
      log("error", "could not record transfer_completed", { callId: call.callId, dialStatus, error: messageOf(cause) });
    }
  }

  private forget(call: TrackedCall | undefined): void {
    if (!call) return;
    this.byCall.delete(call.callId);
    this.byChannel.delete(call.channelId);
    if (call.returnId !== undefined) this.byCall.delete(call.returnId);
    call.returnId = undefined;
    call.cancelReturnDeadline?.();
  }
}
