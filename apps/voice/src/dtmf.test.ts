import { describe, expect, it } from "vitest";
import { silentLogger } from "./log";
import { createSimulatedTransport } from "./simulated-transport";
import { answerLikeWacalls, LOOPBACK_PEER, type FakeLeg } from "./testing/fake-wacalls";
import { manualTime } from "./testing/helpers";
import type { CallTransport } from "./transport";
import { openWhatsAppTransport } from "./whatsapp-transport";

/**
 * The AudioSocket already delivers caller digits to the process. These tests cover the digits crossing the
 * conversation contract, as a keypad menu requires.
 */
describe("caller keypad input", () => {
  it("delivers the keypress to the registered handler", () => {
    const transport = createSimulatedTransport();
    const pressed: string[] = [];
    transport.onDtmf?.((digit) => void pressed.push(digit));

    transport.press("1");
    transport.press("0");
    expect(pressed).toEqual(["1", "0"]);
  });

  it("suppresses input after the call ends", () => {
    const transport = createSimulatedTransport();
    const pressed: string[] = [];
    transport.onDtmf?.((digit) => void pressed.push(digit));

    transport.press("2");
    // Caller hang-up is synchronous. The agent's `hangup()` waits for pending speech to play.
    transport.callerHangup();
    transport.press("3");
    expect(pressed).toEqual(["2"]);
  });

  it("the handler is optional for channels without a keypad", async () => {
    // Compile-time check: transport without `onDtmf` is still a `CallTransport`. Making the method required
    // breaks compilation here.
    const withoutKeyboard = {
      onAudio: () => undefined,
      sendAudio: () => undefined,
      clearAudio: () => undefined,
      onHangup: () => undefined,
      hangup: async () => undefined,
      transfer: async () => undefined,
      close: async () => undefined,
    } satisfies CallTransport;
    expect("onDtmf" in withoutKeyboard).toBe(false);

    // A browser call over WhatsApp has no real keypad and leaves the capability undeclared. URA learns this
    // from the type rather than waiting for a digit.
    let leg: FakeLeg | undefined;
    const time = manualTime();
    const whatsapp = await openWhatsAppTransport(
      {
        async exchange(offer) {
          const answered = await answerLikeWacalls(offer);
          leg = answered.leg;
          return answered.answer;
        },
        async end() {},
      },
      { schedule: time.schedule, now: time.now, log: silentLogger, peerConfig: LOOPBACK_PEER },
    );
    try {
      expect(whatsapp.onDtmf).toBeUndefined();
      expect("onDtmf" in whatsapp).toBe(false);
    } finally {
      await whatsapp.close();
      await leg?.connection.close();
    }
  });
});
