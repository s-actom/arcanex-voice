import { resample } from "@deskvoice/voice-engine";
import { afterEach, describe, expect, it } from "vitest";
import { silentLogger } from "./log";
import { answerLikeWacalls, LOOPBACK_PEER, type FakeLeg } from "./testing/fake-wacalls";
import { manualTime, waitFor } from "./testing/helpers";
import { openWhatsAppTransport, type CallerAudio, type WhatsAppTransport } from "./whatsapp-transport";

// Test the WebRTC peer contract for WaCalls using a Werift peer that behaves like its Pion peer
// (`answerLikeWacalls`). It answers the offer and receives a `pcm` channel carrying mono PCM16 at 16 kHz.
const FRAME_16K = 640;

function tone(samples: number, rate: number, hz = 400): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / rate)), i * 2);
  return pcm;
}
const isSilence = (frame: Buffer): boolean => frame.every((byte) => byte === 0);

const open: Array<{ transport: WhatsAppTransport; leg: FakeLeg }> = [];
afterEach(async () => {
  for (const { transport, leg } of open.splice(0)) {
    await transport.close();
    await leg.connection.close();
  }
});

async function connect(report?: (heard: CallerAudio, ends: string[]) => void) {
  const time = manualTime();
  let leg: FakeLeg | undefined;
  const ends: string[] = [];
  const released: CallerAudio[] = [];
  const transport = await openWhatsAppTransport(
    {
      async exchange(offer) {
        const answered = await answerLikeWacalls(offer);
        leg = answered.leg;
        return answered.answer;
      },
      async end() {
        ends.push("DELETE");
      },
    },
    { schedule: time.schedule, now: time.now, log: silentLogger, peerConfig: LOOPBACK_PEER, onReleased: (heard) => (report ? report(heard, ends) : void released.push(heard)) },
  );
  if (!leg) throw new Error("no fake leg");
  const fake = leg;
  open.push({ transport, leg: fake });
  await waitFor(() => fake.channel?.readyState === "open", "the pcm channel to open");
  const heard: Buffer[] = [];
  transport.onAudio((pcm) => heard.push(pcm));
  let hungUp = 0;
  transport.onHangup(() => (hungUp += 1));
  return { time, transport, fake, ends, heard, released, hungUp: () => hungUp };
}

/** WaCalls reports `connected` and the first silent chunk crosses. Begin counting there. */
async function started(context: Awaited<ReturnType<typeof connect>>): Promise<void> {
  context.transport.mediaConnected();
  await waitFor(() => context.fake.received.length === 1, "the first frame");
}

/** Advance the clock by 20 every 20 ms and wait for each chunk to cross loopback. */
async function play(context: Awaited<ReturnType<typeof connect>>, ms: number): Promise<void> {
  const target = context.fake.received.length + ms / 20;
  for (let elapsed = 0; elapsed < ms; elapsed += 20) context.time.advance(20);
  await waitFor(() => context.fake.received.length >= target, `${ms / 20} more frames`);
}

