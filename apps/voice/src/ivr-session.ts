import { readFile } from "node:fs/promises";
import { enqueueTask, parseRecordedSpeech, personExitOf, recordEvent, withOrg, type CallEventKind, type CallStatus, type Clock, type Db, type IvrMenu, type IvrOption, type SpokenLanguage } from "@deskvoice/core";
import { messageOf, silentLogger, type Logger } from "./log";
import { panelNotice } from "./panel-notice";
import { failureTone, realSchedule, type CallTransport, type KeypadTransport, type Schedule } from "./transport";

/**
 * O menu por teclas (URA), fatia 1 (#223, sobre o #225): irmã de `voicemail.ts`. Uma máquina de
 * estados sobre o transporte, com o tempo pelo `Schedule` injetável, que atende a ligação de um
 * número em `mode = 'ivr'`:
 *
 * - **anúncio**: o áudio que o operador subiu toca. Uma tecla no meio corta o anúncio e vale como
 *   escolha;
 * - **espera**: `timeoutMs` depois de o anúncio terminar de sair (`drained`);
 * - **tecla de uma opção**: `ivr_option_chosen`, e a ação da opção (agente, pessoa ou desligar);
 * - **tecla que não é opção, ou o tempo acabou**: `ivr_no_choice`, sem a tecla, e o anúncio repete
 *   até `maxAttempts`;
 * - **sem escolha depois disso**: `onNoChoice` (a primeira pessoa, ou a fala "sem escolha" e desliga).
 *
 * **Privacidade.** Quem liga pode digitar CPF, cartão ou senha no teclado. Nenhuma tecla entra em
 * evento, log ou transcrição, a não ser a tecla de uma opção que existe, em `ivr_option_chosen`.
 *
 * **Toda falha tem uma fala e um evento.** As falas vêm gravadas (`assets/ivr-notice/<idioma>/`,
 * `scripts/fala-da-ura/gerar.sh`), porque a URA não depende de chave de IA. Se a fala não se lê, quem
 * está na linha ouve os três bipes de `failureTone`.
 *
 * **O erro inesperado também vai à pessoa.** Toda entrada assíncrona da sessão (o começo, a espera, a
 * tecla, a passagem à IA, o desligar e o `stop`) passa por `guard`, que leva qualquer rejeição a
 * `failUnexpected`: a fala `failed`, a pessoa do menu (ou desligar, se ela sumiu) e
 * `ivr_failed { unexpected }`. Nenhuma ligação fica muda por uma promessa sem `catch`.
 *
 * **A passagem à IA.** A opção `agent` grava o agente na chamada e abre a conversa no mesmo
 * transporte (`startAgent`). Antes, a URA neutraliza os próprios handlers: a tecla vira no-op e o
 * desligar que ela registrou passa a ignorar, porque no Asterisk o `onHangup` acumula ouvintes. Daí
 * em diante a chamada é da conversa (`call-session.ts`), que a encerra.
 *
 * O canal sem teclado (a ligação pelo WhatsApp) não declara `onDtmf`, e `KeypadTransport` o exige:
 * ninguém liga a URA a ele sem o compilador reclamar.
 */

/** The loaded menu with options and audio, held until AudioSocket connects. */
export interface IvrJob {
  menu: IvrMenu;
}

/** IVR needs keypresses and a signal that the prompt has finished playing. */
export type IvrTransport = KeypadTransport & { drained(): Promise<void> };

export type IvrNoticeKind = "no-choice" | "failed";

const NOTICE_DIR = new URL("../assets/ivr-notice/", import.meta.url);

/** Recorded failure prompt in the line's audio format. */
export async function ivrNotice(language: SpokenLanguage, kind: IvrNoticeKind): Promise<Buffer> {
  return parseRecordedSpeech(await readFile(new URL(`${language}/${kind}.wav`, NOTICE_DIR)), `ivr notice ${language}/${kind}`);
}

