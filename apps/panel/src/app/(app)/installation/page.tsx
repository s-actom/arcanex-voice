"use client";

import { Buildings, Check, Copy, Plus } from "@phosphor-icons/react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import en from "../../../i18n/en/installation";
import es from "../../../i18n/es/installation";
import { LOCALES, fill } from "../../../i18n/locales";
import ptBR from "../../../i18n/pt-BR/installation";
import type { InstallationDictionary } from "../../../i18n/en/installation";
import { useDict, useLocale } from "../../../i18n/provider";
import { api, useApi } from "../../../ui/api";
import { ActionStatus } from "../../../ui/errors";
import { formatDateTime, formatMoney } from "../../../ui/format";
import { Badge, Button, EmptyState, Field, Notice, Panel, Select, Skeleton, TextArea, TextInput } from "../../../ui/kit";
import { bornWithText, type DefaultLimits } from "./born-with";
import { useInstallationAction, useInstallationErrorText } from "./errors";
import type { OrganizationLanguage } from "../../../ui/proposed-language";
import { spendCapField, spendCapValue } from "./spend-cap";

interface Organization {
  id: string;
  name: string;
  createdAt: string;
  suspendedAt: string | null;
  suspendedReason: string | null;
  founding: boolean;
  /** The organization currently open in the panel cannot be suspended from here. */
  current: boolean;
}
interface Person {
  accountId: string;
  email: string;
  name: string;
}
interface Overview {
  organizations: Organization[];
  creation: { explicit: boolean; granted: Person[]; losing: Person[] };
}
interface Created {
  organizationId: string;
  granted: Person[];
  kept: Person[];
  lost: Person[];
}

const names = (people: Person[]): string => people.map((person) => `${person.name || person.email} (${person.email})`).join(", ");

