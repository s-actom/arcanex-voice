import { SPOKEN_LANGUAGES } from "@deskvoice/core";
import { describe, expect, it } from "vitest";
import type { CallTransport } from "./transport";
import { playUnavailable, unavailableNotice } from "./unavailable";
import { voicemailNotice } from "./voicemail";

describe("recorded service-unavailable prompt", () => {
  it.each(SPOKEN_LANGUAGES)("exists in %s as mono PCM16 at 8 kHz, is one phrase long, and is distinct from the voicemail prompt", async (language) => {
    const pcm = await unavailableNotice(language);
    const seconds = pcm.length / 2 / 8000;
    expect(seconds).toBeGreaterThan(2);
    expect(seconds).toBeLessThan(10);
    // Check that the spoken message contains audio rather than silence.
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
    expect(peak).toBeGreaterThan(5000);
    expect(pcm.equals(await voicemailNotice(language))).toBe(false);
  });

  it("plays the prompt and hangs up; if reading fails, still hangs up without throwing", async () => {
    const actions: string[] = [];
    const transport = {
      sendAudio: (pcm: Buffer) => void actions.push(`audio ${pcm.length}`),
      hangup: async () => void actions.push("hangup"),
      close: async () => void actions.push("close"),
    } as unknown as CallTransport;
    const errors: string[] = [];
    const log = (level: string, message: string) => void (level === "error" && errors.push(message));

    await playUnavailable(transport, { callId: "c1", language: "es" }, log);
    expect(actions).toEqual([`audio ${(await unavailableNotice("es")).length}`, "hangup"]);

    actions.length = 0;
    await playUnavailable(transport, { callId: "c2", language: "xx" as never }, log);
    expect(actions).toEqual(["hangup"]);
    expect(errors).toEqual(["could not play the unavailable notice; hanging up"]);
  });
});
