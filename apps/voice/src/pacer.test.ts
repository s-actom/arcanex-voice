import { describe, expect, it } from "vitest";
import { createPacer } from "./pacer";
import { manualTime } from "./testing/helpers";

const FRAME = 4;
const speech = (frames: number): Buffer => Buffer.alloc(frames * FRAME, 7);
const SILENCE = Buffer.alloc(FRAME);

function harness(options: { silence?: boolean } = {}) {
  const time = manualTime();
  const written: Buffer[] = [];
  let open = true;
  const pacer = createPacer({ schedule: time.schedule, now: time.now, frameBytes: FRAME, write: (frame) => written.push(frame), isOpen: () => open, silence: options.silence ? SILENCE : undefined });
  const kinds = (): string => written.map((frame) => (frame.equals(SILENCE) ? "." : frame.every((byte) => byte === 7) ? "s" : "?")).join("");
  return { time, written, pacer, kinds, close: () => (open = false) };
}

describe("pacer", () => {
  it("plays one chunk every 20 ms and stops when the utterance ends", () => {
    const { time, pacer, kinds } = harness();
    pacer.push(speech(3));
    expect(kinds()).toBe("s");
    time.advance(19);
    expect(kinds()).toBe("s");
    time.advance(1);
    expect(kinds()).toBe("ss");
    time.advance(100);
    expect(kinds()).toBe("sss");
    expect(time.pending()).toBe(0);
  });

  it("drained waits one tick after the final chunk because the recipient is still playing it", async () => {
    const { time, pacer } = harness();
    pacer.push(speech(2));
    let done = false;
    void pacer.drained().then(() => (done = true));
    time.advance(20);
    await Promise.resolve();
    expect(done).toBe(false);
    time.advance(20);
    await Promise.resolve();
    expect(done).toBe(true);
  });

  it("sends at most three chunks after a stall without accumulating delay", () => {
    const { time, pacer, written } = harness();
    pacer.push(speech(20));
    time.stall(200);
    expect(written).toHaveLength(4);
    time.advance(20);
    expect(written).toHaveLength(5);
  });

  it("with silent padding enabled, continues sending silence every 20 ms when there is no speech", () => {
    const { time, pacer, kinds } = harness({ silence: true });
    pacer.start();
    time.advance(5 * 60_000);
    expect(kinds()).toBe(".".repeat(15_001));
    pacer.push(speech(2));
    time.advance(60);
    expect(kinds().slice(-3)).toBe("ss.");
  });

  it("with silent padding enabled, waits for start before speech and pads the last short chunk with silence", () => {
    const { time, pacer, written } = harness({ silence: true });
    pacer.push(Buffer.alloc(FRAME + 2, 7));
    time.advance(1000);
    expect(written).toEqual([]);
    pacer.start();
    time.advance(20);
    expect(written.slice(0, 2)).toEqual([Buffer.alloc(FRAME, 7), Buffer.from([7, 7, 0, 0])]);
  });

  it("clear drops queued speech immediately while the clock continues with silence", () => {
    const { time, pacer, kinds } = harness({ silence: true });
    pacer.start();
    pacer.push(speech(50));
    time.advance(40);
    pacer.clear();
    time.advance(60);
    expect(kinds()).toBe(".ss...");
  });

  it("clear releases anyone awaiting new speech before playback picks it up", async () => {
    const { time, pacer } = harness({ silence: true });
    pacer.start();
    time.advance(10);
    pacer.push(speech(50));
    let done = false;
    const drained = pacer.drained().then(() => (done = true));
    pacer.clear();
    await Promise.resolve();
    expect(done).toBe(true);
    time.advance(20);
    await drained;
  });

  it("stops when the transport closes and resolves pending playback waits", async () => {
    const { time, pacer, written, close } = harness({ silence: true });
    pacer.start();
    pacer.push(speech(50));
    const drained = pacer.drained();
    close();
    time.advance(20);
    await drained;
    const count = written.length;
    time.advance(1000);
    expect(written).toHaveLength(count);
    expect(time.pending()).toBe(0);
  });
});