function People({ title, people, t, children }: { title: string; people: Person[]; t: InstallationDictionary["organizations"]; children?: (person: Person) => ReactNode }) {
  return (
    <div className="grid gap-1">
      <p className="font-bold">{title}</p>
      {people.length === 0 ? <p className="text-muted">{t.nobody}</p> : null}
      <ul className="grid gap-1">
        {people.map((person) => (
          <li key={person.accountId} className="flex flex-wrap items-center gap-x-3">
            <span>
              {person.name || person.email} <span className="data text-muted">{person.email}</span>
            </span>
            {children?.(person)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Create an organization. When creating the second, show who gains or loses installation admin access by name before proceeding. */
function NewOrganization({
  creation,
  defaults,
  t,
  onCreated,
}: {
  creation: Overview["creation"];
  /** Show creation defaults before creating the organization. `undefined` while loading. */
  defaults: DefaultLimits | undefined;
  t: InstallationDictionary["organizations"];
  onCreated(name: string, created: Created): void;
}) {
  const save = useInstallationAction();
  const locale = useLocale();
  const bornWith = defaults ? <p className="text-muted">{bornWithText(defaults, t, (cents) => formatMoney(cents, locale))}</p> : null;
  const [name, setName] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [keep, setKeep] = useState<string[]>([]);
  const create = (): void => {
    const body = { name: name.trim(), shown: { granted: creation.granted.map((p) => p.accountId), losing: creation.losing.map((p) => p.accountId) }, keep };
    void save
      .run(async () => {
        const created = await api<Created>("/installation/organizations", { body });
        onCreated(body.name, created);
      })
      .then((ok) => {
        if (!ok) return;
        setName("");
        setKeep([]);
        setConfirming(false);
      });
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!name.trim()) return;
    // When the list of installation admins is still implicit, creation changes who has access. Show that
    // before confirmation.
    if (!creation.explicit) setConfirming(true);
    else create();
  };
  return (
    <Panel title={t.newTitle} description={t.newLead}>
      <form className="grid gap-3" onSubmit={submit}>
        <Field label={t.nameLabel}>
          <TextInput className="max-w-md" maxLength={120} value={name} onChange={(event) => setName(event.target.value)} disabled={confirming} />
        </Field>
        {bornWith}
        {confirming ? (
          <div className="grid gap-3 rounded-xs border border-warn p-3">
            <p className="font-bold">{t.creating}</p>
            <Notice tone="warn">{t.explicitLead}</Notice>
            <People title={t.grantedTitle} people={creation.granted} t={t} />
            <People title={t.losingTitle} people={creation.losing} t={t}>
              {(person) => (
                <label className="flex items-center gap-2 text-[0.93rem]">
                  <input
                    type="checkbox"
                    checked={keep.includes(person.accountId)}
                    onChange={(event) => setKeep(event.target.checked ? [...keep, person.accountId] : keep.filter((id) => id !== person.accountId))}
                  />
                  {fill(t.keep, { name: person.name || person.email })}
                </label>
              )}
            </People>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" busy={save.busy} onClick={create}>
                {t.confirm}
              </Button>
              <Button variant="ghost" onClick={() => setConfirming(false)}>
                {t.cancel}
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <Button type="submit" variant="primary" icon={<Plus size={18} weight="bold" aria-hidden />} busy={save.busy}>
              {t.create}
            </Button>
          </div>
        )}
        <ActionStatus action={save} />
      </form>
    </Panel>
  );
}

/** The initial owner invitation link exists only in this view, as on the Team page. */
function OwnerInvite({ organization, t, onClose }: { organization: { id: string; name: string }; t: InstallationDictionary["organizations"]; onClose(): void }) {
  const send = useInstallationAction();
  const [draft, setDraft] = useState({ email: "", name: "" });
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  return (
    <Panel title={fill(t.inviteTitle, { name: organization.name })} description={t.inviteLead} tone="accent">
      {link ? (
        <div className="grid gap-3">
          <Field label={t.linkLabel} hint={t.linkHint}>
            <TextInput mono readOnly value={link} onFocus={(event) => event.target.select()} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button icon={copied ? <Check size={18} weight="bold" aria-hidden /> : <Copy size={18} weight="duotone" aria-hidden />} onClick={() => void navigator.clipboard.writeText(link).then(() => setCopied(true))}>
              {copied ? t.copied : t.copy}
            </Button>
            <Button variant="ghost" onClick={onClose}>
              {t.close}
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void send.run(async () => setLink((await api<{ link: string }>(`/installation/organizations/${organization.id}/invite`, { body: draft })).link));
          }}
        >
          <Field label={t.inviteName}>
            <TextInput className="max-w-md" maxLength={120} required value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          </Field>
          <Field label={t.inviteEmail}>
            <TextInput className="max-w-md" type="email" required value={draft.email} onChange={(event) => setDraft({ ...draft, email: event.target.value })} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" busy={send.busy}>
              {t.inviteSend}
            </Button>
            <Button variant="ghost" onClick={onClose}>
              {t.cancel}
            </Button>
          </div>
          <ActionStatus action={send} />
        </form>
      )}
    </Panel>
  );
}

const tasksLine = (t: InstallationDictionary["organizations"], n: number): string => (n === 0 ? t.suspendTasksNone : n === 1 ? t.suspendTasksOne : fill(t.suspendTasksMany, { n }));

/**
 * Suspension confirmation (rule `destrutivo-pede-confirmacao.md`). Name the organization, state how many
 * tasks will be canceled, explain that none resume automatically, and ask for the reason.
 */
function SuspendConfirm({ organization, t, onDone, onCancel }: { organization: Organization; t: InstallationDictionary["organizations"]; onDone(message: string): void; onCancel(): void }) {
  const preview = useApi<{ cancelableTasks: number }>(`/installation/organizations/${organization.id}/suspension`);
  const save = useInstallationAction();
  const [reason, setReason] = useState("");
  const size = reason.trim().length;
  return (
    <form
      className="grid gap-3 rounded-xs border border-warn p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save.run(async () => {
          const result = await api<{ canceledTasks: number }>(`/installation/organizations/${organization.id}/suspension`, { body: { reason: reason.trim() } });
          onDone(fill(t.suspendedDone, { name: organization.name, n: result.canceledTasks }));
        });
      }}
    >
      <p className="font-bold">{fill(t.suspendTitle, { name: organization.name })}</p>
      <p>{fill(t.suspendLead, { name: organization.name })}</p>
      {preview.data ? (
        <Notice tone="warn">
          {tasksLine(t, preview.data.cancelableTasks)} {t.suspendNoReturn}
        </Notice>
      ) : (
        <Skeleton />
      )}
      <Field label={t.reasonLabel} hint={t.reasonHint}>
        <TextArea className="max-w-xl" rows={3} maxLength={500} required value={reason} onChange={(event) => setReason(event.target.value)} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="danger" busy={save.busy} disabled={!preview.data || size < 10 || size > 500}>
          {fill(t.suspendYes, { name: organization.name })}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          {t.cancel}
        </Button>
      </div>
      <ActionStatus action={save} />
    </form>
  );
}

