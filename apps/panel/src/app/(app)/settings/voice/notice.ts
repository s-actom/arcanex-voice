import type { ProcessingLocation } from "@deskvoice/voice-engine/types";
import { fill, type Locale } from "../../../../i18n/locales";
import type { VoiceDictionary } from "../../../../i18n/en/voice";

/**
 * Pages reviewed for each voice provider (design R5, section 9.1, answer A of DESA-103). Record the
 * retention page and review date, plus the storage page's country, stated date, and review date. The
 * ElevenLabs pages were reviewed on 17/11/2026 and cited in docs/guides/voz.md.
 */
export const VOICE_SOURCES: Record<string, { retention: { url: string; read: string }; storage?: { country: string; url: string; updated: string; read: string } }> = {
  elevenlabs: {
    retention: { url: "https://elevenlabs.io/docs/eleven-api/resources/zero-retention-mode", read: "2026-11-17" },
    storage: { country: "US", url: "https://elevenlabs.io/privacy-policy", updated: "2026-10-09", read: "2026-11-17" },
  },
};

export interface NoticeVoice {
  provider: string;
  processingLocation: ProcessingLocation;
}

export interface NoticeLine {
  text: string;
  /** Source page for the statement and its date. Never show a storage country without that source. */
  source?: { url: string; text: string };
}

const day = (iso: string, locale: Locale): string => new Intl.DateTimeFormat(locale, { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));

export const providerName = (t: VoiceDictionary, provider: string): string => t.providers[provider] ?? provider;

/**
 * The notice about where the agent's speech goes uses only the provider's published pages. Show reviewed
 * retention or say if it has not been reviewed, then separately state storage with its source and processing
 * location. Name countries only when sourced. A storage location does not establish a processing location.
 * Use "não declara" for unsourced processing.
 */
export function noticeOf(t: VoiceDictionary, voice: NoticeVoice, locale: Locale): NoticeLine[] {
  const location = voice.processingLocation;
  if (location.kind === "this-server") return [{ text: t.location["this-server"] }];
  const provider = providerName(t, voice.provider);
  const sources = VOICE_SOURCES[voice.provider];
  const retention = t.retention[voice.provider];
  const lines: NoticeLine[] = [{ text: fill(t.goes, { provider }) }];
  if (retention && retention.length > 0 && sources) {
    retention.forEach((text, index) =>
      lines.push(index === retention.length - 1 ? { text, source: { url: sources.retention.url, text: fill(t.retentionSource, { read: day(sources.retention.read, locale) }) } } : { text }),
    );
  } else lines.push({ text: t.retentionUnread });
  const storage = sources?.storage;
  const storageCountry = storage ? t.countries[storage.country] : undefined;
  if (storage && storageCountry) {
    lines.push({
      text: fill(t.storage, { provider, country: storageCountry }),
      source: { url: storage.url, text: fill(t.storageSource, { updated: day(storage.updated, locale), read: day(storage.read, locale) }) },
    });
  }
  if (location.kind === "undeclared") lines.push({ text: fill(t.location.undeclared, { provider }) });
  else {
    const country = t.countries[location.country];
    // If the dictionary has no country name, say the location is undeclared.
    lines.push(
      country
        ? { text: fill(t.location.country, { provider, country }), source: { url: location.source.url, text: fill(t.locationSource, { read: day(location.source.checkedOn, locale) }) } }
        : { text: fill(t.location.undeclared, { provider }) },
    );
  }
  return lines;
}
