import { VOICEMAIL_LANGUAGES } from "@deskvoice/core";
import { describe, expect, it } from "vitest";
import { voicemailNotice } from "./voicemail";

describe("recorded voicemail prompt", () => {
  it.each(VOICEMAIL_LANGUAGES)("exists in %s as mono PCM16 at 8 kHz and is one phrase long", async (language) => {
    const pcm = await voicemailNotice(language);
    const seconds = pcm.length / 2 / 8000;
    expect(seconds).toBeGreaterThan(3);
    expect(seconds).toBeLessThan(10);
    // Check that the spoken message contains audio rather than silence.
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
    expect(peak).toBeGreaterThan(5000);
  });
});