/** Reactivation confirmation names the organization and says previously canceled work does not resume. */
function ReactivateConfirm({ organization, t, onDone, onCancel }: { organization: Organization; t: InstallationDictionary["organizations"]; onDone(message: string): void; onCancel(): void }) {
  const save = useInstallationAction();
  return (
    <div className="grid gap-3 rounded-xs border border-warn p-3">
      <p className="font-bold">{fill(t.reactivateTitle, { name: organization.name })}</p>
      <p>{t.reactivateLead}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          busy={save.busy}
          onClick={() =>
            void save.run(async () => {
              const result = await api<{ canceledTasks: number }>(`/installation/organizations/${organization.id}/suspension`, { method: "DELETE" });
              onDone(fill(t.reactivatedDone, { name: organization.name, n: result.canceledTasks }));
            })
          }
        >
          {fill(t.reactivateYes, { name: organization.name })}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          {t.cancel}
        </Button>
      </div>
      <ActionStatus action={save} />
    </div>
  );
}

interface Limits {
  maxTrunks: number | null;
  maxAgents: number | null;
  /** Outbound lock (7b). `true` leaves the decision to the organization and `false` blocks outbound calls. */
  outboundAllowed: boolean;
  /** Read the organization's outbound preference without editing it here. */
  outboundPolicyEnabled: boolean;
  /** Monthly spending cap (7c) in US cents, the ledger currency. `null` means uncapped. */
  monthlySpendCapCents: number | null;
  usage: { trunks: number; agents: number };
  /** Monthly spend uses the same total as the Costs page and the cap check, already rounded to cents. */
  monthCost: { cents: number };
}
type LimitsDraft = { maxTrunks: string; maxAgents: string; outboundAllowed: boolean; monthlySpendCap: string };

// A blank value means no cap. Send other values as numbers. API requires an integer of at least 0.
const limitField = (value: number | null): string => (value === null ? "" : String(value));
const limitValue = (field: string): number | null => (field.trim() === "" ? null : Number(field));

/**
 * Organization limits (section 3.4 of the R8 design) show phone lines and agents alongside usage, outbound
 * lock (7b) alongside the organization's preference, and the monthly spending cap (7c) alongside current
 * spend.
 */
function LimitsForm({ organization, t, onDone, onCancel }: { organization: Organization; t: InstallationDictionary["organizations"]; onDone(message: string): void; onCancel(): void }) {
  const current = useApi<Limits>(`/installation/organizations/${organization.id}/limits`);
  const errorText = useInstallationErrorText();
  if (current.error && !current.data) return <Notice tone="fail">{errorText(current.error)}</Notice>;
  if (!current.data) return <Skeleton />;
  return <LimitsFields organization={organization} limits={current.data} t={t} onDone={onDone} onCancel={onCancel} />;
}

