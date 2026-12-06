import { resample } from "@deskvoice/voice-engine";
import { RTCPeerConnection, type PeerConfig } from "werift";
import { messageOf, type Logger } from "./log";
import { createPacer } from "./pacer";
import { FRAME_MS, SAMPLE_RATE, type CallTransport, type Schedule } from "./transport";

/**
 * WaCalls sends mono PCM16 LE at 16 kHz in both directions over the WebRTC data channel labeled
 * `pcm` (`internal/app/session/bridge.go:12-14, 37-47`, commit `d16a076`).
 */
export const WHATSAPP_SAMPLE_RATE = 16_000;
export const PCM_CHANNEL = "pcm";
const WHATSAPP_FRAME_BYTES = (WHATSAPP_SAMPLE_RATE / 1000) * FRAME_MS * 2;
const SILENCE = Buffer.alloc(WHATSAPP_FRAME_BYTES);
// Buffer at most 5 s of caller audio at 8 kHz while the companion voice engine opens.
const MAX_HELD_BYTES = 5 * 16_000;
/**
 * No channel audio arrives during pauses in caller speech. Recordings checked on 13/11/2026 showed
 * exact zeros because `recording.ts` pads time without input. WaCalls relays what arrives
 * (`audio.go`, `handleInbound`). The phone likely stops sending in silence, but that was not
 * measured at WaCalls. With no frames, the engine's turn detector misses end of speech and reply
 * time was 4 to 5 s versus under 2 s from the dashboard. After this wait without audio, feed
 * silence to the conversation.
 */
const CALLER_GAP_MS = 100;
/**
 * Maximum hang-up wait for `connected` so final speech can play. A rejected engine key may fail
 * before that event.
 */
const MEDIA_WAIT_MS = 5_000;
const CALLER_SILENCE = Buffer.alloc((SAMPLE_RATE / 1000) * FRAME_MS * 2);

/**
 * The peer and WaCalls share an internal Compose network. Disable external STUN, since the library
 * defaults to a Google server, and use only container address candidates.
 */
export const PEER_CONFIG: Partial<PeerConfig> = { iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false, iceUseTcp: false };

/** WaCalls call information required by this transport. */
export interface WhatsAppLeg {
  /** Entrega a oferta SDP ao WaCalls e devolve a resposta. */
  exchange(offerSdp: string): Promise<string>;
  /** Hangs up the call in WaCalls. */
  end(): Promise<void>;
}

export interface WhatsAppTransport extends CallTransport {
  /** WaCalls reported `connected`. The WhatsApp audio leg is ready for playback. */
  mediaConnected(): void;
  /** WhatsApp ended the call by caller hang-up or WaCalls closure. */
  remoteEnded(): void;
}

/**
 * Count caller input on `pcm` between `connected` and leg end from the raw messages, before
 * conversion to 8 kHz or silence inserted by `fillCallerGaps`. This distinguishes absent audio from
 * received silence, since the recorder stores exact zeros in both cases.
 */
export interface CallerAudio {
  /** Received binary messages. */
  messages: number;
  /** Amostras PCM16 nelas. */
  samples: number;
  /** Number of samples whose value is not 0. */
  nonZero: number;
  /**
   * Elapsed time from `connected` until caller hang-up or local release. `null` when `connected`
   * never arrived.
   */
  connectedMs: number | null;
}

export interface WhatsAppTransportOptions {
  schedule: Schedule;
  /** Monotonic clock in milliseconds for pacing. */
  now: () => number;
  log: Logger;
  /** Called once when the leg releases, with caller audio counts. */
  onReleased?: (heard: CallerAudio) => void;
  /** Test only: the fake peer listens on loopback. */
  peerConfig?: Partial<PeerConfig>;
}

