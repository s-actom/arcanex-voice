import { CAPTURE_PROCESSOR, CAPTURE_WORKLET_SOURCE } from "./capture-worklet";
import { VOICE_RATE, createFramer, createPcmDecoder, createResampler, floatToPcm16, pcm16ToFloat, rms } from "./pcm";

export type MicProblem = "insecure" | "denied" | "no_device" | "unavailable";
export class MicError extends Error {
  constructor(readonly problem: MicProblem) {
    super(problem);
  }
}

/** Request the microphone. Each failure has its own code so the panel can explain what to do. */
export async function openMicrophone(): Promise<MediaStream> {
  // The browser exposes the microphone only over HTTPS or on localhost.
  if (!window.isSecureContext) throw new MicError("insecure");
  if (!navigator.mediaDevices?.getUserMedia) throw new MicError("unavailable");
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") throw new MicError("denied");
    if (name === "NotFoundError" || name === "OverconstrainedError") throw new MicError("no_device");
    throw new MicError("unavailable");
  }
}

export type CallEnd = { status: string; reason: string } | { problem: "connection_lost" | "session_expired" };

export interface VoiceCallHandlers {
  /** The agent answered and the conversation is underway. */
  onReady(): void;
  onEnded(end: CallEnd): void;
  /** Cerca de dez vezes por segundo: nível do microfone (0 a 1) e se há fala do agente tocando. */
  onMeter(meter: { micLevel: number; agentSpeaking: boolean }): void;
}

export interface VoiceCall {
  setMuted(muted: boolean): void;
  hangup(): void;
  /** Release the microphone, audio, and connection. Safe to call more than once. */
  dispose(): void;
}

// Buffer briefly before playing the first chunk after silence. This absorbs network jitter without
// noticeable delay.
const LEAD_SECONDS = 0.06;
// Upper limit for scheduled playback. The agent can deliver speech faster than it plays, so allow a long
// utterance. When the queue exceeds this limit, drop new chunks to keep latency from growing indefinitely.
const MAX_QUEUE_SECONDS = 20;
const METER_MS = 100;
// End the call locally even if the server does not acknowledge the hang-up.
const HANGUP_GRACE_MS = 2500;

function parseMessage(text: string): { type?: unknown; status?: unknown; reason?: unknown } {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? value : {};
  } catch {
    return {};
  }
}

/**
 * Connect the microphone to the voice process and the agent's speech to the speaker.
 *
 * Capture microphone blocks, resample to 8000 Hz, and send 20 ms frames over the connection. Schedule each
 * received chunk on the audio clock immediately after the previous chunk to prevent clicks and accumulating
 * delay.
 */
export async function startVoiceCall(stream: MediaStream, url: string, handlers: VoiceCallHandlers): Promise<VoiceCall> {
  const context = new AudioContext();
  const moduleUrl = URL.createObjectURL(new Blob([CAPTURE_WORKLET_SOURCE], { type: "text/javascript" }));
  try {
    await context.audioWorklet.addModule(moduleUrl);
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
  // Do not wait. A suspended audio context resumes only after a user gesture. Waiting here could leave the
  // panel stuck in "conectando" if the browser takes time to resume it.
  void context.resume();

  const capture = new AudioWorkletNode(context, CAPTURE_PROCESSOR, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
  // The capture node only runs when connected to the output. Zero gain keeps the microphone audio from
  // playing through the speakers.
  const silence = context.createGain();
  silence.gain.value = 0;
  context.createMediaStreamSource(stream).connect(capture).connect(silence).connect(context.destination);

  const downsample = createResampler(context.sampleRate, VOICE_RATE);
  const upsample = createResampler(VOICE_RATE, context.sampleRate);
  const frame = createFramer();
  const decode = createPcmDecoder();
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";

  const playing = new Set<AudioBufferSourceNode>();
  let playUntil = 0;
  let muted = false;
  let level = 0;
  let finished = false;
  let disposed = false;

  capture.port.onmessage = (event: MessageEvent<Float32Array>) => {
    const block = event.data;
    level = muted ? 0 : Math.max(rms(block), level * 0.85);
    // When muted, send silence at the same cadence to keep the connection alive. This way, the agent never
    // "hears" a gap.
    const voice = downsample(muted ? new Float32Array(block.length) : block);
    if (socket.readyState !== WebSocket.OPEN) return;
    for (const bytes of frame(floatToPcm16(voice))) socket.send(bytes);
  };

  const play = (chunk: ArrayBuffer): void => {
    const samples = upsample(pcm16ToFloat(decode(chunk)));
    if (samples.length === 0 || context.state === "closed") return;
    const now = context.currentTime;
    if (playUntil < now + LEAD_SECONDS) playUntil = now + LEAD_SECONDS;
    if (playUntil - now > MAX_QUEUE_SECONDS) return;
    const buffer = context.createBuffer(1, samples.length, context.sampleRate);
    buffer.copyToChannel(samples, 0);
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(context.destination);
    node.onended = () => playing.delete(node);
    node.start(playUntil);
    playing.add(node);
    playUntil += buffer.duration;
  };

  // When the caller interrupts, immediately discard the agent's pending audio.
  const clear = (): void => {
    for (const node of playing) {
      node.onended = null;
      node.stop();
    }
    playing.clear();
    playUntil = 0;
  };

  const meter = setInterval(() => handlers.onMeter({ micLevel: level, agentSpeaking: context.state !== "closed" && context.currentTime < playUntil }), METER_MS);

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearInterval(meter);
    window.removeEventListener("pagehide", leave);
    capture.port.onmessage = null;
    for (const track of stream.getTracks()) track.stop();
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
    if (context.state !== "closed") void context.close();
  };

  const finish = (end: CallEnd): void => {
    if (finished) return;
    finished = true;
    // Stop the microphone immediately and finish playing the agent's pending audio, including its goodbye.
    for (const track of stream.getTracks()) track.stop();
    const remaining = context.state === "closed" ? 0 : Math.max(0, playUntil - context.currentTime);
    setTimeout(dispose, Math.min(remaining, MAX_QUEUE_SECONDS) * 1000);
    handlers.onEnded(end);
  };

  const hangup = (): void => {
    if (finished) return;
    clear();
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "hangup" }));
    setTimeout(() => finish({ status: "completed", reason: "caller_hangup" }), HANGUP_GRACE_MS);
  };

  // Closing the tab or leaving the page hangs up the call so the agent cannot continue without a listener.
  function leave(): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "hangup" }));
    dispose();
  }
  window.addEventListener("pagehide", leave);

  socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
    if (typeof event.data !== "string") return play(event.data);
    const message = parseMessage(event.data);
    if (message.type === "ready") handlers.onReady();
    else if (message.type === "clear") clear();
    else if (message.type === "ended") finish({ status: String(message.status ?? "completed"), reason: String(message.reason ?? "") });
  };
  // A close with no reason means the invitation expired (4401) or the connection dropped.
  socket.onclose = (event) => finish({ problem: event.code === 4401 ? "session_expired" : "connection_lost" });

  return {
    setMuted(next) {
      muted = next;
    },
    hangup,
    dispose() {
      if (!finished && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "hangup" }));
      finished = true;
      dispose();
    },
  };
}