function LimitsFields({ organization, limits, t, onDone, onCancel }: { organization: Organization; limits: Limits; t: InstallationDictionary["organizations"]; onDone(message: string): void; onCancel(): void }) {
  const save = useInstallationAction();
  const locale = useLocale();
  const [draft, setDraft] = useState<LimitsDraft>({
    maxTrunks: limitField(limits.maxTrunks),
    maxAgents: limitField(limits.maxAgents),
    outboundAllowed: limits.outboundAllowed,
    monthlySpendCap: spendCapField(limits.monthlySpendCapCents),
  });
  const [capInvalid, setCapInvalid] = useState(false);
  // Unlocking restores the organization's choice. Show that choice before saving.
  const unblocking = !limits.outboundAllowed && draft.outboundAllowed;
  const usage = (used: number, limit: string): string => (limit.trim() === "" ? fill(t.limitsUsageUnlimited, { used }) : fill(t.limitsUsage, { used, limit: limit.trim() }));
  const fields = [
    { key: "maxTrunks", label: t.limitsTrunks, used: limits.usage.trunks },
    { key: "maxAgents", label: t.limitsAgents, used: limits.usage.agents },
  ] as const;
  return (
    <form
      className="grid gap-3 rounded-xs border border-line p-3"
      onSubmit={(event) => {
        event.preventDefault();
        const cap = spendCapValue(draft.monthlySpendCap);
        setCapInvalid(!cap.ok);
        if (!cap.ok) return;
        void save.run(async () => {
          await api(`/installation/organizations/${organization.id}/limits`, {
            method: "PUT",
            body: { maxTrunks: limitValue(draft.maxTrunks), maxAgents: limitValue(draft.maxAgents), outboundAllowed: draft.outboundAllowed, monthlySpendCapCents: cap.cents },
          });
          onDone(fill(t.limitsSaved, { name: organization.name }));
        });
      }}
    >
      <p className="font-bold">{fill(t.limitsTitle, { name: organization.name })}</p>
      <p>{t.limitsLead}</p>
      <div className="flex flex-wrap gap-4">
        {fields.map((field) => (
          <Field key={field.key} label={field.label} hint={`${usage(field.used, draft[field.key])} ${t.limitsEmptyHint}`}>
            <TextInput className="w-32" type="number" inputMode="numeric" min={0} step={1} value={draft[field.key]} onChange={(event) => setDraft({ ...draft, [field.key]: event.target.value })} />
          </Field>
        ))}
        <Field label={t.limitsOutbound} hint={`${limits.outboundPolicyEnabled ? t.limitsOutboundPolicyOn : t.limitsOutboundPolicyOff} ${t.limitsOutboundHint}`}>
          <Select value={draft.outboundAllowed ? "decide" : "blocked"} onChange={(event) => setDraft({ ...draft, outboundAllowed: event.target.value === "decide" })}>
            <option value="decide">{t.limitsOutboundDecide}</option>
            <option value="blocked">{t.limitsOutboundBlocked}</option>
          </Select>
        </Field>
        <Field label={t.limitsSpendCap} hint={`${fill(t.limitsSpendCapSpent, { spent: formatMoney(limits.monthCost.cents, locale) })} ${t.limitsSpendCapApprox} ${t.limitsEmptyHint}`}>
          <TextInput className="w-32" mono inputMode="decimal" value={draft.monthlySpendCap} onChange={(event) => setDraft({ ...draft, monthlySpendCap: event.target.value })} />
        </Field>
      </div>
      {capInvalid ? <Notice tone="fail">{t.limitsSpendCapInvalid}</Notice> : null}
      {unblocking ? <Notice>{limits.outboundPolicyEnabled ? t.limitsOutboundReturnsOn : t.limitsOutboundReturnsOff}</Notice> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" busy={save.busy}>
          {t.save}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          {t.cancel}
        </Button>
      </div>
      <ActionStatus action={save} />
    </form>
  );
}

/**
 * Defaults for new organizations (section 3.5 of the R8 design, slice 7d) use the same fields as an
 * organization's limits. They apply only to organizations created afterward.
 */
function DefaultLimitsPanel({
  defaults,
  organization,
  t,
  onSaved,
}: {
  defaults: DefaultLimits;
  /** The remaining defaults (`GET /installation/defaults/organization`, slice 8a): time zone and language. */
  organization: OrganizationDefaults;
  t: InstallationDictionary["organizations"];
  onSaved(message: string): void;
}) {
  const save = useInstallationAction();
  const [draft, setDraft] = useState<LimitsDraft>({
    maxTrunks: limitField(defaults.maxTrunks),
    maxAgents: limitField(defaults.maxAgents),
    outboundAllowed: defaults.outboundAllowed,
    monthlySpendCap: spendCapField(defaults.monthlySpendCapCents),
  });
  const [capInvalid, setCapInvalid] = useState(false);
  const fields = [
    { key: "maxTrunks", label: t.limitsTrunks },
    { key: "maxAgents", label: t.limitsAgents },
  ] as const;
  return (
    <Panel title={t.defaultsTitle} description={t.defaultsLead}>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const cap = spendCapValue(draft.monthlySpendCap);
          setCapInvalid(!cap.ok);
          if (!cap.ok) return;
          void save.run(async () => {
            await api("/installation/defaults/limits", {
              method: "PUT",
              body: { maxTrunks: limitValue(draft.maxTrunks), maxAgents: limitValue(draft.maxAgents), outboundAllowed: draft.outboundAllowed, monthlySpendCapCents: cap.cents },
            });
            onSaved(t.defaultsSaved);
          });
        }}
      >
        <div className="flex flex-wrap gap-4">
          {fields.map((field) => (
            <Field key={field.key} label={field.label} hint={t.limitsEmptyHint}>
              <TextInput className="w-32" type="number" inputMode="numeric" min={0} step={1} value={draft[field.key]} onChange={(event) => setDraft({ ...draft, [field.key]: event.target.value })} />
            </Field>
          ))}
          <Field label={t.limitsOutbound} hint={t.defaultsOutboundHint}>
            <Select value={draft.outboundAllowed ? "decide" : "blocked"} onChange={(event) => setDraft({ ...draft, outboundAllowed: event.target.value === "decide" })}>
              <option value="decide">{t.limitsOutboundDecide}</option>
              <option value="blocked">{t.limitsOutboundBlocked}</option>
            </Select>
          </Field>
          <Field label={t.limitsSpendCap} hint={`${t.limitsSpendCapApprox} ${t.limitsEmptyHint}`}>
            <TextInput className="w-32" mono inputMode="decimal" value={draft.monthlySpendCap} onChange={(event) => setDraft({ ...draft, monthlySpendCap: event.target.value })} />
          </Field>
        </div>
        {capInvalid ? <Notice tone="fail">{t.limitsSpendCapInvalid}</Notice> : null}
        <div>
          <Button type="submit" variant="primary" busy={save.busy}>
            {t.save}
          </Button>
        </div>
        <ActionStatus action={save} />
      </form>
      <DefaultOrganizationForm defaults={organization} t={t} onSaved={onSaved} />
    </Panel>
  );
}

