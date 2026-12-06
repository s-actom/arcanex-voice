import { describe, expect, it } from "vitest";
import { inKeyOrder, personExitOf } from "./ivr";
import { parseRecordedSpeech, recordedSpeechWav } from "./recorded-speech";

/** A minimal WAV with the requested format and an extra chunk, such as `LIST`, before the audio. */
function wav(options: { format?: number; channels?: number; rate?: number; bits?: number; data?: Buffer; extra?: boolean } = {}): Buffer {
  const data = options.data ?? Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(options.format ?? 1, 8);
  fmt.writeUInt16LE(options.channels ?? 1, 10);
  fmt.writeUInt32LE(options.rate ?? 8000, 12);
  fmt.writeUInt32LE((options.rate ?? 8000) * 2, 16);
  fmt.writeUInt16LE(2, 20);
  fmt.writeUInt16LE(options.bits ?? 16, 22);
  const extra = options.extra ? Buffer.concat([Buffer.from("LIST", "ascii"), Buffer.from([3, 0, 0, 0]), Buffer.from("abc\0", "ascii")]) : Buffer.alloc(0);
  const dataHeader = Buffer.alloc(8);
  dataHeader.write("data", 0, "ascii");
  dataHeader.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from("WAVE", "ascii"), fmt, extra, dataHeader, data]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

describe("parseRecordedSpeech: the shared parser for recorded speech", () => {
  it("extracts 8 kHz mono PCM16 from a WAV and skips non-audio chunks", () => {
    expect(parseRecordedSpeech(wav(), "anúncio")).toEqual(Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]));
    expect(parseRecordedSpeech(wav({ extra: true }), "anúncio")).toEqual(Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]));
  });

  it("rejects formats other than 8 kHz mono PCM16 and names the expected format in the message", () => {
    for (const other of [{ rate: 44_100 }, { channels: 2 }, { bits: 8 }, { format: 3 }]) {
      expect(() => parseRecordedSpeech(wav(other), "anúncio"), JSON.stringify(other)).toThrow("anúncio is not PCM16 mono at 8000 Hz");
    }
  });

  it("reads the WAV produced by `recordedSpeechWav` and returns the same PCM", () => {
    const pcm = Buffer.from([9, 0, 8, 0, 7, 0]);
    const written = recordedSpeechWav(pcm);
    expect(written.length).toBe(44 + pcm.length);
    expect(parseRecordedSpeech(written, "anúncio")).toEqual(pcm);
  });

  it("rejects inputs other than WAV and rejects WAV files without audio", () => {
    expect(() => parseRecordedSpeech(Buffer.from("ID3\x04 isto é um MP3"), "anúncio")).toThrow("anúncio is not a WAV file");
    expect(() => parseRecordedSpeech(Buffer.alloc(4), "anúncio")).toThrow("anúncio is not a WAV file");
    expect(() => parseRecordedSpeech(wav().subarray(0, 36), "anúncio")).toThrow("anúncio has no audio");
  });
});

describe("routing to a person", () => {
  it("chooses the first `transfer` option in keypad order, with 0 after 9", () => {
    const options = [
      { digit: "#", action: "transfer" },
      { digit: "0", action: "transfer" },
      { digit: "9", action: "transfer" },
      { digit: "1", action: "agent" },
    ];
    expect(inKeyOrder(options).map((option) => option.digit)).toEqual(["1", "9", "0", "#"]);
    expect(personExitOf(options)?.digit).toBe("9");
    expect(personExitOf([{ digit: "1", action: "agent" }])).toBeUndefined();
  });
});