export interface IvrDeps {
  db: Db;
  clock: Clock;
  schedule?: Schedule;
  /** Monotonic millisecond clock for time until selection. */
  now?: () => number;
  log?: Logger;
  /** Starts the agent conversation on the same transport (`startCallSession`). */
  startAgent(agentId: string, transport: CallTransport): void;
  /** Test-only override for reading recorded prompts. */
  notice?: (language: SpokenLanguage, kind: IvrNoticeKind) => Promise<Buffer>;
}

export interface IvrInput extends IvrJob {
  organizationId: string;
  callId: string;
  transport: IvrTransport;
}

/** `agent`: a conversa assumiu. Nos outros, a URA encerrou a chamada. */
export type IvrResult = "agent" | "transfer" | "hangup" | "no_choice" | "failed" | "caller_hangup" | "stopped";

export interface IvrOutcome {
  result: IvrResult;
  /** Outcome stored for the call, or null when the conversation took over and will write its own. */
  endReason: string | null;
}

export interface IvrSession {
  /** Resolves once IVR ended the call or handed it to a conversation. Never rejects. */
  done: Promise<IvrOutcome>;
  /** Ends the call when the process shuts down. After handoff, the conversation owns shutdown. */
  stop(reason: string): void;
}

/**
 * `agent_disabled` means the target agent was disabled or absent. `handoff_failed` means the
 * database could not save the handoff even if the agent is active. `transfer_failed` means the
 * transfer to a person threw and the call was disconnected, recorded in a second write after the
 * first outcome.
 */
type IvrFailure = "prompt_unreadable" | "no_person_exit" | "agent_disabled" | "handoff_failed" | "transfer_failed" | "unexpected";

interface Ending {
  result: IvrResult;
  status: CallStatus;
  endReason: string;
  /** If the caller already hung up, no one can hear a prompt. */
  callerGone?: boolean;
  transferTo?: string;
  /** Recorded prompt played before transferring or hanging up. */
  speech?: IvrNoticeKind;
  /** Os eventos que antecedem `call_ended`, na ordem. */
  events: Array<[CallEventKind, object]>;
  notice?: string;
}

/** Maximum buffered keypresses while playing an announcement. No attempt would consume more. */
const MAX_HELD_KEYS = 32;

const chosenPayload = (option: IvrOption, elapsedMs: number) => ({ digit: option.digit, label: option.label, action: option.action, elapsed_ms: elapsedMs });

