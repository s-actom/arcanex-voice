// Optional outcome, analysis, and transcription moved from /settings/ai to /settings/after-call (settings
// hub part 5). The instructions for enabling transcription link to the card with its switch in each language
// and in the API message, avoiding the key settings page.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import enCommon from "../../../../i18n/en/common";
import esCommon from "../../../../i18n/es/common";
import ptCommon from "../../../../i18n/pt-BR/common";
import enSettings from "../../../../i18n/en/settings";
import esSettings from "../../../../i18n/es/settings";
import ptSettings from "../../../../i18n/pt-BR/settings";

const locales = [
  ["pt-BR", ptCommon, ptSettings],
  ["en", enCommon, enSettings],
  ["es", esCommon, esSettings],
] as const;

describe("The transcription setup message points to the optional services card", () => {
  for (const [locale, common, settings] of locales) {
    it(locale, () => {
      const text = common.errors.transcription_disabled;
      expect(text).toContain(settings.hub.cards.outcome.title);
      expect(text).not.toContain(settings.hub.groups.ai);
    });
  }

  it("The API message in English", () => {
    const route = readFileSync(fileURLToPath(new URL("../../../api/v1/calls/[id]/transcription/route.ts", import.meta.url)), "utf8");
    const line = route.split("\n").find((l) => l.includes('"transcription_disabled"'));
    expect(line).toBeDefined();
    expect(line).toContain(enSettings.hub.cards.outcome.title);
    expect(line).not.toContain(enSettings.hub.groups.ai);
  });
});