/** New organization defaults beyond limits (`installation/defaults/organization`). */
interface OrganizationDefaults {
  /** `null`: with no default, the new organization still starts in America/Sao_Paulo. */
  timezone: string | null;
  /** Without an installation override, new organizations start with English. */
  language: OrganizationLanguage | null;
}


/**
 * New organization time zone and language (section 3.5 of the R8 design, slice 8a). Copy the time zone into
 * the outbound policy on creation and the language into `organizations.language`, which supplies the new
 * agent and menu defaults. An empty field clears the default. The server validates the time zone using the
 * outbound policy's validator.
 */
function DefaultOrganizationForm({ defaults, t, onSaved }: { defaults: OrganizationDefaults; t: InstallationDictionary["organizations"]; onSaved(message: string): void }) {
  const save = useInstallationAction();
  const [timezone, setTimezone] = useState(defaults.timezone ?? "");
  const [language, setLanguage] = useState<OrganizationLanguage | "">(defaults.language ?? "");
  return (
    <form
      className="mt-4 grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save.run(async () => {
          await api("/installation/defaults/organization", { method: "PUT", body: { timezone: timezone.trim() === "" ? null : timezone.trim(), language: language === "" ? null : language } });
          onSaved(t.defaultsSaved);
        });
      }}
    >
      <Field label={t.defaultsTimezone} hint={t.defaultsTimezoneHint}>
        <TextInput className="max-w-md" mono value={timezone} onChange={(event) => setTimezone(event.target.value)} />
      </Field>
      <Field label={t.defaultsLanguage} hint={t.defaultsLanguageHint}>
        <Select className="max-w-md" value={language} onChange={(event) => setLanguage(event.target.value as OrganizationLanguage | "")}>
          <option value="">{t.defaultsLanguageNone}</option>
          {LOCALES.map((each) => (
            <option key={each} value={each}>
              {t.defaultsLanguages[each]}
            </option>
          ))}
        </Select>
      </Field>
      <div>
        <Button type="submit" variant="primary" busy={save.busy}>
          {t.save}
        </Button>
      </div>
      <ActionStatus action={save} />
    </form>
  );
}