export function startIvrSession(deps: IvrDeps, input: IvrInput): IvrSession {
  const { db, clock } = deps;
  const schedule = deps.schedule ?? realSchedule;
  const now = deps.now ?? (() => performance.now());
  const { organizationId, callId, transport, menu } = input;
  // Log only the call, menu, and outcome. Keypresses stay out of logs.
  const log: Logger = (level, message, fields) => (deps.log ?? silentLogger)(level, message, { callId, menuId: menu.id, ...fields });
  const startedAt = now();

  /** Once IVR ends the call or hands it off, it stops acting. */
  let settled = false;
  let phase: "starting" | "prompt" | "waiting" | "deciding" = "starting";
  let attempt = 0;
  /**
   * Keypresses during the `ivr_no_choice` write stay in session memory and feed the next attempt in
   * order as if they arrived then. They never reach the database, event stream, or log (T5). Clear
   * them once IVR decides.
   */
  const held: string[] = [];
  let holding = false;
  let cancelWait: (() => void) | undefined;
  let resolveDone: (outcome: IvrOutcome) => void = () => undefined;
  const done = new Promise<IvrOutcome>((resolve) => (resolveDone = resolve));

  const elapsed = (): number => Math.round(now() - startedAt);

  const speechOf = async (kind: IvrNoticeKind): Promise<Buffer> => {
    try {
      return await (deps.notice ?? ivrNotice)(menu.language, kind);
    } catch (error) {
      log("error", "could not read the recorded ivr notice; playing the failure tone", { kind, language: menu.language, error: messageOf(error) });
      return failureTone();
    }
  };

  /** Records that IVR answered, with `in_progress`, answer timestamp, and event. */
  const begun = (async (): Promise<void> => {
    try {
      await withOrg(db, organizationId, async (q) => {
        await q.exec("update calls set status = 'in_progress', answered_at = $2 where id = $1 and status = 'ringing'", [callId, clock.now()]);
        await recordEvent(q, callId, "ivr_started", { menu_id: menu.id }, clock.now());
      });
    } catch (error) {
      log("error", "could not record the start of the ivr", { error: messageOf(error) });
    }
  })();

  const recordOne = async (kind: CallEventKind, payload: object): Promise<void> => {
    try {
      await withOrg(db, organizationId, (q) => recordEvent(q, callId, kind, payload, clock.now()));
    } catch (error) {
      log("error", "could not record an ivr event", { kind, error: messageOf(error) });
    }
  };

  /**
   * One telephony cleanup step. If it throws, return `false` and write `log error` without any
   * keypress.
   */
  const release = async (step: "speech" | "transfer" | "hangup" | "close", work: () => unknown): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch (error) {
      log("error", "could not release the telephony side of the ivr", { step, error: messageOf(error) });
      return false;
    }
  };

  /**
   * If IVR transfer throws after saving `transferred`, correct the stored outcome. A best-effort
   * second write appends `ivr_failed { transfer_failed }` and sets `status = failed` and
   * `end_reason = ivr_failed` together. Keep the earlier `call_ended` with `transferred`. The
   * append-only timeline preserves `transfer_started`, `call_ended`, and
   * `ivr_failed { transfer_failed }` in order. Run under the call's organization (`withOrg`), where
   * RLS keeps the `update` within scope.
   */
  const transferFailed = async (): Promise<void> => {
    try {
      await withOrg(db, organizationId, async (q) => {
        await recordEvent(q, callId, "ivr_failed", { reason: "transfer_failed" satisfies IvrFailure }, clock.now());
        await q.exec("update calls set status = 'failed', end_reason = 'ivr_failed' where id = $1", [callId]);
      });
    } catch (error) {
      log("error", "could not record the failed ivr transfer", { error: messageOf(error) });
    }
  };

  /**
   * Finalize IVR only once, regardless of the path. Store the outcome, notify the dashboard on
   * failure, queue summarization and review, and release the phone line even if the database,
   * prompt, or transfer fails (DESA-187).
   */
  async function end(ending: Ending): Promise<void> {
    if (settled) return;
    settled = true;
    phase = "deciding";
    held.length = 0;
    cancelWait?.();
    await begun;
    try {
      await withOrg(db, organizationId, async (q) => {
        for (const [kind, payload] of ending.events) await recordEvent(q, callId, kind, payload, clock.now());
        if (ending.notice) await panelNotice(q, clock, callId, ending.notice);
        if (ending.transferTo) await recordEvent(q, callId, "transfer_started", { to: ending.transferTo, reason: "ivr" }, clock.now());
        await q.exec("update calls set status = $2, end_reason = $3, ended_at = $4 where id = $1", [callId, ending.status, ending.endReason, clock.now()]);
        await recordEvent(q, callId, "call_ended", { status: ending.status, reason: ending.endReason, costCents: 0, seconds: Math.round(elapsed() / 1000) }, clock.now());
        const taskId = await enqueueTask(q, { kind: "summarize_call", payload: {}, callId, runAt: clock.now() });
        await recordEvent(q, callId, "task_queued", { taskId, kind: "summarize_call" }, clock.now());
        const reviewId = await enqueueTask(q, { kind: "review_call", payload: {}, callId, runAt: clock.now() });
        await recordEvent(q, callId, "task_queued", { taskId: reviewId, kind: "review_call" }, clock.now());
      });
    } catch (error) {
      log("error", "could not record the end of the ivr", { error: messageOf(error) });
    }
    // Release the phone line even after a database failure. Each step has its own `try` so a prompt
    // error cannot prevent transfer or hang-up.
    if (ending.callerGone) await release("close", () => transport.close());
    else {
      if (ending.speech) {
        const speech = await speechOf(ending.speech);
        await release("speech", () => transport.sendAudio(speech));
      }
      const transferTo = ending.transferTo;
      const released = transferTo ? await release("transfer", () => transport.transfer(transferTo)) : await release("hangup", () => transport.hangup());
      if (!released) {
        if (transferTo) await transferFailed();
        // If neither transfer nor hang-up completed, try hang-up. If that throws as well, close the
        // transport.
        const hungUp = transferTo ? await release("hangup", () => transport.hangup()) : false;
        if (!hungUp) await release("close", () => transport.close());
      }
    }
    log("info", "ivr ended", { result: ending.result, endReason: ending.endReason });
    resolveDone({ result: ending.result, endReason: ending.endReason });
  }

  /** On failure, play the unavailable prompt and transfer to a person. */
  const failToPerson = (failure: IvrFailure, events: Array<[CallEventKind, object]>, notice?: string): Promise<void> => {
    const person = personExitOf(menu.options);
    const failed: [CallEventKind, object] = ["ivr_failed", { reason: failure }];
    if (!person?.transferE164) return end({ result: "failed", status: "failed", endReason: "ivr_failed", speech: "failed", events: [...events, failed], notice });
    return end({ result: "failed", status: "transferred", endReason: "ivr_failed", speech: "failed", transferTo: person.transferE164, events: [...events, failed], notice });
  };

  /**
   * Route unexpected errors through `log error` with the message and no keypress, then offer a
   * transfer to a person. If IVR already decided, `end()` makes this log-only.
   */
  const failUnexpected = (error: unknown): Promise<void> => {
    log("error", "ivr session failed", { error: messageOf(error) });
    return failToPerson("unexpected", []);
  };

  /** Handle every asynchronous session operation that nobody awaits here rather than with `void`. */
  const guard = (work: Promise<void>): void => {
    work.catch(failUnexpected).catch((error: unknown) => log("error", "could not end the ivr after an unexpected failure", { error: messageOf(error) }));
  };

  /**
   * The `agent` option requires an active agent at selection time and hands the existing transport
   * to the conversation.
   */
  async function handOff(option: IvrOption, chosen: object): Promise<void> {
    await begun;
    let enabled = false;
    try {
      await withOrg(db, organizationId, async (q) => {
        const agent = option.agentId ? await q.one<{ enabled: boolean }>("select enabled from agents where organization_id = $1 and id = $2", [organizationId, option.agentId]) : null;
        enabled = agent?.enabled === true;
        if (!enabled) return;
        await recordEvent(q, callId, "ivr_option_chosen", chosen, clock.now());
        await q.exec("update calls set agent_id = $3 where organization_id = $1 and id = $2", [organizationId, callId, option.agentId]);
      });
    } catch (error) {
      log("error", "could not hand the call to the agent", { error: messageOf(error) });
      // The agent may be enabled even though saving the handoff failed. Use the actual reason
      // rather than `agent_disabled`.
      if (settled) return;
      return failToPerson("handoff_failed", [["ivr_option_chosen", chosen]]);
    }
    // If the caller hung up while the database write was pending, IVR already ended.
    if (settled) return;
    if (!enabled || !option.agentId) return failToPerson("agent_disabled", [["ivr_option_chosen", chosen]]);
    cancelWait?.();
    // From here, the conversation handles keypad input. `phase = "deciding"` held keypresses up to
    // this point.
    transport.onDtmf(() => undefined);
    // Set `settled` only after the conversation opens. If opening throws, IVR can still end or
    // transfer to a person.
    deps.startAgent(option.agentId, transport);
    settled = true;
    log("info", "ivr handed the call to the agent", { agentId: option.agentId });
    resolveDone({ result: "agent", endReason: null });
  }

  function choose(option: IvrOption): void {
    phase = "deciding";
    const chosen = chosenPayload(option, elapsed());
    if (option.action === "agent") return guard(handOff(option, chosen));
    if (option.action === "transfer" && option.transferE164) {
      return guard(end({ result: "transfer", status: "transferred", endReason: "transferred", transferTo: option.transferE164, events: [["ivr_option_chosen", chosen]] }));
    }
    guard(end({ result: "hangup", status: "completed", endReason: "ivr_hangup", events: [["ivr_option_chosen", chosen], ["ivr_ended", { reason: "option_hangup" }]] }));
  }

  async function noChoice(kind: "timeout" | "invalid"): Promise<void> {
    phase = "deciding";
    cancelWait?.();
    // Record only the attempt number and type. Keys arriving during the write wait in `held`.
    holding = true;
    try {
      await recordOne("ivr_no_choice", { attempt, kind });
    } finally {
      holding = false;
    }
    if (settled) return;
    if (attempt < menu.maxAttempts) return playAttempt();
    const person = personExitOf(menu.options);
    if (menu.onNoChoice === "person" && person?.transferE164) {
      return end({ result: "no_choice", status: "transferred", endReason: "transferred", transferTo: person.transferE164, events: [["ivr_ended", { reason: "no_choice", then: "person" }]] });
    }
    return end({ result: "no_choice", status: "completed", endReason: "ivr_no_choice", speech: "no-choice", events: [["ivr_ended", { reason: "no_choice", then: "hangup" }]] });
  }

  async function playAttempt(): Promise<void> {
    if (settled) return;
    attempt += 1;
    const mine = attempt;
    phase = "prompt";
    // A key already entered by the caller counts as this attempt's selection without replaying the
    // menu.
    const early = held.shift();
    if (early !== undefined) return press(early);
    transport.sendAudio(input.menu.promptAudio ?? Buffer.alloc(0));
    await transport.drained();
    // Stop this wait if a key interrupted the prompt or IVR already decided.
    if (settled || attempt !== mine || phase !== "prompt") return;
    phase = "waiting";
    cancelWait = schedule(() => {
      if (!settled && attempt === mine && phase === "waiting") guard(noChoice("timeout"));
    }, menu.timeoutMs);
  }

  function press(digit: string): void {
    if (settled) return;
    if (holding) {
      if (held.length < MAX_HELD_KEYS) held.push(digit);
      return;
    }
    if (phase !== "prompt" && phase !== "waiting") return;
    // A keypress during the prompt cuts its remaining playback.
    if (phase === "prompt") transport.clearAudio();
    cancelWait?.();
    const option = menu.options.find((candidate) => candidate.digit === digit);
    if (option) choose(option);
    else guard(noChoice("invalid"));
  }

  async function run(): Promise<void> {
    await begun;
    if (settled) return;
    if (!personExitOf(menu.options)) {
      return end({
        result: "failed",
        status: "failed",
        endReason: "ivr_failed",
        speech: "failed",
        events: [["ivr_failed", { reason: "no_person_exit" }]],
        notice: `The "${menu.name}" keypad menu answered, then ended the call because there was no option to reach a person. Add a transfer-to-person option under Phone line.`,
      });
    }
    const prompt = menu.promptAudio;
    if (!prompt || prompt.length < 2 || prompt.length % 2 !== 0) {
      const person = personExitOf(menu.options);
      return failToPerson(
        "prompt_unreadable",
        [],
        `The "${menu.name}" keypad menu answered but could not play its announcement. The call was transferred to ${person?.transferE164 ?? "the menu’s contact"}. Upload the announcement again under Phone line.`,
      );
    }
    log("info", "ivr started", { options: menu.options.length });
    await playAttempt();
  }

  // Discard caller audio during the menu. Without a handler, the transport would buffer it and pass
  // it to the conversation. The conversation replaces this handler with its own.
  transport.onAudio(() => undefined);
  transport.onDtmf(press);
  transport.onHangup(() => {
    if (settled) return;
    guard(end({ result: "caller_hangup", status: "completed", endReason: "caller_hangup", callerGone: true, events: [["ivr_ended", { reason: "caller_hangup" }]] }));
  });

  guard(run());

  return {
    done,
    stop: (reason) => guard(end({ result: "stopped", status: "completed", endReason: reason, events: [["ivr_ended", { reason: "stopped" }]] })),
  };
}
