import { afterEach, describe, expect, it } from "vitest";
import { startAudioSocketServer, type AudioSocketCloseReason, type AudioSocketConnection, type AudioSocketServer } from "./audiosocket";
import { audioSocketFrame, fakeAsterisk, manualTime, waitFor, type FakeAsterisk } from "./testing/helpers";

const UUID = "0f3c2a10-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
let server: AudioSocketServer | undefined;
let client: FakeAsterisk | undefined;

afterEach(async () => {
  client?.socket.destroy();
  await server?.close();
  server = undefined;
});

async function open(): Promise<{ time: ReturnType<typeof manualTime>; connections: AudioSocketConnection[]; client: FakeAsterisk }> {
  const time = manualTime();
  const connections: AudioSocketConnection[] = [];
  server = await startAudioSocketServer({ port: 0, host: "127.0.0.1", schedule: time.schedule, now: time.now, onConnection: (c) => void connections.push(c) });
  client = await fakeAsterisk(server.port);
  return { time, connections, client };
}

async function identified(): Promise<{ time: ReturnType<typeof manualTime>; connection: AudioSocketConnection; client: FakeAsterisk }> {
  const { time, connections, client } = await open();
  client.sendUuid(UUID);
  const connection = await waitFor(() => connections[0], "the connection");
  return { time, connection, client };
}

const pcm = (frames: number, fill = 1): Buffer => Buffer.alloc(frames * 320, fill);

