import { FRAME_MS, type Schedule } from "./transport";

// Maximum chunk burst after the process stalls.
const MAX_BURST_FRAMES = 3;

export interface PacerOptions {
  schedule: Schedule;
  /** Monotonic millisecond clock. */
  now: () => number;
  /** Size of a 20 ms chunk in the receiver's audio format. */
  frameBytes: number;
  write(frame: Buffer): void;
  /** False means the audio path closed and pacing stops. */
  isOpen(): boolean;
  /**
   * With a silence frame, keep pacing even without queued speech and send silence. Without it, pace
   * only queued speech.
   */
  silence?: Buffer;
}

export interface Pacer {
  /** Agent speech in chunks of any size. */
  push(pcm: Buffer): void;
  /** Drop unplayed audio when the caller interrupts. */
  clear(): void;
  /** Resolves when queued speech finishes playing. */
  drained(): Promise<void>;
  /** Starts continuous pacing with `silence`. Without it, `push` starts the timer. */
  start(): void;
  stop(): void;
}

/**
 * Releases agent speech in realtime 20 ms chunks. The engine emits faster than realtime. Pacing
 * lets `clear` drop queued speech immediately on barge-in, and for WhatsApp it prevents overfilling
 * WaCalls' 240 ms audio buffer. Count frames relative to the first tick so timer delays do not
 * accumulate. After a stall, emit at most `MAX_BURST_FRAMES` and discard the extra timing debt.
 */
export function createPacer(options: PacerOptions): Pacer {
  const { frameBytes, silence } = options;
  let queue: Buffer = Buffer.alloc(0);
  let running = false;
  let stopped = false;
  /** Speech sent on the last tick still takes 20 ms to play on the other side. */
  let speaking = false;
  let cancelTick: (() => void) | undefined;
  let epoch = 0;
  let sent = 0;
  const waiters: Array<() => void> = [];

  const wake = (): void => {
    for (const resolve of waiters.splice(0)) resolve();
  };

  const halt = (): void => {
    running = false;
    speaking = false;
    cancelTick?.();
    cancelTick = undefined;
    queue = Buffer.alloc(0);
    wake();
  };

  const tick = (): void => {
    cancelTick = undefined;
    if (stopped || !options.isOpen()) return halt();
    const elapsedFrames = Math.floor((options.now() - epoch) / FRAME_MS);
    const due = Math.min(MAX_BURST_FRAMES, elapsedFrames + 1 - sent);
    let wrote = 0;
    while (wrote < due && queue.length > 0) {
      const frame = queue.subarray(0, frameBytes);
      queue = queue.subarray(frameBytes);
      // Pad the last short speech chunk with silence so the listener receives it promptly.
      options.write(silence && frame.length < frameBytes ? Buffer.concat([frame, silence.subarray(frame.length)]) : frame);
      wrote += 1;
    }
    const spoke = wrote > 0;
    if (silence) for (; wrote < due; wrote += 1) options.write(silence);
    if (due > 0) sent = elapsedFrames + 1;
    const busy = spoke || queue.length > 0;
    if (speaking && !busy) wake();
    speaking = busy;
    if (busy || silence) cancelTick = options.schedule(tick, FRAME_MS);
    else halt();
  };

  const begin = (): void => {
    if (running || stopped) return;
    running = true;
    epoch = options.now();
    sent = 0;
    tick();
  };

  return {
    push(pcm) {
      if (stopped || pcm.length === 0) return;
      queue = Buffer.concat([queue, pcm]);
      // Without silence, queued speech starts playback. With silence, speech remains queued until
      // `start`.
      if (!silence) begin();
    },
    clear() {
      queue = Buffer.alloc(0);
      // If new speech was cleared before the pacer picked it up, resolve existing waiters. The next
      // tick would not see playback to trigger them.
      if (!speaking) wake();
    },
    drained: () => (queue.length > 0 || speaking ? new Promise((resolve) => waiters.push(resolve)) : Promise.resolve()),
    start() {
      if (silence) begin();
    },
    stop() {
      stopped = true;
      halt();
    },
  };
}