describe("WhatsApp transport with a WaCalls peer", { timeout: 30_000 }, () => {
  it("converts incoming caller audio from 16 kHz to 8 kHz for conversation", async () => {
    const context = await connect();
    const caller = tone(960, 16_000);
    context.fake.channel?.send(caller);
    await waitFor(() => context.heard.length === 1, "the caller audio");
    expect(context.heard[0]).toEqual(resample(caller, 16_000, 8000));
    expect(context.heard[0]).toHaveLength(960);
  });

  it("when the phone stops sending audio after the caller becomes quiet, feeds silence to the conversation and lets the turn detector see speech end", async () => {
    const context = await connect();
    await started(context);
    const caller = tone(960, 16_000);
    context.fake.channel?.send(caller);
    await waitFor(() => context.heard.length === 1, "the caller audio");
    // No audio from the phone for 600 ms. After 100 ms, generate one silent chunk every 20 ms.
    for (let elapsed = 0; elapsed < 600; elapsed += 20) context.time.advance(20);
    const filled = context.heard.slice(1);
    expect(filled).toHaveLength(26);
    for (const frame of filled) expect(frame.equals(Buffer.alloc(320))).toBe(true);
    // When audio returns, stop generating silence.
    context.fake.channel?.send(caller);
    await waitFor(() => context.heard.length === 28, "the caller audio again");
    context.time.advance(80);
    expect(context.heard).toHaveLength(28);
  });

  it("sends nothing before WaCalls reports connected, so the greeting survives its 240 ms buffer", async () => {
    const context = await connect();
    context.transport.sendAudio(tone(1600, 8000));
    context.time.advance(2000);
    // Without a scheduled cadence tick, no write reaches the channel.
    expect(context.time.pending()).toBe(0);
    expect(context.fake.received).toEqual([]);
    context.transport.mediaConnected();
    await waitFor(() => context.fake.received.length === 1, "the first frame");
    expect(context.fake.received[0]).toEqual(resample(tone(1600, 8000), 8000, 16_000).subarray(0, FRAME_16K));
  });

  it("converts speech to 16 kHz and sends one 20 ms chunk per clock tick, without advancing ahead of the clock", async () => {
    const context = await connect();
    await started(context);
    // Send one second of speech at once. The channel is ordered, so any early write would appear before the
    // final chunk and make the count exceed 51.
    const speech = tone(8000, 8000);
    context.transport.sendAudio(speech);
    await play(context, 1000);
    expect(context.fake.received).toHaveLength(51);
    for (const frame of context.fake.received) expect(frame).toHaveLength(FRAME_16K);
    expect(Buffer.concat(context.fake.received.slice(1))).toEqual(resample(speech, 8000, 16_000));
  });

  it("sends silence every 20 ms for over 5 s while the agent listens", async () => {
    const context = await connect();
    await started(context);
    await play(context, 6000);
    expect(context.fake.received).toHaveLength(301);
    expect(context.fake.received.every(isSilence)).toBe(true);
  });

  it("finishes each utterance with silence and does not wait for the next utterance to play the end", async () => {
    const context = await connect();
    await started(context);
    // 25 ms at 8 kHz gives one full chunk plus a quarter chunk.
    context.transport.sendAudio(tone(200, 8000));
    await play(context, 60);
    const [, first, tail, after] = context.fake.received;
    expect(isSilence(first ?? Buffer.alloc(0))).toBe(false);
    expect(tail?.subarray(0, 160).every((byte) => byte === 0)).toBe(false);
    expect(tail?.subarray(160).every((byte) => byte === 0)).toBe(true);
    expect(after && isSilence(after)).toBe(true);
  });

  it("clear cuts the audio at once and sends silence afterward", async () => {
    const context = await connect();
    await started(context);
    context.transport.sendAudio(tone(8000, 8000));
    await play(context, 60);
    context.transport.clearAudio();
    await play(context, 200);
    const frames = context.fake.received;
    expect(frames.slice(1, 4).some(isSilence)).toBe(false);
    expect(frames.slice(4).every(isSilence)).toBe(true);
  });

  it("tells the conversation when the caller hung up and closes without sending a duplicate WaCalls hang-up", async () => {
    const context = await connect();
    context.transport.remoteEnded();
    expect(context.hungUp()).toBe(1);
    await context.transport.close();
    expect(context.ends).toEqual([]);
  });

  it("on agent hang-up, drains pending speech before hanging up in WaCalls", async () => {
    const context = await connect();
    await started(context);
    context.transport.sendAudio(tone(800, 8000));
    let done = false;
    const hangup = context.transport.hangup().then(() => (done = true));
    await play(context, 100);
    expect(done).toBe(false);
    expect(context.ends).toEqual([]);
    context.time.advance(20);
    await hangup;
    expect(context.ends).toEqual(["DELETE"]);
    expect(context.hungUp()).toBe(0);
    await waitFor(() => context.fake.connection.connectionState === "closed" || context.fake.channel?.readyState === "closed", "the WebRTC leg to close");
  });

  it("releases the call at the cap if the agent hangs up before WaCalls sends connected and it never arrives", async () => {
    const context = await connect();
    context.transport.sendAudio(tone(800, 8000));
    let done = false;
    const hangup = context.transport.hangup().then(() => (done = true));
    context.time.advance(4_980);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(done).toBe(false);
    context.time.advance(20);
    await hangup;
    expect(context.ends).toEqual(["DELETE"]);
  });

  it("if connected arrives after agent hang-up, plays pending speech before releasing the call", async () => {
    const context = await connect();
    await waitFor(() => context.fake.channel?.readyState === "open", "the data channel to open");
    context.transport.sendAudio(tone(800, 2000));
    let done = false;
    const hangup = context.transport.hangup().then(() => (done = true));
    expect(done).toBe(false);
    context.transport.mediaConnected();
    await waitFor(() => context.fake.received.length >= 1, "the first frame");
    // Speech lasts 125 ms. Advance the clock until hang-up completes, with a bound well below 5 seconds.
    for (let elapsed = 0; elapsed < 1_000 && !done; elapsed += 20) {
      context.time.advance(20);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await hangup;
    expect(context.ends).toEqual(["DELETE"]);
    expect(context.fake.received.some((frame) => !isSilence(frame))).toBe(true);
  });

  it("closing locally releases the WaCalls call without telling the conversation the caller hung up", async () => {
    const context = await connect();
    await started(context);
    await context.transport.close();
    expect(context.ends).toEqual(["DELETE"]);
    expect(context.hungUp()).toBe(0);
  });

  it("on WebRTC drop, notifies the conversation and closes the WaCalls call so it does not hold for 30 s", async () => {
    const context = await connect();
    await context.fake.connection.close();
    await waitFor(() => context.hungUp() === 1, "the hangup");
    await context.transport.close();
    expect(context.ends).toEqual(["DELETE"]);
    expect(context.transport.canTransfer).toBe(false);
  });
});

// DESA-591: count real caller input from raw channel messages rather than audio delivered to the
// conversation, which also gets generated silence during pauses (`fillCallerGaps`).
describe("WhatsApp caller audio from raw received messages", { timeout: 30_000 }, () => {
  it("after 12 s connected without input, the conversation gets generated silence and the raw counts remain zero", async () => {
    const context = await connect();
    context.transport.mediaConnected();
    context.time.advance(12_000);
    // Padding generated hundreds of silent chunks and none count as received input.
    expect(context.heard.length).toBeGreaterThan(500);
    await context.transport.close();
    expect(context.released).toEqual([{ messages: 0, samples: 0, nonZero: 0, connectedMs: 12_000 }]);
  });

  it("with only zeros, counts messages and samples without any nonzero samples", async () => {
    const context = await connect();
    context.transport.mediaConnected();
    for (let i = 0; i < 3; i++) context.fake.channel?.send(Buffer.alloc(FRAME_16K));
    await waitFor(() => context.heard.length >= 3, "the zeros");
    context.time.advance(11_000);
    await context.transport.close();
    expect(context.released).toEqual([{ messages: 3, samples: 960, nonZero: 0, connectedMs: 11_000 }]);
  });

  it("counts a nonzero sample after connected and ignores samples before it", async () => {
    const context = await connect();
    context.fake.channel?.send(tone(320, 16_000));
    await waitFor(() => context.heard.length === 1, "the audio before connected");
    context.transport.mediaConnected();
    const one = Buffer.alloc(FRAME_16K);
    one.writeInt16LE(1, 100);
    context.fake.channel?.send(one);
    await waitFor(() => context.heard.length === 2, "the one sample");
    context.time.advance(15_000);
    await context.transport.close();
    expect(context.released).toEqual([{ messages: 1, samples: 320, nonZero: 1, connectedMs: 15_000 }]);
  });

  it("stops connected time when the caller leaves rather than when the conversation later releases the leg", async () => {
    const context = await connect();
    context.transport.mediaConnected();
    context.time.advance(4_000);
    context.transport.remoteEnded();
    context.time.advance(30_000);
    await context.transport.close();
    expect(context.released).toEqual([{ messages: 0, samples: 0, nonZero: 0, connectedMs: 4_000 }]);
  });

  it("without connected, records null duration and notifies once even if released twice", async () => {
    const context = await connect();
    context.time.advance(20_000);
    await context.transport.close();
    await context.transport.close();
    expect(context.released).toEqual([{ messages: 0, samples: 0, nonZero: 0, connectedMs: null }]);
  });

  it("emits counts after releasing the leg in WaCalls, and a receiver error cannot keep the leg open", async () => {
    const reported = await connect((_heard, ends) => void ends.push("reported"));
    await started(reported);
    await reported.transport.close();
    expect(reported.ends).toEqual(["DELETE", "reported"]);

    const failing = await connect(() => {
      throw new Error("the recorder broke");
    });
    await started(failing);
    await expect(failing.transport.close()).resolves.toBeUndefined();
    expect(failing.ends).toEqual(["DELETE"]);
    await waitFor(() => failing.fake.channel?.readyState === "closed", "the pcm channel to close");
  });
});
