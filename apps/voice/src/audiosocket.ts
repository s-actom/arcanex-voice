/**
 * Asterisk AudioSocket server over TCP. Protocol and pacing notes come from DeskcommCRM's
 * workers/voice-agent/audioSocketBridge.ts (MIT, same author, see CREDITS.md). A frame is
 * `[tipo:1][tamanho:2 big-endian][dados]` (type, size, payload). Asterisk connects through dialplan
 * `AudioSocket()` and sends the call UUID as the first frame. The protocol has no timestamps, so
 * pace output at one 320-byte frame every 20 ms. Sending all generated audio at once makes it sound
 * fast and choppy. Use `setNoDelay` so Nagle does not bunch small frames. Buffer early incoming
 * audio so a caller speaking as soon as the call answers keeps the first phrase.
 */
import { createServer, type Socket } from "node:net";
import { silentLogger, type Logger } from "./log";
import { FRAME_BYTES, FRAME_MS, realSchedule, type Schedule } from "./transport";

const FRAME = { HANGUP: 0x00, UUID: 0x01, DTMF: 0x03, AUDIO: 0x10, ERROR: 0xff } as const;
const HEADER_BYTES = 3;
const UUID_BYTES = 16;
// Asterisk sends 320 bytes in an audio frame. Close on much larger frames instead of accumulating
// memory for a corrupt or unexpected stream.
const MAX_PAYLOAD_BYTES = 4096;
// After a process stall, send at most this many frames at once and discard excess pacing debt to
// prevent a long burst playing too fast.
const MAX_BURST_FRAMES = 3;
// Buffer up to 5 s of audio until a listener attaches.
const MAX_HELD_FRAMES = 250;
const HANDSHAKE_TIMEOUT_MS = 5000;
const PCM16_BYTES_PER_MS = FRAME_BYTES / FRAME_MS;

/**
 * `hangup` means Asterisk signalled end. `closed` means the connection dropped without a hang-up
 * frame. `local` means we closed it.
 */
export type AudioSocketCloseReason = "hangup" | "closed" | "protocol_error" | "local";

export interface AudioSocketConnection {
  /** UUID from the first frame in 8-4-4-4-12 form. Identifies the call. */
  readonly id: string;
  onAudio(handler: (pcm16_8k: Buffer) => void): void;
  onDtmf(handler: (digit: string) => void): void;
  /** Fires once. A handler attached after close runs immediately. */
  onClose(handler: (reason: AudioSocketCloseReason) => void): void;
  sendAudio(pcm16_8k: Buffer): void;
  /**
   * Plays tones ahead of queued speech and keeps them when `clearAudio` runs. IVR speech
   * interruption must not discard keypad tones. Require whole frames. Resolve once the last tone
   * frame leaves, or reject if the connection closed before then.
   */
  sendTone(pcm16_8k: Buffer): Promise<void>;
  clearAudio(): void;
  /**
   * Milliseconds of speech from `sendAudio` written to this connection. Count frames sent, and
   * exclude queue contents, `sendTone` tones, and trailing padding. The engine trims history at
   * this point on interruption because later audio could not have been heard.
   */
  spokenMs(): number;
  /** Resolves after all queued data is sent or the connection closes. */
  drained(): Promise<void>;
  close(): void;
}

export interface AudioSocketServerOptions {
  port: number;
  host?: string;
  onConnection(connection: AudioSocketConnection): void;
  schedule?: Schedule;
  /** Monotonic millisecond clock keeps pacing from drifting with timer delays. */
  now?: () => number;
  log?: Logger;
}

export interface AudioSocketServer {
  port: number;
  close(): Promise<void>;
}

