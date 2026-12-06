// Fixed speech uses one language normalizer even when a configured tag includes a region.
import { DEFAULT_SPOKEN_LANGUAGE, spokenLanguageOf, voicemailLanguageOf } from "@deskvoice/core";
import { describe, expect, it } from "vitest";
import { AGENDA_WAIT_LINES, agendaWaitLine, speakSlot } from "../../../packages/tools/src/agenda-speech";
import { HANDOFF_GREETINGS, handoffGreetingFor } from "./call-session";
import { recordingNoticeOf } from "./session-config";
import { voicemailNotice } from "./voicemail";

/** The voicemail audio a caller hears after their language is normalized. */
const notice = (language: string) => voicemailNotice(voicemailLanguageOf(language));

/** The appointment time spoken in the agent’s language and the schedule’s time zone. */
const appointmentTime = (language: string) => speakSlot("2026-11-18T09:00:00-05:00", "America/New_York", language);

describe("fixed speech uses the selected language with or without a region tag", () => {
  it("plays the voicemail, handoff and scheduling lines in English for en-US", async () => {
    expect(voicemailLanguageOf("en-US")).toBe("en");
    expect(await notice("en-US")).toEqual(await voicemailNotice("en"));
    expect(handoffGreetingFor("en-US")).toBe(HANDOFF_GREETINGS.en);
    expect(agendaWaitLine("checking", "en-US")).toBe("One moment, I'm checking the schedule.");
    expect(agendaWaitLine("booking", "en-US")).toBe("One moment, I'm booking that for you.");
    expect(agendaWaitLine("rescheduling", "en-US")).toBe("One moment, I'm rescheduling that for you.");
    expect(appointmentTime("en-US")).toBe("Wednesday, 11/18, 9:00 AM");
  });

  it("plays the voicemail, handoff and scheduling lines in Spanish for es-MX", async () => {
    expect(voicemailLanguageOf("es-MX")).toBe("es");
    expect(await notice("es-MX")).toEqual(await voicemailNotice("es"));
    expect(handoffGreetingFor("es-MX")).toBe(HANDOFF_GREETINGS.es);
    expect(agendaWaitLine("checking", "es-MX")).toBe("Un momento, estoy revisando la agenda.");
    expect(agendaWaitLine("booking", "es-MX")).toBe("Un momento, estoy agendando.");
    expect(agendaWaitLine("rescheduling", "es-MX")).toBe("Un momento, estoy cambiando la cita.");
    expect(appointmentTime("es-MX")).toBe("miércoles, 18/11, 09:00");
  });

  it("preserves the original Portuguese, English and Spanish lines", async () => {
    expect(HANDOFF_GREETINGS["pt-BR"]).toBe("Oi, vou continuar o seu atendimento a partir daqui.");
    expect(HANDOFF_GREETINGS.en).toBe("Hi, I'll take it from here and continue helping you.");
    expect(HANDOFF_GREETINGS.es).toBe("Hola, voy a continuar con su atención a partir de aquí.");
    expect(AGENDA_WAIT_LINES["pt-BR"]).toEqual({
      checking: "Um instante, estou conferindo a agenda.",
      booking: "Um instante, estou marcando.",
      rescheduling: "Um instante, estou remarcando.",
    });
    expect(AGENDA_WAIT_LINES.en).toEqual({
      checking: "One moment, I'm checking the schedule.",
      booking: "One moment, I'm booking that for you.",
      rescheduling: "One moment, I'm rescheduling that for you.",
    });
    expect(AGENDA_WAIT_LINES.es).toEqual({
      checking: "Un momento, estoy revisando la agenda.",
      booking: "Un momento, estoy agendando.",
      rescheduling: "Un momento, estoy cambiando la cita.",
    });
    for (const language of ["pt-BR", "en", "es"] as const) {
      expect(voicemailLanguageOf(language)).toBe(language);
      expect(await notice(language)).toEqual(await voicemailNotice(language));
      expect(handoffGreetingFor(language)).toBe(HANDOFF_GREETINGS[language]);
      expect(agendaWaitLine("checking", language)).toBe(AGENDA_WAIT_LINES[language].checking);
    }
    expect(appointmentTime("pt-BR")).toBe("quarta-feira, 18/11, 09:00");
    expect(appointmentTime("en")).toBe("Wednesday, 11/18, 9:00 AM");
    expect(appointmentTime("es")).toBe("miércoles, 18/11, 09:00");
  });

  it("uses the recording notice in the agent's language unless the operator supplied one", () => {
    expect(recordingNoticeOf(undefined, "en-US")).toBe("A virtual assistant is handling this call, and a record of the conversation is kept.");
    expect(recordingNoticeOf(" ", "pt-PT")).toBe("Esta ligação é atendida por uma assistente virtual e a conversa fica registrada.");
    expect(recordingNoticeOf(null, "es-MX")).toBe("Un asistente virtual atiende esta llamada y la conversación queda registrada.");
    expect(recordingNoticeOf("  Custom recording notice.  ", "pt-BR")).toBe("Custom recording notice.");
  });

  it("falls back to English for unsupported or missing languages", async () => {
    for (const value of ["fr-FR", "", " ", "lixo", "english", null, undefined, 42, {}, ["en"]]) {
      expect(spokenLanguageOf(value)).toBe(DEFAULT_SPOKEN_LANGUAGE);
    }
    for (const value of ["fr-FR", "", "  ", "lixo"]) {
      expect(handoffGreetingFor(value)).toBe(HANDOFF_GREETINGS.en);
      expect(agendaWaitLine("booking", value)).toBe(AGENDA_WAIT_LINES.en.booking);
      expect(await notice(value)).toEqual(await voicemailNotice("en"));
    }
    expect(DEFAULT_SPOKEN_LANGUAGE).toBe("en");
  });
});
