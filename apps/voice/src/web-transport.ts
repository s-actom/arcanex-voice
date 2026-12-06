import type WebSocket from "ws";
import { createPacer } from "./pacer";
import { FRAME_BYTES, type CallTransport, type Schedule } from "./transport";

// Buffer up to 5 s of caller audio while the engine is opening.
const MAX_HELD_BYTES = 5 * 16_000;

export interface WebTransport extends CallTransport {
  /** Audio received from the browser. */
  receiveAudio(pcm: Buffer): void;
  /** The browser sent `hangup` or closed its socket unexpectedly. */
  callerLeft(): void;
  /** Tells the browser how the call ended and closes the socket. Only the first call takes effect. */
  end(status: string, reason: string): void;
}

/**
 * `CallTransport` over the browser call WebSocket. Uses the same 8 kHz mono PCM16 as the phone
 * transport. Plays agent speech in realtime chunks no larger than 20 ms (`pacer.ts`). The browser
 * cannot connect transferred audio. Record the normal event and briefing and end as a transfer. The
 * browser receives `ended` with `status: "transferred"`.
 */
export function createWebTransport(socket: WebSocket, options: { schedule: Schedule; now: () => number }): WebTransport {
  let audioHandler: ((pcm: Buffer) => void) | undefined;
  let hangupHandler: (() => void) | undefined;
  let held: Buffer[] = [];
  let heldBytes = 0;
  let left = false;
  let ended = false;

  const open = (): boolean => !ended && !left && socket.readyState === socket.OPEN;
  const text = (message: object): void => {
    if (open()) socket.send(JSON.stringify(message));
  };
  const pacer = createPacer({ schedule: options.schedule, now: options.now, frameBytes: FRAME_BYTES, isOpen: open, write: (frame) => socket.send(frame, { binary: true }) });

  return {
    onAudio(handler) {
      audioHandler = handler;
      for (const pcm of held.splice(0)) handler(pcm);
      heldBytes = 0;
    },
    receiveAudio(pcm) {
      if (audioHandler) audioHandler(pcm);
      else if (heldBytes + pcm.length <= MAX_HELD_BYTES) {
        held.push(pcm);
        heldBytes += pcm.length;
      }
    },
    sendAudio(pcm) {
      if (open()) pacer.push(pcm);
    },
    clearAudio() {
      pacer.clear();
      text({ type: "clear" });
    },
    onHangup(handler) {
      hangupHandler = handler;
      if (left) handler();
    },
    callerLeft() {
      if (left || ended) return;
      left = true;
      held = [];
      pacer.stop();
      hangupHandler?.();
    },
    // All three operations wait for pending playback. Only `end` sends `ended` and closes the
    // socket, after the conversation has stored all data and knows the outcome.
    hangup: pacer.drained,
    transfer: () => pacer.drained(),
    async close() {
      pacer.stop();
    },
    end(status, reason) {
      if (ended) return;
      text({ type: "ended", status, reason });
      ended = true;
      pacer.stop();
      if (socket.readyState === socket.OPEN) socket.close(1000);
    },
  };
}
