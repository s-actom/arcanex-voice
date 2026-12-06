"use client";

import Link from "next/link";
import { useState } from "react";
import type { CommonDictionary } from "../../../../i18n/en/common";
import type { TimelineDictionary } from "../../../../i18n/en/timeline";
import { fill, type Locale } from "../../../../i18n/locales";
import { api } from "../../../../ui/api";
import { useAction } from "../../../../ui/errors";
import { formatDateTime } from "../../../../ui/format";
import { Button, Notice } from "../../../../ui/kit";
import type { CallerHistory } from "../../../../ui/types";

/**
 * "Este número" shows previous calls and open follow-up tasks for the other party's number, so an operator
 * can find them from this call (slice 2 of 13/11, record 0020). Hide the block for calls with no number.
 * Calls erased at the data subject's request appear without content, and expired summaries get the retention
 * message. Simulated calls use "Simulada" because anyone on the team can run a test with a customer number.
 * Their notes and follow-up tasks get the same marker (#291). Link each agent note to its source call and
 * render its body as plain text. Each note has "Apagar", which requires confirmation before deleting (slice
 * 3b, `destrutivo-pede-confirmacao.md`).
 */
export function CallerHistorySection({
  history,
  t,
  common,
  locale,
  onChanged,
}: {
  history: CallerHistory | undefined;
  t: TimelineDictionary;
  common: CommonDictionary;
  locale: Locale;
  onChanged: () => void;
}) {
  const remover = useAction();
  // The note awaiting confirmation. The delete action appears only for that note.
  const [confirming, setConfirming] = useState<string | null>(null);
  if (!history?.phone) return null;
  const h = t.callerHistory;
  const empty = history.callCount === 0 && history.openFollowUpCount === 0 && history.noteCount === 0;
  const simulatedMark = <span className="rounded border border-line px-1.5 text-[0.8rem] font-bold">{common.channel.simulated}</span>;
  return (
    <section className="grid max-w-[72ch] gap-3" aria-labelledby="caller-history-title">
      <div className="grid gap-0.5">
        <h2 id="caller-history-title" className="text-[0.8rem] font-bold text-muted">
          {h.title}
        </h2>
        <p className="text-[0.85rem] text-muted">{h.hint}</p>
      </div>
      {empty ? <p className="text-muted">{h.first}</p> : null}

      {history.openFollowUpCount > 0 ? (
        <div className="grid gap-1.5">
          <h3 className="text-[0.87rem] font-bold">{fill(h.followUps, { count: String(history.openFollowUpCount) })}</h3>
          <ul className="grid gap-1.5">
            {history.openFollowUps.map((followUp) => (
              <li key={followUp.id} className="grid gap-0.5 border-l-2 border-line pl-3">
                <p className="flex flex-wrap items-baseline gap-x-3">
                  <span className="font-medium">{followUp.title}</span>
                  {followUp.simulated ? simulatedMark : null}
                </p>
                <p className="flex flex-wrap gap-x-3 text-[0.85rem] text-muted">
                  <span className="data">{fill(h.due, { value: formatDateTime(followUp.dueAt, locale) })}</span>
                  <span>{followUp.ownerName ?? h.team}</span>
                  {followUp.callId ? (
                    <Link href={`/calls/${followUp.callId}`} className="underline hover:text-ink">
                      {h.origin}
                    </Link>
                  ) : null}
                </p>
              </li>
            ))}
          </ul>
          {history.openFollowUpCount > history.openFollowUps.length ? (
            <p className="text-[0.85rem] text-muted">{fill(h.more, { count: String(history.openFollowUpCount - history.openFollowUps.length) })}</p>
          ) : null}
        </div>
      ) : null}

      {history.noteCount > 0 ? (
        <div className="grid gap-1.5">
          <h3 className="text-[0.87rem] font-bold">{fill(h.notes, { count: String(history.noteCount) })}</h3>
          <ul className="grid gap-1.5">
            {history.notes.map((note) => (
              <li key={note.id} className="grid gap-0.5 border-l-2 border-line pl-3">
                {/* Render the model's record of what the caller said as plain text. Keep HTML and Markdown out of it. */}
                <p className="break-words whitespace-pre-line">{note.text}</p>
                <p className="flex flex-wrap items-baseline gap-x-3 text-[0.85rem] text-muted">
                  <span className="data">{formatDateTime(note.createdAt, locale)}</span>
                  {note.simulated ? simulatedMark : null}
                  <Link href={`/calls/${note.callId}`} className="underline hover:text-ink">
                    {h.origin}
                  </Link>
                  {confirming === note.id ? null : (
                    <button
                      type="button"
                      className="underline hover:text-ink"
                      onClick={() => {
                        setConfirming(note.id);
                      }}
                    >
                      {h.deleteNote}
                    </button>
                  )}
                </p>
                {confirming === note.id ? (
                  <Notice tone="fail">
                    <p className="font-bold">{h.deleteNoteTitle}</p>
                    <p>{h.deleteNoteBody}</p>
                    <div className="mt-1 flex flex-wrap gap-2">
                      <Button
                        variant="danger"
                        busy={remover.busy}
                        onClick={() =>
                          void remover.run(() => api(`/caller-notes/${note.id}`, { method: "DELETE" })).then((ok) => {
                            if (ok) setConfirming(null);
                            onChanged();
                          })
                        }
                      >
                        {h.deleteNoteYes}
                      </Button>
                      <Button variant="ghost" onClick={() => setConfirming(null)}>
                        {common.actions.cancel}
                      </Button>
                    </div>
                    {remover.error ? <p>{remover.error}</p> : null}
                  </Notice>
                ) : null}
              </li>
            ))}
          </ul>
          {history.noteCount > history.notes.length ? <p className="text-[0.85rem] text-muted">{fill(h.more, { count: String(history.noteCount - history.notes.length) })}</p> : null}
        </div>
      ) : null}

      {history.callCount > 0 ? (
        <div className="grid gap-1.5">
          <h3 className="text-[0.87rem] font-bold">{fill(h.calls, { count: String(history.callCount) })}</h3>
          <ul className="grid gap-1.5">
            {history.calls.map((call) => (
              <li key={call.id} className="grid gap-0.5 border-l-2 border-line pl-3">
                <p className="flex flex-wrap items-baseline gap-x-3">
                  <Link href={`/calls/${call.id}`} className="data font-medium underline hover:text-ink">
                    {formatDateTime(call.startedAt, locale)}
                  </Link>
                  <span>{call.agentName ?? common.noAgent}</span>
                  {call.simulated ? simulatedMark : null}
                  <span className="text-[0.85rem] text-muted">
                    {t.direction[call.direction]} · {common.callStatus[call.status]}
                    {call.outcome ? ` · ${(t.outcomes as Record<string, string>)[call.outcome] ?? t.outcomes.unknown}` : ""}
                  </span>
                </p>
                {call.erased ? (
                  <p className="text-[0.85rem] text-muted italic">{h.erased}</p>
                ) : call.summaryPurged ? (
                  <p className="text-[0.85rem] text-muted italic">{t.summaryPurged}</p>
                ) : call.summary ? (
                  <p className="line-clamp-3 text-[0.85rem] whitespace-pre-line text-muted">{call.summary}</p>
                ) : null}
              </li>
            ))}
          </ul>
          {history.callCount > history.calls.length ? <p className="text-[0.85rem] text-muted">{fill(h.more, { count: String(history.callCount - history.calls.length) })}</p> : null}
        </div>
      ) : null}
    </section>
  );
}