/**
 * WhatsApp `CallTransport`. This process acts as the WaCalls browser client: open WebRTC, create
 * `pcm`, and convert between WaCalls at 16 kHz and the engine at 8 kHz. Pace agent speech in
 * realtime because WaCalls keeps at most 240 ms and drops the oldest audio
 * (`internal/voip/extension/audio/audio.go:71-81`). Send silence between utterances to flush the
 * tail, since WaCalls encodes full 60 ms frames only. Its WhatsApp leg handles its own idle silence
 * when it has no media (`audio.go:101-127`) and otherwise closes after 5 s without media. Wait for
 * WaCalls `connected` before sending speech, or the greeting will be cut to the last 240 ms. The
 * call bypasses Asterisk and WaCalls has no transfer support (design decision 6A), so the
 * conversation checks `canTransfer` and never requests it.
 */
export async function openWhatsAppTransport(leg: WhatsAppLeg, options: WhatsAppTransportOptions): Promise<WhatsAppTransport> {
  const { log } = options;
  const peer = new RTCPeerConnection({ ...PEER_CONFIG, ...options.peerConfig });
  // Ordered and reliable, like the WaCalls client (`client/src/lib/call/audio-channel.ts`).
  const channel = peer.createDataChannel(PCM_CHANNEL, { ordered: true });

  let audioHandler: ((pcm: Buffer) => void) | undefined;
  let hangupHandler: (() => void) | undefined;
  let held: Buffer[] = [];
  let heldBytes = 0;
  let mediaUp = false;
  let left = false;
  let remoteGone = false;
  let released: Promise<void> | undefined;
  // Mark local closure before `peer.close()`. werift 0.28 sets the connection to `closed`
  // synchronously in `close()` before `released` gets its promise. Without the flag, `callerLeft`
  // would report caller hang-up, against the `onHangup` contract.
  let closing = false;
  let lastHeard = 0;
  const heard = { messages: 0, samples: 0, nonZero: 0 };
  let connectedAt: number | undefined;
  let endedAt: number | undefined;
  let cancelFill: (() => void) | undefined;
  let mediaWaiters: (() => void)[] = [];
  const wakeMediaWaiters = (): void => {
    for (const wake of mediaWaiters.splice(0)) wake();
  };
  /** Wait until `connected`, caller hang-up, or timeout, whichever comes first. */
  const untilMedia = (): Promise<void> =>
    mediaUp || left || released
      ? Promise.resolve()
      : new Promise((resolve) => {
          const cancel = options.schedule(done, MEDIA_WAIT_MS);
          function done(): void {
            cancel();
            mediaWaiters = mediaWaiters.filter((wake) => wake !== done);
            resolve();
          }
          mediaWaiters.push(done);
        });

  const open = (): boolean => !left && released === undefined && channel.readyState === "open";
  const pacer = createPacer({ schedule: options.schedule, now: options.now, frameBytes: WHATSAPP_FRAME_BYTES, silence: SILENCE, isOpen: open, write: (frame) => channel.send(frame) });
  const startIfReady = (): void => {
    if (mediaUp && open()) pacer.start();
  };
  // shortcut: a 20 ms timer does not compensate for drift. A delayed tick slightly shortens
  // generated silence within the turn detector's tolerance. Use `pacer` time accounting if drift
  // causes a detectable gap.
  const fillCallerGaps = (): void => {
    cancelFill = options.schedule(() => {
      if (left || released) return;
      if (audioHandler && options.now() - lastHeard >= CALLER_GAP_MS) audioHandler(CALLER_SILENCE);
      fillCallerGaps();
    }, FRAME_MS);
  };

  /** Notify the conversation once on caller hang-up or leg failure. `close` releases the leg. */
  const callerLeft = (): void => {
    if (left || closing) return;
    left = true;
    endedAt ??= options.now();
    held = [];
    pacer.stop();
    cancelFill?.();
    wakeMediaWaiters();
    hangupHandler?.();
  };

  /**
   * Release the leg by stopping pacing, closing the connection, and hanging up in WaCalls if the
   * call still exists.
   */
  const release = (): Promise<void> =>
    (released ??= (async () => {
      closing = true;
      endedAt ??= options.now();
      pacer.stop();
      cancelFill?.();
      wakeMediaWaiters();
      const outcome: CallerAudio = { ...heard, connectedMs: connectedAt === undefined ? null : endedAt - connectedAt };
      await peer.close().catch((error: unknown) => log("error", "could not close the WhatsApp peer connection", { error: messageOf(error) }));
      if (!remoteGone) await leg.end().catch((error: unknown) => log("error", "could not end the call in WaCalls", { error: messageOf(error) }));
      // Call the audio counter after release and handle its error so a receiver cannot leave the
      // leg open.
      try {
        options.onReleased?.(outcome);
      } catch (error) {
        log("error", "could not report the caller audio of a WhatsApp call", { error: messageOf(error) });
      }
    })());

  channel.stateChange.subscribe((state) => {
    if (state === "open") startIfReady();
    else if (state === "closed") callerLeft();
  });
  channel.onMessage.subscribe((data) => {
    if (typeof data === "string" || left) return;
    // Ignore a trailing partial sample because a PCM16 sample is two bytes.
    const raw = data.subarray(0, data.length - (data.length % 2));
    if (connectedAt !== undefined && !closing) {
      heard.messages += 1;
      heard.samples += raw.length / 2;
      for (let at = 0; at < raw.length; at += 2) if (raw.readInt16LE(at) !== 0) heard.nonZero += 1;
    }
    if (raw.length === 0) return;
    lastHeard = options.now();
    const pcm = resample(raw, WHATSAPP_SAMPLE_RATE, SAMPLE_RATE);
    if (audioHandler) audioHandler(pcm);
    else if (heldBytes + pcm.length <= MAX_HELD_BYTES) {
      held.push(pcm);
      heldBytes += pcm.length;
    }
  });
  peer.connectionStateChange.subscribe((state) => {
    // WaCalls waits 30 s for another offer after losing its peer (`session.go:55-57`). This
    // transport does not make a new offer, so notify the conversation immediately and let `close`
    // hang up in WaCalls.
    if (state === "failed" || state === "closed") callerLeft();
  });

  try {
    // Gather candidates before signaling. `setLocalDescription` waits for gathering, as in the
    // WaCalls client.
    await peer.setLocalDescription(await peer.createOffer());
    const offer = peer.localDescription?.sdp;
    if (!offer) throw new Error("The WebRTC offer has no SDP");
    await peer.setRemoteDescription({ type: "answer", sdp: await leg.exchange(offer) });
  } catch (error) {
    await peer.close().catch((closing: unknown) => log("error", "could not close a WhatsApp peer connection that never opened", { error: messageOf(closing) }));
    throw error;
  }

  return {
    canTransfer: false,
    onAudio(handler) {
      audioHandler = handler;
      for (const pcm of held.splice(0)) handler(pcm);
      heldBytes = 0;
    },
    sendAudio(pcm) {
      if (!left && released === undefined && pcm.length > 0) pacer.push(resample(pcm, SAMPLE_RATE, WHATSAPP_SAMPLE_RATE));
    },
    clearAudio: () => pacer.clear(),
    onHangup(handler) {
      hangupHandler = handler;
      if (left) handler();
    },
    // Wait for `connected` before writing speech to the leg. Time out so a missing WaCalls event
    // cannot hold the call forever.
    async hangup() {
      await untilMedia();
      if (mediaUp) await pacer.drained();
      await release();
    },
    // Normally unused because `canTransfer` is false. If invoked, end the call instead of leaving
    // it stuck.
    async transfer() {
      await untilMedia();
      if (mediaUp) await pacer.drained();
      await release();
    },
    close: release,
    mediaConnected() {
      if (!mediaUp && !left && !released) {
        lastHeard = options.now();
        connectedAt = lastHeard;
        fillCallerGaps();
      }
      mediaUp = true;
      startIfReady();
      wakeMediaWaiters();
    },
    remoteEnded() {
      remoteGone = true;
      callerLeft();
    },
  };
}