function frame(type: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = type;
  header.writeUInt16BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function formatUuid(bytes: Buffer): string {
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

class Connection implements AudioSocketConnection {
  private audioHandler: ((pcm: Buffer) => void) | undefined;
  private dtmfHandler: ((digit: string) => void) | undefined;
  private closeHandlers: Array<(reason: AudioSocketCloseReason) => void> = [];
  private held: Buffer[] = [];
  private closedWith: AudioSocketCloseReason | undefined;

  private queue: Buffer = Buffer.alloc(0);
  private tones: Buffer = Buffer.alloc(0);
  private toneWaiters: Array<(played: boolean) => void> = [];
  private pacing = false;
  private cancelTick: (() => void) | undefined;
  private epoch = 0;
  private sent = 0;
  // Speech bytes already sent on the socket (PCM16 at 8 kHz, 16 bytes per millisecond).
  private spokenBytes = 0;
  private drainWaiters: Array<() => void> = [];

  constructor(
    readonly id: string,
    private readonly socket: Socket,
    private readonly schedule: Schedule,
    private readonly now: () => number,
  ) {}

  onAudio(handler: (pcm: Buffer) => void): void {
    this.audioHandler = handler;
    for (const pcm of this.held.splice(0)) handler(pcm);
  }

  onDtmf(handler: (digit: string) => void): void {
    this.dtmfHandler = handler;
  }

  onClose(handler: (reason: AudioSocketCloseReason) => void): void {
    if (this.closedWith !== undefined) handler(this.closedWith);
    else this.closeHandlers.push(handler);
  }

  receiveAudio(pcm: Buffer): void {
    if (this.audioHandler) this.audioHandler(pcm);
    else if (this.held.length < MAX_HELD_FRAMES) this.held.push(pcm);
  }

  receiveDtmf(digit: string): void {
    this.dtmfHandler?.(digit);
  }

  sendAudio(pcm: Buffer): void {
    if (this.closedWith !== undefined || pcm.length === 0) return;
    this.queue = Buffer.concat([this.queue, pcm]);
    this.startPacing();
  }

  sendTone(pcm: Buffer): Promise<void> {
    const notPlayed = new Error("the connection closed before the tone was played");
    if (this.closedWith !== undefined) return Promise.reject(notPlayed);
    if (pcm.length === 0) return Promise.resolve();
    this.tones = Buffer.concat([this.tones, pcm]);
    const played = new Promise<void>((resolve, reject) => this.toneWaiters.push((ok) => (ok ? resolve() : reject(notPlayed))));
    this.startPacing();
    return played;
  }

  private startPacing(): void {
    if (this.pacing) return;
    this.pacing = true;
    this.epoch = this.now();
    this.sent = 0;
    this.tick();
  }

  clearAudio(): void {
    this.queue = Buffer.alloc(0);
  }

  spokenMs(): number {
    return this.spokenBytes / PCM16_BYTES_PER_MS;
  }

  drained(): Promise<void> {
    if (!this.pacing) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  close(): void {
    this.end("local");
  }

  /** Close once for any end condition. */
  end(reason: AudioSocketCloseReason): void {
    if (this.closedWith !== undefined) return;
    this.closedWith = reason;
    this.cancelTick?.();
    this.stopPacing();
    // Closing TCP lets Asterisk continue the dialplan. Sending a hang-up frame (0x00) would end the
    // channel, so omit it when a transfer may need a live channel.
    this.socket.destroySoon();
    for (const handler of this.closeHandlers.splice(0)) handler(reason);
  }

  /** Tick every 20 ms while speech is queued. Send only the frames due at that time. */
  private tick(): void {
    this.cancelTick = undefined;
    if (this.closedWith !== undefined) return;
    const elapsedFrames = Math.floor((this.now() - this.epoch) / FRAME_MS);
    const due = Math.min(MAX_BURST_FRAMES, elapsedFrames + 1 - this.sent);
    let wrote = 0;
    while (wrote < due && this.tones.length > 0) {
      this.socket.write(frame(FRAME.AUDIO, this.tones.subarray(0, FRAME_BYTES)));
      this.tones = this.tones.subarray(FRAME_BYTES);
      wrote += 1;
      if (this.tones.length === 0) for (const settle of this.toneWaiters.splice(0)) settle(true);
    }
    while (wrote < due && this.queue.length >= FRAME_BYTES) {
      this.socket.write(frame(FRAME.AUDIO, this.queue.subarray(0, FRAME_BYTES)));
      this.queue = this.queue.subarray(FRAME_BYTES);
      this.spokenBytes += FRAME_BYTES;
      wrote += 1;
    }
    if (due > 0 && wrote === 0 && this.queue.length > 0) {
      // If less than one frame remains and no audio arrived for 20 ms, the utterance ended. Pad
      // with silence so the final syllable does not stay queued.
      const last = Buffer.alloc(FRAME_BYTES);
      this.queue.copy(last);
      // Count only agent speech, excluding frame padding.
      this.spokenBytes += this.queue.length;
      this.queue = Buffer.alloc(0);
      this.socket.write(frame(FRAME.AUDIO, last));
      wrote = 1;
    }
    // Reset pacing credit when the queue drains so later traffic cannot burst to catch up.
    if (due > 0) this.sent = elapsedFrames + 1;
    // The last frame still takes 20 ms to play after it is sent, so wait one tick.
    if (wrote > 0 || this.queue.length > 0 || this.tones.length > 0) this.cancelTick = this.schedule(() => this.tick(), FRAME_MS);
    else this.stopPacing();
  }

  private stopPacing(): void {
    this.pacing = false;
    this.queue = Buffer.alloc(0);
    this.tones = Buffer.alloc(0);
    // Only tone waiters from a connection that closed before playback can remain.
    for (const settle of this.toneWaiters.splice(0)) settle(false);
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }
}

export function startAudioSocketServer(options: AudioSocketServerOptions): Promise<AudioSocketServer> {
  const schedule = options.schedule ?? realSchedule;
  const now = options.now ?? (() => performance.now());
  const log = options.log ?? silentLogger;
  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    let buffer: Buffer = Buffer.alloc(0);
    let connection: Connection | undefined;
    let dead = false;

    const fail = (why: string): void => {
      dead = true;
      log("error", "audiosocket protocol error; closing the connection", { why, callId: connection?.id });
      if (connection) connection.end("protocol_error");
      else socket.destroy();
    };

    // Close connections that never identify the call.
    const cancelHandshake = schedule(() => {
      if (!connection && !dead) fail("no UUID frame after connecting");
    }, HANDSHAKE_TIMEOUT_MS);

    const handle = (type: number, payload: Buffer): void => {
      if (!connection) {
        if (type !== FRAME.UUID || payload.length !== UUID_BYTES) return fail("first frame is not a 16-byte UUID");
        cancelHandshake();
        connection = new Connection(formatUuid(payload), socket, schedule, now);
        options.onConnection(connection);
        return;
      }
      // Use `Buffer.from` because the socket may reuse the received bytes while listeners need to
      // keep them.
      if (type === FRAME.AUDIO) connection.receiveAudio(Buffer.from(payload));
      else if (type === FRAME.DTMF) connection.receiveDtmf(payload.toString("ascii"));
      else if (type === FRAME.HANGUP) connection.end("hangup");
      else if (type === FRAME.ERROR) {
        log("error", "asterisk reported an audiosocket error", { callId: connection.id, code: payload[0] });
        connection.end("hangup");
      } else if (type === FRAME.UUID) fail("second UUID frame");
      // Ignore unknown types. The length still locates the next frame when the protocol adds types.
    };

    socket.on("data", (chunk: Buffer) => {
      if (dead) return;
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      // TCP packets can contain partial or multiple frames. Emit only complete frames.
      while (!dead && buffer.length >= HEADER_BYTES) {
        const type = buffer.readUInt8(0);
        const length = buffer.readUInt16BE(1);
        if (length > MAX_PAYLOAD_BYTES) return fail(`frame of ${length} bytes`);
        if (buffer.length < HEADER_BYTES + length) return;
        const payload = buffer.subarray(HEADER_BYTES, HEADER_BYTES + length);
        buffer = buffer.subarray(HEADER_BYTES + length);
        handle(type, payload);
      }
    });
    socket.on("error", (error) => log("error", "audiosocket connection error", { callId: connection?.id, error: error.message }));
    socket.on("close", () => {
      sockets.delete(socket);
      cancelHandshake();
      connection?.end("closed");
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      const address = server.address();
      if (address === null || typeof address === "string") return reject(new Error("AudioSocket server has no TCP address"));
      resolve({
        port: address.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            for (const socket of sockets) socket.destroy();
          }),
      });
    });
  });
}
