import { ORGANIZATION_SUSPENDED, organizationLimits, organizationSuspended, OUTBOUND_NOT_ALLOWED, SPEND_CAP_REACHED, spendCapReached, toE164, type Clock, type OrgQuery } from "@deskvoice/core";

export type OutboundRefusalCode = "organization_suspended" | "outbound_not_allowed" | "spend_cap_reached" | "outbound_disabled" | "outside_window" | "do_not_call" | "daily_cap_reached" | "attempts_exhausted";
/** Outbound line ID and its current caller ID (`trunks.caller_id_e164`). */
export type OutboundLine = { id: string; e164: string | null };
export type OutboundDecision = { allowed: true } | { allowed: false; code: OutboundRefusalCode; message: string };

interface PolicyRow {
  enabled: boolean;
  daily_cap_per_line: number;
  window_start: string;
  window_end: string;
  max_attempts_per_contact: number;
  timezone: string;
}

const refuse = (code: OutboundRefusalCode, message: string): OutboundDecision => ({ allowed: false, code, message });

const minutesOf = (time: string): number => {
  const [hours = "0", minutes = "0"] = time.split(":");
  return Number(hours) * 60 + Number(minutes);
};

/** Minutes since midnight in the policy time zone rather than the system time zone. */
function localMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).formatToParts(at);
  const part = (type: string): number => Number(parts.find((candidate) => candidate.type === type)?.value ?? 0);
  return part("hour") * 60 + part("minute");
}

/**
 * Toda ligação feita pelo agente passa por aqui antes de existir. As contagens leem `calls`:
 * recusa não conta como ligação feita.
 *
 * Chame dentro da MESMA transação (`withOrg`) que cria a linha em `calls`: a leitura da política
 * tranca a linha dela (`for update`) até a transação confirmar, então duas ligações da mesma
 * organização conferem e gravam uma de cada vez, e o teto não é furado por corrida.
 *
 * `line` é a linha (o tronco) por onde a ligação vai sair: o id, gravado em `calls.trunk_id`, e o
 * número que ela usa agora. O teto diário conta, numa contagem só e sem repetir ligação, o que saiu
 * pela linha OU pelo número atual dela. Assim nenhuma edição de linha devolve ligações ao teto no
 * mesmo dia (revisão fria da 0.50.0): trocar o número (conta pelo id), passar o número para outra
 * linha ou apagar a linha e criar outra com ele (conta pelo número). Sem linha, o teto conta todas
 * as ligações de saída da organização.
 *
 * A organização suspensa não liga, com a política ligada ou não (seção 3.3 do desenho do R8).
 * Depois da suspensão, a trava da administração da instalação (`organization_limits.outbound_allowed`,
 * seção 3.4, fatia 7b): `false` recusa antes de ler a política, que fica como a organização deixou.
 * Sem linha de limites, a trava não existe e vale a política, como antes. Depois da trava, o teto de
 * gasto do mês (fatia 7c, `spendCapReached`), com os limites já lidos: sem teto, nada é somado nem relido.
 */
export async function checkOutboundAllowed(q: OrgQuery, toE164Input: string, clock: Clock, line?: OutboundLine | null): Promise<OutboundDecision> {
  if (await organizationSuspended(q)) return refuse(ORGANIZATION_SUSPENDED, "This organization is suspended: it does not make calls.");
  const limits = await organizationLimits(q);
  if (!limits.outboundAllowed) return refuse(OUTBOUND_NOT_ALLOWED, "Outbound calls were turned off for this organization by the installation administration.");
  if ((await spendCapReached(q, clock.now(), limits)).reached) return refuse(SPEND_CAP_REACHED, "This organization reached its monthly spending cap. The installation administration can change the cap.");
  const policy = await q.one<PolicyRow>(
    "select enabled, daily_cap_per_line, window_start::text, window_end::text, max_attempts_per_contact, timezone from outbound_policy where organization_id = $1 for update",
    [q.organizationId],
  );
  if (!policy?.enabled) return refuse("outbound_disabled", "Outbound calls are turned off for this organization.");

  const to = toE164(toE164Input) ?? toE164Input;
  const blocked = await q.one("select 1 as hit from do_not_call where organization_id = $1 and e164 = $2", [q.organizationId, to]);
  if (blocked) return refuse("do_not_call", `${to} is on the do-not-call list.`);

  const now = clock.now();
  const minute = localMinutes(now, policy.timezone);
  const start = minutesOf(policy.window_start);
  const end = minutesOf(policy.window_end);
  // A window spanning midnight, such as 22:00 to 06:00, is active on both sides.
  const inWindow = start <= end ? minute >= start && minute < end : minute >= start || minute < end;
  if (!inWindow) {
    return refuse("outside_window", `Outbound calls are allowed from ${policy.window_start.slice(0, 5)} to ${policy.window_end.slice(0, 5)} (${policy.timezone}).`);
  }

  // Each day starts at midnight in the policy time zone. The database handles daylight saving
  // changes.
  const today = await q.one<{ count: number }>(
    `select count(*)::int as count from calls
      where organization_id = $1 and direction = 'outbound' and status <> 'refused'
        and started_at >= date_trunc('day', $2::timestamptz at time zone $3) at time zone $3
        and ($4::uuid is null or trunk_id = $4 or from_e164 = $5)`,
    [q.organizationId, now, policy.timezone, line?.id ?? null, line?.e164 ?? null],
  );
  if ((today?.count ?? 0) >= policy.daily_cap_per_line) {
    return refuse("daily_cap_reached", `This line already made ${today?.count} outbound calls today; the daily cap is ${policy.daily_cap_per_line}.`);
  }

  const attempts = await q.one<{ count: number }>(
    "select count(*)::int as count from calls where organization_id = $1 and direction = 'outbound' and status <> 'refused' and to_e164 = $2",
    [q.organizationId, to],
  );
  if ((attempts?.count ?? 0) >= policy.max_attempts_per_contact) {
    return refuse("attempts_exhausted", `${to} was already called ${attempts?.count} times; the limit per contact is ${policy.max_attempts_per_contact}.`);
  }
  return { allowed: true };
}
