import { FRAME_BYTES, FRAME_MS, SAMPLE_RATE, realSchedule, type CallTransport, type Schedule } from "./transport";

export interface SimulatedTransport extends CallTransport {
  /** Milliseconds of agent audio delivered to the simulated transport. */
  readonly spokenMs: number;
  /** Transfer destination if any. */
  readonly transferredTo: string | null;
  /** Keys sent by the agent to the remote menu. */
  readonly sentDtmf: string[];
  /** Whether `hangup`, `transfer`, or `close` was called. */
  readonly ended: boolean;
  /** The simulated caller hangs up. */
  callerHangup(): void;
  /** The simulated caller presses a key. Do not deliver it after call end. */
  press(digit: string): void;
}

/**
 * Simulated transport without telephony. The caller emits silence in 20 ms frames, and agent audio
 * is counted rather than played at realtime speed. While agent audio would play, the caller emits
 * nothing. Used in the dashboard simulator, `pnpm demo`, and tests.
 */
export function createSimulatedTransport(options: { schedule?: Schedule } = {}): SimulatedTransport {
  const schedule = options.schedule ?? realSchedule;
  const silence = Buffer.alloc(FRAME_BYTES);
  let spokenBytes = 0;
  /** Delivered speech still waiting to play. Decrease by 20 ms per caller frame. */
  let pendingMs = 0;
  let transferredTo: string | null = null;
  const sentDtmf: string[] = [];
  let ended = false;
  let cancelFeed: (() => void) | undefined;
  let hangupHandler: (() => void) | undefined;
  let dtmfHandler: ((digit: string) => void) | undefined;

  const stop = (): void => {
    ended = true;
    cancelFeed?.();
  };
  /** `hangup` and `transfer` wait for pending playback before release. */
  const drained = (): Promise<void> =>
    pendingMs > 0 && !ended ? new Promise((resolve) => void schedule(resolve, pendingMs)) : Promise.resolve();

  return {
    get spokenMs() {
      return (spokenBytes / 2 / SAMPLE_RATE) * 1000;
    },
    get sentDtmf() {
      return sentDtmf;
    },
    get transferredTo() {
      return transferredTo;
    },
    get ended() {
      return ended;
    },
    onAudio(handler) {
      const feed = (): void => {
        if (ended) return;
        // The caller waits for agent playback before responding (issue #111). Otherwise the script
        // counted caller waiting time during agent speech, building up queued output that played
        // after hang-up. Audio gaps become silence in the time-aligned recording.
        if (pendingMs > 0) pendingMs = Math.max(0, pendingMs - FRAME_MS);
        else handler(silence);
        cancelFeed = schedule(feed, FRAME_MS);
      };
      cancelFeed?.();
      cancelFeed = schedule(feed, FRAME_MS);
    },
    sendAudio(pcm) {
      if (ended) return;
      spokenBytes += pcm.length;
      pendingMs += (pcm.length / 2 / SAMPLE_RATE) * 1000;
    },
    clearAudio() {
      pendingMs = 0;
    },
    onHangup(handler) {
      hangupHandler = handler;
    },
    onDtmf(handler) {
      dtmfHandler = handler;
    },
    async hangup() {
      await drained();
      stop();
    },
    async transfer(toE164) {
      await drained();
      transferredTo = toE164;
      stop();
    },
    async sendDtmf(digits) {
      if (ended) return;
      sentDtmf.push(digits);
    },
    async close() {
      stop();
    },
    callerHangup() {
      if (ended) return;
      stop();
      hangupHandler?.();
    },
    press(digit) {
      if (ended) return;
      dtmfHandler?.(digit);
    },
  };
}