function Row({
  organization,
  activeCount,
  t,
  onChanged,
  onInvite,
  onSuspension,
  onLimits,
}: {
  organization: Organization;
  /** The number of active organizations in the installation. With only one, hide "Suspender" from everyone. */
  activeCount: number;
  t: InstallationDictionary["organizations"];
  onChanged(): void;
  onInvite(): void;
  onSuspension(message: string): void;
  onLimits(message: string): void;
}) {
  const locale = useLocale();
  const save = useInstallationAction();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(organization.name);
  const [confirming, setConfirming] = useState<"suspend" | "reactivate" | "limits" | null>(null);
  // The API rejects those same three cases. The panel omits the action that would fail.
  const canSuspend = !organization.suspendedAt && !organization.current && activeCount > 1;
  const done = (message: string): void => {
    setConfirming(null);
    onSuspension(message);
  };
  return (
    <li className="grid gap-2 border-b border-line py-3 last:border-b-0">
      {editing ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save.run(() => api(`/installation/organizations/${organization.id}`, { method: "PATCH", body: { name: name.trim() } })).then((ok) => {
              if (!ok) return;
              setEditing(false);
              onChanged();
            });
          }}
        >
          <Field label={t.renameLabel}>
            <TextInput className="max-w-md" maxLength={120} required value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Button type="submit" variant="primary" busy={save.busy}>
            {t.save}
          </Button>
          <Button variant="ghost" onClick={() => setEditing(false)}>
            {t.cancel}
          </Button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="font-bold">{organization.name}</span>
          {organization.founding ? <Badge>{t.founding}</Badge> : null}
          {organization.suspendedAt ? <Badge tone="warn">{t.suspended}</Badge> : null}
          <span className="data text-[0.87rem] text-muted">{fill(t.created, { when: formatDateTime(organization.createdAt, locale) })}</span>
          <span className="ml-auto flex gap-2">
            <Button variant="ghost" onClick={() => setEditing(true)}>
              {t.rename}
            </Button>
            {organization.founding ? null : (
              <Button variant="ghost" onClick={onInvite}>
                {t.inviteOwner}
              </Button>
            )}
            <Button variant="ghost" onClick={() => setConfirming("limits")}>
              {t.limits}
            </Button>
            {canSuspend ? (
              <Button variant="ghost" onClick={() => setConfirming("suspend")}>
                {t.suspend}
              </Button>
            ) : null}
            {organization.suspendedAt ? (
              <Button variant="ghost" onClick={() => setConfirming("reactivate")}>
                {t.reactivate}
              </Button>
            ) : null}
          </span>
        </div>
      )}
      {organization.suspendedAt && organization.suspendedReason ? <p className="text-[0.93rem] text-muted">{fill(t.suspendedReason, { reason: organization.suspendedReason })}</p> : null}
      {organization.current && !organization.suspendedAt && activeCount > 1 ? <p className="text-[0.87rem] text-muted">{t.currentHint}</p> : null}
      {confirming === "suspend" ? <SuspendConfirm organization={organization} t={t} onDone={done} onCancel={() => setConfirming(null)} /> : null}
      {confirming === "limits" ? (
        <LimitsForm
          organization={organization}
          t={t}
          onDone={(message) => {
            setConfirming(null);
            onLimits(message);
          }}
          onCancel={() => setConfirming(null)}
        />
      ) : null}
      {confirming === "reactivate" ? <ReactivateConfirm organization={organization} t={t} onDone={done} onCancel={() => setConfirming(null)} /> : null}
      <ActionStatus action={save} />
    </li>
  );
}

