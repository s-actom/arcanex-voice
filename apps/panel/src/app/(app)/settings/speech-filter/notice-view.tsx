"use client";

import { useLocale } from "../../../../i18n/provider";
import type { SpeechFilterDictionary } from "../../../../i18n/en/speech-filter";
import { noticeOf, type NoticeModel } from "./notice";

/**
 * Explain where text goes using only the provider's source and cite its page and date. The speech filter and
 * analyst share the notice because the conditions match (design R6, section 2.1).
 */
export function WhereTheTextGoes({ model, t }: { model: NoticeModel; t: SpeechFilterDictionary }) {
  const locale = useLocale();
  const notice = noticeOf(t, model, locale);
  return (
    <div className="grid gap-1 rounded-sm border border-line bg-surface px-4 py-3" data-testid="speech-filter-notice">
      <p className="font-bold">{t.noticeTitle}</p>
      {notice.lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      {notice.sources.map((source) => (
        <p key={source.url} className="text-sm text-muted">
          <a className="underline" href={source.url} target="_blank" rel="noreferrer">
            {source.text}
          </a>
        </p>
      ))}
    </div>
  );
}
