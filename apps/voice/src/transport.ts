/**
 * Schedules `fn` after `delayMs` and returns a cancel callback. Injectable so tests need not wait
 * for wall-clock time.
 */
export type Schedule = (fn: () => void, delayMs: number) => () => void;

export const realSchedule: Schedule = (fn, delayMs) => {
  const timer = setTimeout(fn, delayMs);
  return () => clearTimeout(timer);
};

/** Audio between phone transport and conversation is mono PCM16 at 8 kHz in 20 ms frames. */
export const SAMPLE_RATE = 8000;
export const FRAME_MS = 20;
export const FRAME_BYTES = 320;

/**
 * Phone transport interface as seen by `call-session.ts`. The same conversation uses Asterisk
 * (`asterisk-transport.ts`) or a simulator without a phone line (`simulated-transport.ts`).
 */
export interface CallTransport {
  /** `false` means the channel cannot transfer, as on WhatsApp. Defaults to `true`. */
  readonly canTransfer?: boolean;
  /** Caller audio. Buffer audio arriving before the first handler and deliver it on registration. */
  onAudio(handler: (pcm16_8k: Buffer) => void): void;
  /** Agent audio in chunks of any size. Send at one frame per 20 ms. */
  sendAudio(pcm16_8k: Buffer): void;
  /** Drop audio not yet played when the caller interrupts. */
  clearAudio(): void;
  /**
   * Total milliseconds of agent speech sent to the caller, excluding queued frames. Optional for
   * transports that cannot measure playout (simulated, WhatsApp, browser). Without it, the engine
   * does not trim unheard speech from history.
   */
  playedMs?(): number;
  /** Called on caller hang-up or transport loss. Does not fire for a local close. */
  onHangup(handler: () => void): void;
  /** Drain queued speech before hanging up. */
  hangup(): Promise<void>;
  /**
   * Drain pending speech before transferring to `toE164`. Without `returnIfUnanswered`, resolve
   * when the call leaves this transport. With it, on a channel supporting `canReturnFromTransfer`,
   * resolve when answered, abandoned, or `returned` with this call's audio back on the transport.
   */
  transfer(toE164: string, options?: TransferOptions): Promise<TransferOutcome | void>;
  /**
   * `true` means unanswered transfers can rejoin the conversation using `transfer` with
   * `returnIfUnanswered`. Only Asterisk supports it (Vapi · slice 5a). Missing means `false`.
   */
  readonly canReturnFromTransfer?: boolean;
  /**
   * Send keypad tones to the remote menu, resolving when the last tone is sent. Transports without
   * tones, such as WhatsApp, omit the method and the tool refuses.
   */
  sendDtmf?(digits: string): Promise<void>;
  /**
   * Caller keypress. Like `sendDtmf`, optional on channels without keypad support. Asterisk already
   * reports keys in AudioSocket (`audiosocket.ts`), but previously the conversation could not
   * receive them. This lets IVR consume keys through the same transport interface.
   */
  onDtmf?(handler: (digit: string) => void): void;
  /** Release the phone line immediately, without draining pending speech. */
  close(): Promise<void>;
}

export interface TransferOptions {
  /** If nobody answers, return the call to the conversation instead of disconnecting. */
  returnIfUnanswered?: boolean;
  /** If the conversation ended during ringing, hang up as usual when nobody answers. */
  signal?: AbortSignal;
}

/**
 * Result of transfer with `returnIfUnanswered`. `status` contains Asterisk `DIALSTATUS` or
 * `CALLER_HANGUP` when the caller abandoned ringing.
 */
export type TransferOutcome = { returned: true; status: string } | { returned: false; status: string };

/** `Dial` statuses where nobody answered and the call can return. */
export const RETURNABLE_DIAL_STATUSES: ReadonlySet<string> = new Set(["NOANSWER", "BUSY", "CONGESTION", "CHANUNAVAIL"]);

/**
 * Keypad transport. IVR (`ivr-session.ts`) requires `onDtmf` in its type so a channel without
 * keypad support, like WhatsApp, cannot be passed accidentally.
 */
export type KeypadTransport = CallTransport & Required<Pick<CallTransport, "onDtmf">>;

/**
 * Three short beeps for a caller when the engine cannot speak, such as a missing key or engine
 * failure. The voice worker has no standalone synthesis, so play a tone before transfer or hang-up.
 */
export function failureTone(): Buffer {
  const beepMs = 160;
  const gapMs = 110;
  const samples = ((beepMs + gapMs) * 3 * SAMPLE_RATE) / 1000;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const withinCycle = ((i * 1000) / SAMPLE_RATE) % (beepMs + gapMs);
    if (withinCycle < beepMs) pcm.writeInt16LE(Math.round(5000 * Math.sin((2 * Math.PI * 480 * i) / SAMPLE_RATE)), i * 2);
  }
  return pcm;
}

// ITU-T Q.23 frequencies. Each key combines one row and one column frequency.
const DTMF_ROWS = [697, 770, 852, 941];
const DTMF_COLUMNS = [1209, 1336, 1477, 1633];
const DTMF_KEYPAD = ["123A", "456B", "789C", "*0#D"];
// Per key, 100 ms of tone and 100 ms of silence. Both exceed Q.24's 40 ms minimum and align with
// five AudioSocket frames each.
const DTMF_TONE_MS = 100;
const DTMF_GAP_MS = 100;

/**
 * In-band DTMF runs as PCM audio alongside agent speech. With the channel in `AudioSocket()`, ARI
 * rejects `POST /channels/{id}/dtmf` with 409 because the channel is outside Stasis, and
 * AudioSocket does not consume outgoing keypad frames. The trunk codecs `ulaw` and `alaw` pass
 * in-band tones (`trunks.ts`). Invalid keys throw after caller input validation.
 */
export function dtmfTones(digits: string): Buffer {
  const perKey = ((DTMF_TONE_MS + DTMF_GAP_MS) * SAMPLE_RATE) / 1000;
  const toneSamples = (DTMF_TONE_MS * SAMPLE_RATE) / 1000;
  const pcm = Buffer.alloc(perKey * digits.length * 2);
  [...digits].forEach((key, index) => {
    const row = DTMF_KEYPAD.findIndex((keys) => keys.includes(key));
    if (row === -1) throw new Error(`"${key}" is not a telephone key`);
    const low = DTMF_ROWS[row] as number;
    const high = DTMF_COLUMNS[(DTMF_KEYPAD[row] as string).indexOf(key)] as number;
    for (let i = 0; i < toneSamples; i++) {
      const t = i / SAMPLE_RATE;
      pcm.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * low * t) + 8000 * Math.sin(2 * Math.PI * high * t)), (index * perKey + i) * 2);
    }
  });
  return pcm;
}