export default function InstallationOrganizations() {
  const t = useDict(ptBR, en, es).organizations;
  const { data, reload } = useApi<Overview>("/installation/organizations");
  const defaults = useApi<DefaultLimits>("/installation/defaults/limits");
  const organizationDefaults = useApi<OrganizationDefaults>("/installation/defaults/organization");
  const [inviting, setInviting] = useState<{ id: string; name: string } | null>(null);
  const [created, setCreated] = useState<(Created & { name: string }) | null>(null);
  // Message for the organization action that just succeeded: suspension, reactivation, or saving limits.
  const [notice, setNotice] = useState<string | null>(null);
  const router = useRouter();
  const activeCount = (data?.organizations ?? []).filter((organization) => !organization.suspendedAt).length;
  return (
    <>
      {created ? (
        <Notice tone="ok">
          <span className="grid gap-1">
            <span className="font-bold">{fill(t.createdTitle, { name: created.name })}</span>
            {created.granted.length + created.kept.length > 0 ? <span>{fill(t.createdKept, { names: names([...created.granted, ...created.kept]) })}</span> : null}
            {created.lost.length > 0 ? <span>{fill(t.createdLost, { names: names(created.lost) })}</span> : null}
          </span>
        </Notice>
      ) : null}
      {notice ? <Notice tone="ok">{notice}</Notice> : null}
      {inviting ? <OwnerInvite organization={inviting} t={t} onClose={() => setInviting(null)} /> : null}
      <Panel title={t.title} description={t.lead}>
        {!data ? (
          <Skeleton />
        ) : data.organizations.length === 0 ? (
          <EmptyState icon={<Buildings size={28} weight="duotone" aria-hidden />} title={t.empty} />
        ) : (
          <ul className="grid">
            {data.organizations.map((organization) => (
              <Row
                key={organization.id}
                organization={organization}
                activeCount={activeCount}
                t={t}
                onChanged={reload}
                onInvite={() => setInviting({ id: organization.id, name: organization.name })}
                onLimits={setNotice}
                onSuspension={(message) => {
                  setNotice(message);
                  reload();
                  // Reactivating the current organization clears its suspended page once the server rereads
                  // the session.
                  router.refresh();
                }}
              />
            ))}
          </ul>
        )}
      </Panel>
      {data ? (
        <NewOrganization
          creation={data.creation}
          defaults={defaults.data}
          t={t}
          onCreated={(name, result) => {
            setCreated({ ...result, name });
            setInviting({ id: result.organizationId, name });
            reload();
            // Creation can make the administrator list explicit. The update page can move, and the creator
            // can lose installation admin access. Refresh the session without closing the open invitation.
            if (!data.creation.explicit) router.refresh();
          }}
        />
      ) : null}
      {defaults.data && organizationDefaults.data ? (
        <DefaultLimitsPanel
          defaults={defaults.data}
          organization={organizationDefaults.data}
          t={t}
          onSaved={(message) => {
            setNotice(message);
            defaults.reload();
            organizationDefaults.reload();
          }}
        />
      ) : null}
    </>
  );
}
