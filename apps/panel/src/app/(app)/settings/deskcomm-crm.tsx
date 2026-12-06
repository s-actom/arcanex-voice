"use client";

import { useState } from "react";
import { DESKCOMM_CHANNEL_LABEL_MAX } from "@deskvoice/tools/deskcomm-channel";
import en from "../../../i18n/en/settings";
import es from "../../../i18n/es/settings";
import { fill } from "../../../i18n/locales";
import ptBR from "../../../i18n/pt-BR/settings";
import { useDict } from "../../../i18n/provider";
import { api, useApi } from "../../../ui/api";
import { ActionStatus, useAction } from "../../../ui/errors";
import { formatPhone } from "../../../ui/format";
import { Button, Field, Notice, Select, Switch } from "../../../ui/kit";
import type { Setting } from "../../../ui/types";
import { put } from "./setting-api";

type Port = "ok" | "refused" | "unreachable" | "unexpected";
interface Channel {
  id: string;
  provider: string;
  name: string | null;
  phone: string | null;
}
interface Check {
  mcp: Port;
  rest: Port;
  channels: Channel[];
}
/** The saved `deskcomm` connector, with the CRM address returned by the settings route. */
export interface SavedCrm {
  url: string;
  crmUrl: string;
  channelSessionId?: string;
  channelLabel?: string;
}

/**
 * The panel shows and saves a channel name using the CRM name or provider plus number. It obtains the name
 * from CRM and offers no editing field. Truncate above the API limit and append "…" to avoid a rejected
 * save. Never split an emoji.
 */
export const channelLabelOf = (channel: Channel): string => {
  const label = [channel.name ?? channel.provider, channel.phone ? formatPhone(channel.phone) : null].filter(Boolean).join(" · ");
  if (label.length <= DESKCOMM_CHANNEL_LABEL_MAX) return label;
  let cut = "";
  for (const char of label) {
    if (cut.length + char.length > DESKCOMM_CHANNEL_LABEL_MAX - 1) break;
    cut += char;
  }
  return `${cut.trimEnd()}…`;
};

/**
 * The CRM for the `deskcomm` connector (#330, slice 2b). Check both interfaces with the saved token and
 * choose the outgoing channel from the CRM list. The check is read-only.
 */
export function DeskcommCrm({ saved, canConfigure, onSaved }: { saved: SavedCrm; canConfigure: boolean; onSaved(): void }) {
  const t = useDict(ptBR, en, es);
  const check = useAction();
  const save = useAction();
  const [result, setResult] = useState<Check | null>(null);
  const [channel, setChannel] = useState(saved.channelSessionId ?? "");
  // Saving the summary as a CRM note (slice 3) defaults to off.
  const note = useApi<Setting<boolean>>("/settings/deskcomm.call_note");
  const saveNote = useAction();

  const portText = (port: Port): string => t.crmPort[port];
  const portTone = (port: Port) => (port === "ok" ? "text-ok" : "text-fail");
  // Keep a saved channel available under its saved name even if it leaves the list.
  const listed = result?.rest === "ok" ? result.channels : [];
  const options = saved.channelSessionId && !listed.some((item) => item.id === saved.channelSessionId) ? [{ id: saved.channelSessionId, label: fill(t.crmChannelGone, { name: saved.channelLabel ?? saved.channelSessionId }) }, ...listed.map((item) => ({ id: item.id, label: channelLabelOf(item) }))] : listed.map((item) => ({ id: item.id, label: channelLabelOf(item) }));
  const chosen = listed.find((item) => item.id === channel);

  return (
    <div className="grid gap-3 border-t border-line pt-5">
      <h3 className="font-bold">{t.crmTitle}</h3>
      <p className="max-w-prose text-muted">{t.crmLead}</p>
      <p>{saved.channelSessionId ? fill(t.crmChannelSaved, { name: saved.channelLabel ?? saved.channelSessionId }) : t.crmChannelRule}</p>
      {canConfigure ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            busy={check.busy}
            onClick={() => {
              setResult(null);
              void check.run(async () => setResult(await api<Check>("/whatsapp/crm-check", { body: {} })));
            }}
          >
            {t.crmCheck}
          </Button>
        </div>
      ) : null}
      {check.error ? <Notice tone="fail">{check.error}</Notice> : null}
      {result ? (
        <div className="grid gap-1" role="status">
          <p className={portTone(result.mcp)}>{fill(t.crmPortMcp, { result: portText(result.mcp) })}</p>
          <p className={portTone(result.rest)}>{fill(t.crmPortRest, { result: portText(result.rest) })}</p>
        </div>
      ) : null}
      {result && result.mcp === "ok" && result.rest === "refused" ? <Notice tone="warn">{t.crmTokenMcpOnly}</Notice> : null}
      {result && result.rest === "ok" && canConfigure ? (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const label = chosen ? channelLabelOf(chosen) : channel === saved.channelSessionId ? saved.channelLabel : undefined;
            void save
              .run(() => put("whatsapp.connector", { type: "deskcomm", url: saved.url, crmUrl: saved.crmUrl, ...(channel && { channelSessionId: channel, ...(label && { channelLabel: label }) }) }))
              .then((ok) => {
                if (ok) onSaved();
              });
          }}
        >
          <Field label={t.crmChannel} hint={listed.length === 0 ? t.crmChannelNone : undefined}>
            <Select value={channel} onChange={(event) => setChannel(event.target.value)}>
              <option value="">{t.crmChannelAny}</option>
              {options.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" busy={save.busy}>
              {t.crmChannelSave}
            </Button>
            <ActionStatus action={save} />
          </div>
        </form>
      ) : null}
      <div className="grid gap-3 border-t border-line pt-4">
        <h3 className="font-bold">{t.crmNoteTitle}</h3>
        <p className="max-w-prose text-muted">{t.crmNoteLead}</p>
        <p className="max-w-prose text-muted">{t.crmNotePrivacy}</p>
        <div className="flex flex-wrap items-center gap-3">
          <Switch
            label={t.crmNoteSwitch}
            disabled={!canConfigure || saveNote.busy}
            checked={note.data?.value === true}
            onChange={(next) => void saveNote.run(() => put("deskcomm.call_note", next)).then(note.reload)}
          />
          <ActionStatus action={saveNote} />
        </div>
      </div>
    </div>
  );
}
