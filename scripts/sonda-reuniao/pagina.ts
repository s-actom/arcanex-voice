/// <reference lib="dom" />
// Install the microphone substitute and remote audio mixer before the page loads via Playwright
// `addInitScript`. This is the slice 1 behavior defined in section 4 of
// docs/specs/2026-11-23-canal-de-reunioes.md.
//
// Replace the microphone with a WebAudio track (`MediaStreamAudioDestinationNode`) playing audio
// into the room. When requested, supply a black camera frame. Mix remote audio tracks from every
// `RTCPeerConnection` and record PCM16 at the context rate, usually 48 kHz. Read audio packet
// statistics from the connections via `getStats`.
//
// This function runs in the browser and must be self-contained.

export interface PageCapture {
  sampleRate: number;
  /** PCM16 mono, little-endian, em base64. */
  base64: string;
}

export interface RtcNumbers {
  connections: number;
  audioTracksIn: number;
  packetsSent: number;
  packetsReceived: number;
  /** `totalAudioEnergy` do `media-source`: se o que a sonda tocou chegou ao envio. */
  sentAudioEnergy: number;
}

export interface SondaNaPagina {
  play(base64: string, sampleRate: number): Promise<void>;
  startRecording(): void;
  stopRecording(): PageCapture;
  rtc(): Promise<RtcNumbers>;
}

declare global {
  interface Window {
    __sonda?: SondaNaPagina;
  }
}

export function installInPage(): void {
  let context: AudioContext | undefined;
  let microphone: MediaStreamAudioDestinationNode | undefined;
  let mixer: GainNode | undefined;
  let recording = false;
  const chunks: Int16Array[] = [];
  const connections: RTCPeerConnection[] = [];
  const keep: unknown[] = [];
  let audioTracksIn = 0;

  const audio = (): { ctx: AudioContext; mic: MediaStreamAudioDestinationNode; mix: GainNode } => {
    if (!context) {
      context = new AudioContext();
      microphone = context.createMediaStreamDestination();
      mixer = context.createGain();
      // ScriptProcessor is legacy but requires no external module, which the meeting page could
      // block for an AudioWorklet using a `blob:` URL. Connect it to zero gain because the node
      // runs only when connected.
      const tap = context.createScriptProcessor(4096, 1, 1);
      tap.onaudioprocess = (event) => {
        if (!recording) return;
        const input = event.inputBuffer.getChannelData(0);
        const out = new Int16Array(input.length);
        for (let i = 0; i < input.length; i += 1) out[i] = Math.max(-32768, Math.min(32767, Math.round(input[i]! * 32767)));
        chunks.push(out);
      };
      const mute = context.createGain();
      mute.gain.value = 0;
      mixer.connect(tap);
      tap.connect(mute);
      mute.connect(context.destination);
      keep.push(tap, mute);
    }
    return { ctx: context, mic: microphone!, mix: mixer! };
  };

  const blackVideo = (): MediaStreamTrack => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    canvas.getContext("2d")?.fillRect(0, 0, 320, 180);
    return canvas.captureStream(1).getVideoTracks()[0]!;
  };

  const devices = navigator.mediaDevices;
  if (devices) {
    devices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
      const stream = new MediaStream();
      if (constraints?.audio) stream.addTrack(audio().mic.stream.getAudioTracks()[0]!.clone());
      if (constraints?.video) stream.addTrack(blackVideo());
      return stream;
    };
  }

  const Original = window.RTCPeerConnection;
  if (Original) {
    const Wrapped = function (this: RTCPeerConnection, ...args: ConstructorParameters<typeof RTCPeerConnection>) {
      const pc = new Original(...args);
      connections.push(pc);
      pc.addEventListener("track", (event) => {
        if (event.track.kind !== "audio") return;
        audioTracksIn += 1;
        const stream = new MediaStream([event.track]);
        // Older Chrome needed a media element for a remote track before processing it in WebAudio.
        // Chromium 159 loopback did not need this. Keep the muted element until the real meeting
        // path is measured. The mixer receives the track.
        const element = new Audio();
        element.muted = true;
        element.srcObject = stream;
        void element.play().catch(() => undefined);
        const { ctx, mix } = audio();
        const source = ctx.createMediaStreamSource(stream);
        source.connect(mix);
        keep.push(element, source);
      });
      return pc;
    } as unknown as typeof RTCPeerConnection;
    Wrapped.prototype = Original.prototype;
    Object.setPrototypeOf(Wrapped, Original);
    window.RTCPeerConnection = Wrapped;
  }

  window.__sonda = {
    async play(base64, sampleRate) {
      const { ctx, mic } = audio();
      if (ctx.state === "suspended") await ctx.resume();
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      const buffer = ctx.createBuffer(1, bytes.length / 2, sampleRate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < channel.length; i += 1) channel[i] = view.getInt16(i * 2, true) / 32768;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(mic);
      await new Promise<void>((resolve) => {
        source.onended = () => resolve();
        source.start();
      });
    },
    startRecording() {
      const { ctx } = audio();
      void ctx.resume();
      chunks.length = 0;
      recording = true;
    },
    stopRecording() {
      recording = false;
      const length = chunks.reduce((n, c) => n + c.length, 0);
      const bytes = new Uint8Array(length * 2);
      const view = new DataView(bytes.buffer);
      let at = 0;
      for (const chunk of chunks) for (const s of chunk) view.setInt16((at++) * 2, s, true);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { sampleRate: audio().ctx.sampleRate, base64: btoa(binary) };
    },
    async rtc() {
      const numbers = { connections: connections.length, audioTracksIn, packetsSent: 0, packetsReceived: 0, sentAudioEnergy: 0 };
      for (const pc of connections) {
        if (pc.connectionState === "closed") continue;
        const report = await pc.getStats();
        report.forEach((s: Record<string, unknown>) => {
          if (s.kind !== "audio") return;
          if (s.type === "outbound-rtp") numbers.packetsSent += Number(s.packetsSent ?? 0);
          if (s.type === "inbound-rtp") numbers.packetsReceived += Number(s.packetsReceived ?? 0);
          if (s.type === "media-source") numbers.sentAudioEnergy += Number(s.totalAudioEnergy ?? 0);
        });
      }
      return numbers;
    },
  };
}

/**
 * Build the script text for `addInitScript`. `tsx` (esbuild) adds `__name(...)` calls, so define a
 * local `__name` before injecting. Otherwise the script silently breaks and the probe loses its
 * microphone and remote audio, as the Chromium trial on November 27, 2026 showed.
 */
export const pageScript = (): string => `(() => { const __name = (fn) => fn; (${installInPage.toString()})(); })();`;