describe("AudioSocket server", { timeout: 60_000 }, () => {
  it("identifies the call by the UUID in the first frame", async () => {
    const { connection } = await identified();
    expect(connection.id).toBe(UUID);
  });

  it("delivers caller audio that arrived before a listener was ready as well as later audio", async () => {
    const { connection, client } = await identified();
    client.send(0x10, pcm(1, 7));
    client.send(0x10, pcm(1, 8));
    const closed: AudioSocketCloseReason[] = [];
    connection.onClose((reason) => closed.push(reason));
    // DTMF follows the audio over the same connection. Its arrival means the audio already arrived.
    const digits: string[] = [];
    connection.onDtmf((digit) => digits.push(digit));
    client.send(0x03, Buffer.from("9"));
    await waitFor(() => digits.length === 1, "the DTMF digit");
    const received: Buffer[] = [];
    connection.onAudio((chunk) => received.push(chunk));
    expect(received.map((chunk) => [chunk.length, chunk[0]])).toEqual([[320, 7], [320, 8]]);
    client.send(0x10, pcm(1, 9));
    await waitFor(() => received.length === 3, "the live frame");
    expect(received[2]?.[0]).toBe(9);
    expect(digits).toEqual(["9"]);
    expect(closed).toEqual([]);
  });

  it("reconstructs a frame split across several TCP packets", async () => {
    const { connection, client } = await identified();
    const received: Buffer[] = [];
    connection.onAudio((chunk) => received.push(chunk));
    const whole = audioSocketFrame(0x10, pcm(1, 3));
    for (const [from, to] of [[0, 1], [1, 2], [2, 100], [100, 323]] as const) {
      client.raw(whole.subarray(from, to));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await waitFor(() => received.length === 1, "the reassembled frame");
    expect(received[0]).toEqual(pcm(1, 3));
  });

  it("separates multiple frames received in one packet, including the UUID", async () => {
    const { connections, client } = await open();
    const digits: string[] = [];
    client.raw(
      Buffer.concat([
        audioSocketFrame(0x01, Buffer.from(UUID.replaceAll("-", ""), "hex")),
        audioSocketFrame(0x10, pcm(1, 1)),
        audioSocketFrame(0x10, pcm(1, 2)),
        audioSocketFrame(0x03, Buffer.from("#")),
        audioSocketFrame(0x10, pcm(1, 3)),
      ]),
    );
    const connection = await waitFor(() => connections[0], "the connection");
    const received: number[] = [];
    connection.onDtmf((digit) => digits.push(digit));
    connection.onAudio((chunk) => received.push(chunk[0] ?? -1));
    await waitFor(() => received.length === 3, "three frames");
    expect(received).toEqual([1, 2, 3]);
  });

  it("closes the connection without delivering an oversized frame", async () => {
    const { connection, client } = await identified();
    const reasons: AudioSocketCloseReason[] = [];
    const received: Buffer[] = [];
    connection.onAudio((chunk) => received.push(chunk));
    connection.onClose((reason) => reasons.push(reason));
    client.raw(Buffer.from([0x10, 0xff, 0xff, 1, 2, 3]));
    await waitFor(() => client.closed, "the server to close the connection");
    expect(reasons).toEqual(["protocol_error"]);
    expect(received).toEqual([]);
  });

  it("closes a connection whose first frame is not a 16-byte UUID", async () => {
    const { connections, client } = await open();
    client.send(0x10, pcm(1));
    await waitFor(() => client.closed, "the server to close the connection");
    expect(connections).toEqual([]);
  });

  it("closes a connection that never identifies itself", async () => {
    const { time, connections, client } = await open();
    await waitFor(() => time.pending() === 1, "the handshake timer");
    time.advance(5000);
    await waitFor(() => client.closed, "the server to close the connection");
    expect(connections).toEqual([]);
  });

  it("notifies once when Asterisk sends a hang-up frame and then closes TCP", async () => {
    const { connection, client } = await identified();
    const reasons: AudioSocketCloseReason[] = [];
    connection.onClose((reason) => reasons.push(reason));
    client.hangup();
    await waitFor(() => client.closed, "the socket to close");
    await new Promise((resolve) => setImmediate(resolve));
    expect(reasons).toEqual(["hangup"]);
    // A handler registered after closure still receives the notification.
    connection.onClose((reason) => reasons.push(reason));
    expect(reasons).toEqual(["hangup", "hangup"]);
  });

  it("notifies when the connection drops unexpectedly", async () => {
    const { connection, client } = await identified();
    const reasons: AudioSocketCloseReason[] = [];
    connection.onClose((reason) => reasons.push(reason));
    client.socket.destroy();
    await waitFor(() => reasons.length > 0, "the close notice");
    expect(reasons).toEqual(["closed"]);
  });

  it("sends speech at one frame every 20 ms instead of all at once", async () => {
    const { time, connection, client } = await identified();
    // 5 and a half frames delivered in irregularly sized chunks, as a voice engine sends them.
    const speech = Buffer.concat([pcm(5, 4), Buffer.alloc(160, 4)]);
    connection.sendAudio(speech.subarray(0, 500));
    connection.sendAudio(speech.subarray(500));
    const audio = (): number => client.frames.filter((frame) => frame.type === 0x10).length;

    await waitFor(() => audio() === 1, "the first frame");
    for (let expected = 2; expected <= 5; expected++) {
      time.advance(20);
      await waitFor(() => audio() === expected, `frame ${expected}`);
    }
    // A delayed process releases only what the playback clock owes for a 60 ms stall instead of a burst.
    expect(audio()).toBe(5);

    let drained = false;
    void connection.drained().then(() => (drained = true));
    time.advance(20); // pads a half frame with silence when no new audio arrives in 20 ms
    await waitFor(() => audio() === 6, "the padded last frame");
    const last = client.frames.at(-1)?.payload;
    expect(last?.length).toBe(320);
    expect(last?.subarray(0, 160).every((byte) => byte === 4)).toBe(true);
    expect(last?.subarray(160).every((byte) => byte === 0)).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(drained).toBe(false); // o último quadro ainda está tocando
    time.advance(20);
    await waitFor(() => drained, "drained");
    expect(time.pending()).toBe(0);
  });

  it("sends at most 3 frames at once after a stall", async () => {
    const { time, connection, client } = await identified();
    connection.sendAudio(pcm(20));
    await waitFor(() => client.frames.length === 1, "the first frame");
    time.stall(200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.frames.length).toBe(1 + 3);
    // Return to normal cadence without trying to recover the delay afterward.
    time.advance(20);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.frames.length).toBe(1 + 3 + 1);
  });

  it("clearAudio discards audio that has not been sent", async () => {
    const { time, connection, client } = await identified();
    connection.sendAudio(pcm(50));
    await waitFor(() => client.frames.length === 1, "the first frame");
    time.advance(20);
    await waitFor(() => client.frames.length === 2, "the second frame");
    connection.clearAudio();
    time.advance(1000);
    await connection.drained();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.frames.length).toBe(2);
    // E a fala seguinte sai normalmente.
    connection.sendAudio(pcm(1, 6));
    await waitFor(() => client.frames.length === 3, "the next speech");
    expect(client.frames[2]?.payload[0]).toBe(6);
  });

  it("spokenMs counts sent speech frames without queued audio, tones, or padding silence", async () => {
    const { time, connection, client } = await identified();
    const audio = (): number => client.frames.filter((frame) => frame.type === 0x10).length;
    expect(connection.spokenMs()).toBe(0);
    // Queue 1 seconds of speech (50 frames) and play only the first frame.
    connection.sendAudio(pcm(50, 4));
    await waitFor(() => audio() === 1, "the first frame");
    expect(connection.spokenMs()).toBe(20);
    for (let expected = 2; expected <= 4; expected++) {
      time.advance(20);
      await waitFor(() => audio() === expected, `frame ${expected}`);
    }
    expect(connection.spokenMs()).toBe(80);
    // Play the tone before queued speech without counting it as speech.
    const tone = connection.sendTone(pcm(2, 9));
    for (let expected = 5; expected <= 6; expected++) {
      time.advance(20);
      await waitFor(() => audio() === expected, `tone frame ${expected}`);
    }
    await tone;
    expect(connection.spokenMs()).toBe(80);
    // Interruption drops the queue. Unplayed audio does not count.
    connection.clearAudio();
    time.advance(1000);
    await connection.drained();
    expect(connection.spokenMs()).toBe(80);
    // Pad half a speech frame with silence. Count 10 ms of speech rather than the frame's 20 ms.
    connection.sendAudio(Buffer.alloc(160, 5));
    time.advance(20);
    await waitFor(() => audio() === 7, "the padded frame");
    expect(connection.spokenMs()).toBe(90);
  });

  it("sends a keypad tone ahead of queued speech and keeps it when clearAudio runs", async () => {
    const { time, connection, client } = await identified();
    connection.sendAudio(pcm(10, 4));
    await waitFor(() => client.frames.length === 1, "the first speech frame");
    let played = false;
    void connection.sendTone(pcm(3, 9)).then(() => (played = true));
    // URA speaks over the agent and the engine interrupts playback. Drop speech, keep keys.
    connection.clearAudio();
    for (let expected = 2; expected <= 4; expected++) {
      time.advance(20);
      await waitFor(() => client.frames.length === expected, `frame ${expected}`);
    }
    expect(client.frames.slice(1).map((frame) => frame.payload[0])).toEqual([9, 9, 9]);
    await waitFor(() => played, "the tone to be played");
    time.advance(1000);
    await connection.drained();
    expect(client.frames.length).toBe(4);
  });

  it("rejects a tone that never played because the connection closed and does not report a keypress", async () => {
    const { connection } = await identified();
    const played = connection.sendTone(pcm(10, 9));
    connection.close();
    await expect(played).rejects.toThrow(/closed before the tone/);
    await expect(connection.sendTone(pcm(1, 9))).rejects.toThrow(/closed before the tone/);
  });

  it("close() closes TCP without a hang-up frame and does not call onClose twice", async () => {
    const { connection, client } = await identified();
    const reasons: AudioSocketCloseReason[] = [];
    connection.onClose((reason) => reasons.push(reason));
    connection.sendAudio(pcm(10));
    connection.close();
    connection.close();
    await waitFor(() => client.closed, "the socket to close");
    await connection.drained();
    expect(reasons).toEqual(["local"]);
    expect(client.frames.some((frame) => frame.type === 0x00)).toBe(false);
  });
});
