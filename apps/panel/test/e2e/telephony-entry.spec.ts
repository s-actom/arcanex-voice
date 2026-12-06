import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { networkInterfaces } from "node:os";
import { expect, test, type Page } from "@playwright/test";
import { SipProbe, type InviteAnswer, type ProbeAnswer } from "../../../../scripts/sonda-sip/sonda";
import line from "../../src/i18n/en/line";
import { signIn, unique } from "./session";

/**
 * This machine's source address as seen by the switch: the first IPv4 address on a network interface that is
 * neither loopback nor a Docker bridge. The published port delivers the packet to Asterisk with this source
 * address (measurement M3). Override through `DESKVOICE_E2E_SIP_HOST` to run from another machine.
 */
function sipHost(): string {
  const given = process.env.DESKVOICE_E2E_SIP_HOST;
  if (given) return given;
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    if (/^(lo|docker|br-|veth)/.test(name)) continue;
    const v4 = addresses?.find((address) => address.family === "IPv4" && !address.internal);
    if (v4) return v4.address;
  }
  throw new Error("no non-loopback IPv4 address on this machine; set DESKVOICE_E2E_SIP_HOST");
}

/**
 * This machine's address on the switch's Docker network (the Asterisk container's gateway) supplies another
 * reachable source address, different from `sipHost`. Override it with `DESKVOICE_E2E_BRIDGE_HOST`.
 */
function bridgeAddress(): string {
  const given = process.env.DESKVOICE_E2E_BRIDGE_HOST;
  if (given) return given;
  const id = execFileSync("docker", ["ps", "-q", "--filter", "label=com.docker.compose.service=asterisk"], { encoding: "utf8" }).trim().split("\n")[0];
  if (!id) throw new Error("no asterisk container found; set DESKVOICE_E2E_BRIDGE_HOST");
  const gateway = execFileSync("docker", ["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}", id], { encoding: "utf8" }).trim().split(/\s+/)[0];
  if (!gateway) throw new Error("the asterisk container has no network gateway; set DESKVOICE_E2E_BRIDGE_HOST");
  return gateway;
}

/** Anota a medida no relatório e no log do CI: o PR relata o código de resposta visto. */
function measured(label: string, answer: ProbeAnswer): void {
  const text = answer.answered ? `${answer.status} ${answer.reason} (a central viu a origem ${answer.received ?? "?"}:${answer.rport ?? "?"})` : "sem resposta";
  test.info().annotations.push({ type: label, description: text });
  process.stdout.write(`[sonda] ${label}: ${text}\n`);
}

/**
 * Find Asterisk's probe request log by Call-ID, including refusal reasons "No matching endpoint found" or
 * "Not match Endpoint ACL". This is available only when the machine can reach the installation's Docker
 * daemon, as on the runner. Otherwise measure only the response code.
 */
function asteriskSaid(answers: ProbeAnswer[]): void {
  try {
    const id = execFileSync("docker", ["ps", "-q", "--filter", "label=com.docker.compose.service=asterisk"], { encoding: "utf8" }).trim().split("\n")[0];
    if (!id) return;
    const log = execFileSync("docker", ["logs", "--since", "10m", id], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    for (const answer of answers) {
      for (const entry of log.split("\n").filter((text) => answer.callId !== undefined && text.includes(answer.callId))) {
        const said = entry.replace(/\u001b\[[0-9;]*m/g, "");
        test.info().annotations.push({ type: "Asterisk", description: said });
        process.stdout.write(`[sonda] Asterisk: ${said}\n`);
      }
    }
  } catch (error) {
    process.stdout.write(`[sonda] log do Asterisk não lido: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

/**
 * `[from-trunk]` extensions matching `exten` in switch order (`dialplan show`). Return `null` if this
 * machine cannot reach the installation's Docker daemon. CI has access and must measure them.
 */
function fromTrunkMatches(exten: string): string[] | null {
  try {
    const id = execFileSync("docker", ["ps", "-q", "--filter", "label=com.docker.compose.service=asterisk"], { encoding: "utf8" }).trim().split("\n")[0];
    if (!id) return null;
    const said = execFileSync("docker", ["exec", id, "asterisk", "-rx", `dialplan show ${exten}@from-trunk`], { encoding: "utf8" });
    process.stdout.write(`[sonda] dialplan show ${exten}@from-trunk:\n${said}\n`);
    return [...said.matchAll(/^\s*'([^']+)' =>/gm)].map((match) => match[1] ?? "");
  } catch (error) {
    process.stdout.write(`[sonda] dialplan não lido: ${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
}

/** A Belo Horizonte mobile number unique to this test, used for the caller or trunk number. */
const mobile = (): string => `+55319${Array.from({ length: 8 }, () => randomInt(10)).join("")}`;

type CallRow = { id: string; agentId: string | null; direction: string; from: string | null; to: string | null; status: string; endReason: string | null };
type NoticeRow = { callId: string | null; body: string };

/** Repeat the probe once per second up to 20 times until the expected code. Return the last observed response. */
async function until(probe: SipProbe, host: string, user: string, accept: (answer: ProbeAnswer) => boolean, attempts = 20): Promise<ProbeAnswer> {
  let answer = await probe.options(host, { user });
  for (let attempt = 1; attempt < attempts && !accept(answer); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    answer = await probe.options(host, { user });
  }
  return answer;
}

/** Find the field by the beginning of its accessible name. The name includes the hint and "Provedor" also appears in other labels. */
const label = (text: string): RegExp => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
const section = (page: Page, name: string) => page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name, exact: true }) });

// R14, slice 2. The switch accepts a trunk call only from its addresses. Use the runner installation's real
// Asterisk through the published 5060/udp port. The source is the runner itself connecting through that
// port.
test("rejects calls without a line, accepts the registered line address, and rejects others", async ({ page }) => {
  test.setTimeout(240_000);
  const host = sipHost();
  const name = `Sonda ${unique()}`;
  const probe = await SipProbe.open(host);
  let trunkId: string | null = null;
  let registerId: string | null = null;
  let switchId: string | null = null;
  await signIn(page);
  try {
    // With no trunk for the probe address, the switch refuses the call (M1, source does not match a trunk).
    const stranger = `sonda-${unique()}`;
    const noLine = await probe.options(host, { user: stranger });
    measured("M1 sem linha", noLine);
    expect(noLine.answered, "the telephony server did not answer the probe at all").toBe(true);
    expect(noLine.status).not.toBe(200);
    // M3: the switch sees the sender's source address instead of the Docker bridge address.
    test.info().annotations.push({ type: "M3", description: `sonda saiu de ${probe.local.address}:${probe.local.port}; a central viu ${noLine.received}:${noLine.rport}` });
    expect(noLine.received).toBe(probe.local.address);

    // Create a IP trunk through the panel at the probe address. Point the contact at the probe port, which
    // responds to the switch's qualify request (M2).
    await page.goto("/line");
    const form = section(page, line.newLine);
    await form.getByRole("textbox", { name: `${line.name} ${line.nameHint}`, exact: true }).fill(name);
    await form.getByLabel(label(line.host)).fill(`${host}:${probe.local.port}`);
    await form.getByLabel(label(line.authMode)).selectOption({ label: line.authIp });
    await form.getByRole("button", { name: line.saveLine }).click();
    const panel = section(page, name);
    await expect(panel.getByText(`${line.allowed}:`)).toBeVisible();
    await expect(panel).toContainText(host);
    await expect(panel).toContainText(line.allowedOthers);
    const listed = (await (await page.request.get("/api/v1/trunks")).json()) as { data: Array<{ id: string; name: string }> };
    trunkId = listed.data.find((entry) => entry.name === name)?.id ?? null;
    expect(trunkId).not.toBeNull();

    // The allowlisted source passes. The switch acknowledges with 200 using the source address and trunk
    // name for identification.
    const allowed = await until(probe, host, stranger, (answer) => answer.status === 200);
    measured("M1 linha no endereço da sonda", allowed);
    expect(allowed.status).toBe(200);
    const asLine = await until(probe, host, `trunk-${trunkId}`, (answer) => answer.status === 200);
    measured("M1 linha no endereço da sonda, apresentando-se como a linha", asLine);
    expect(asLine.status).toBe(200);

    // M2 confirms that the allowlisted address answers the switch's qualify request and the line becomes
    // "Funcionando". The filter allows responses to the switch.
    await expect(async () => {
      await panel.getByRole("button", { name: line.test }).click();
      await expect(panel.getByText(line.status.ok, { exact: true })).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 120_000, intervals: [5_000] });
    const qualify = probe.seen.filter((request) => request.method === "OPTIONS");
    test.info().annotations.push({ type: "M2", description: `linha Funcionando; ${qualify.length} OPTIONS da central recebidos, de ${[...new Set(qualify.map((request) => request.from.address))].join(", ")}` });
    process.stdout.write(`[sonda] M2: linha Funcionando; OPTIONS da central vindos de ${qualify.map((request) => `${request.from.address}:${request.from.port}`).join(", ")}\n`);

    // Move the trunk to another address. The same source is now refused even if it supplies the trunk name
    // (M1, meaning the From name alone does not identify a trunk).
    const elsewhere = "198.51.100.77";
    await panel.getByLabel(label(line.host)).fill(elsewhere);
    await panel.getByRole("button", { name: line.saveLine }).click();
    await expect(panel.getByText(`${line.allowed}:`).locator("..")).toContainText(elsewhere);
    const refusedAsLine = await until(probe, host, `trunk-${trunkId}`, (answer) => answer.answered && answer.status !== 200);
    measured("M1 linha em outro endereço, apresentando-se como a linha", refusedAsLine);
    expect(refusedAsLine.answered).toBe(true);
    expect(refusedAsLine.status).not.toBe(200);
    const refused = await probe.options(host, { user: stranger });
    measured("M1 linha em outro endereço", refused);
    expect(refused.status).not.toBe(200);
    const seen = [noLine, allowed, asLine, refusedAsLine, refused];

    // A registration trunk with a hostname that never resolves has no filter (contract 8), which the panel
    // shows. Even without a filter, the From name cannot identify the trunk. The switch uses the
    // registration `line` instead.
    const created = await page.request.post("/api/v1/trunks", {
      data: { name: `${name} registro`, host: "sip.invalid", username: "sonda", password: `sonda-${unique()}${unique()}`, authMode: "register" },
    });
    expect(created.status()).toBe(200);
    registerId = ((await created.json()) as { data: { id: string } }).data.id;
    await page.reload();
    await expect(section(page, `${name} registro`)).toContainText(line.allowedEmpty);
    // Adding an extra address leaves the filter inactive. Extras alone cannot enable filtering for a
    // hostname that never resolved because they could block delivery from the registration server.
    const patched = await page.request.patch(`/api/v1/trunks/${registerId}`, { data: { matchExtra: ["198.51.100.78"] } });
    expect(patched.status()).toBe(200);
    // Saving resets the line to "não verificada". Applying the extra brings it to "warn" (empty set), or
    // "fail" if qualification already finished. Wait for config to apply so the next refusal cannot be
    // explained by an unwritten trunk.
    await expect
      .poll(async () => ((await (await page.request.get("/api/v1/trunks")).json()) as { data: Array<{ id: string; status: string; matchExtra: string[] }> }).data.find((entry) => entry.id === registerId), {
        timeout: 60_000,
      })
      .toMatchObject({ status: expect.stringMatching(/^(warn|fail)$/), matchExtra: ["198.51.100.78"] });
    await page.reload();
    await expect(section(page, `${name} registro`)).toContainText(line.allowedEmpty);
    const byNameOnly = await probe.options(host, { user: `trunk-${registerId}` });
    measured("linha por registro sem filtro (nome que não resolve, um extra), apresentando-se só pelo nome da linha", byNameOnly);
    expect(byNameOnly.answered).toBe(true);
    expect(byNameOnly.status).toBe(401);

    // Registration trunk filter (contract 11). Send registration to a second probe at the installation's
    // Docker bridge address, which supplies the `permit`. It saves the `line` that the switch put in the
    // registration Contact. The first probe uses it like the carrier would. The new trunk starts with
    // filtering enabled and rejects the first probe. Disable filtering in the panel. The first probe can
    // then use `line` as the control to show the trunk is recognized and the earlier refusal came from the
    // filter, but still cannot use the name. Re-enabling the filter rejects it again.
    const registrar = await SipProbe.open(bridgeAddress());
    try {
      const switchName = `${name} filtro`;
      const withName = await page.request.post("/api/v1/trunks", {
        data: { name: switchName, host: `${registrar.local.address}:${registrar.local.port}`, username: "sonda", password: `sonda-${unique()}${unique()}`, authMode: "register" },
      });
      expect(withName.status()).toBe(200);
      const born = ((await withName.json()) as { data: { id: string; inboundFilter: boolean } }).data;
      switchId = born.id;
      expect(born.inboundFilter).toBe(true);
      // Use the latest `line` because the switch can register again on reload with another `line`.
      const lineToken = (): string | undefined => registrar.seen.filter((request) => request.method === "REGISTER" && request.line !== undefined).at(-1)?.line;
      await expect.poll(lineToken, { timeout: 60_000 }).toBeDefined();
      test.info().annotations.push({ type: "registro", description: `REGISTER da central chegou à segunda sonda (${registrar.local.address}) com line` });
      await page.reload();
      const switchPanel = section(page, switchName);
      await expect(switchPanel).toContainText(line.allowedOthers);
      const byLine = async (accept: (answer: ProbeAnswer) => boolean): Promise<ProbeAnswer> => {
        let answer = await probe.options(host, { user: stranger, line: lineToken() });
        for (let attempt = 1; attempt < 20 && !accept(answer); attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          answer = await probe.options(host, { user: stranger, line: lineToken() });
        }
        return answer;
      };
      const bornOn = await byLine((answer) => answer.answered && answer.status !== 200);
      measured("contrato 11: linha por registro nova, filtro ligado, com o line do registro", bornOn);
      expect(bornOn.status).toBe(401);

      await switchPanel.getByRole("button", { name: line.filterOff, exact: true }).click();
      await expect(switchPanel).toContainText(line.filterSwitchedOff);
      await expect(switchPanel).not.toContainText(line.allowedOthers);
      const switchedOff = await byLine((answer) => answer.status === 200);
      measured("contrato 11: mesma linha com o filtro desligado pela tela, com o line do registro", switchedOff);
      expect(switchedOff.status).toBe(200);
      const offByName = await probe.options(host, { user: `trunk-${switchId}` });
      measured("mesma linha com o filtro desligado, apresentando-se só pelo nome da linha", offByName);
      expect(offByName.status).toBe(401);

      await switchPanel.getByRole("button", { name: line.filterOn, exact: true }).click();
      await expect(switchPanel).not.toContainText(line.filterSwitchedOff);
      await expect(switchPanel.getByRole("button", { name: line.filterOff, exact: true })).toBeVisible();
      const switchedOn = await byLine((answer) => answer.answered && answer.status !== 200);
      measured("contrato 11: mesma linha com o filtro religado pela tela, com o line do registro", switchedOn);
      expect(switchedOn.status).toBe(401);
      asteriskSaid([...seen, byNameOnly, bornOn, switchedOff, offByName, switchedOn]);
    } finally {
      await registrar.close();
    }
  } finally {
    await probe.close();
    if (trunkId) await page.request.delete(`/api/v1/trunks/${trunkId}`);
    if (registerId) await page.request.delete(`/api/v1/trunks/${registerId}`);
    if (switchId) await page.request.delete(`/api/v1/trunks/${switchId}`);
  }
});

// DESA-544, slice 1. A call to a nonnumeric destination ("abc", the account username) from a recognized
// trunk enters `[from-trunk]` and follows the `s` rule. A single-number trunk routes to that number's agent.
// A trunk with multiple numbers refuses and shows a notice. Previously, Asterisk sent 404 before Stasis and
// created no call or notice. Test against the runner installation's real Asterisk.
test("routes a non-numeric destination to the recognized line and does not return to Stasis on hang-up", async ({ page }) => {
  test.setTimeout(300_000);
  const host = sipHost();
  const name = `Destino ${unique()}`;
  const probe = await SipProbe.open(host);
  const registrar = await SipProbe.open(bridgeAddress());
  const trunks: string[] = [];
  const numbers: string[] = [];
  const pending: InviteAnswer[] = [];
  // Keep the number to delete it before deleting the trunk. A trunk with a number cannot be removed (409).
  const addNumber = async (trunkId: string, number: string, agentId: string): Promise<void> => {
    const added = await page.request.post("/api/v1/phone-numbers", { data: { trunkId, number, agentId } });
    expect(added.status()).toBe(200);
    numbers.push(((await added.json()) as { data: { id: string } }).data.id);
  };
  await signIn(page);
  const callsFrom = async (from: string): Promise<CallRow[]> =>
    ((await (await page.request.get("/api/v1/calls")).json()) as { data: CallRow[] }).data.filter((call) => call.from === from);
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 4000));
  // Call until Asterisk sends the call to Stasis. A new trunk takes a few seconds to apply. Use a different
  // caller for each attempt so counting calls matches only that attempt.
  const dial = async (from: SipProbe, to: string, line: () => string | undefined, accept: (answer: InviteAnswer, calls: CallRow[]) => boolean): Promise<{ answer: InviteAnswer; caller: string; calls: CallRow[] }> => {
    let last: { answer: InviteAnswer; caller: string; calls: CallRow[] } | null = null;
    for (let attempt = 0; attempt < 15; attempt++) {
      const caller = mobile();
      // Use the latest `line` on every attempt because the switch may register again on reload with a
      // different `line`.
      const answer = await from.invite(host, { to, from: caller, line: line() });
      pending.push(answer);
      let calls = await callsFrom(caller);
      for (let wait = 0; wait < 6 && calls.length === 0 && answer.answered; wait++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        calls = await callsFrom(caller);
      }
      last = { answer, caller, calls };
      if (accept(answer, calls)) return last;
      await answer.hangup();
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    if (!last) throw new Error("no attempt was made");
    return last;
  };
  try {
    // Real dialplan: "abc" matches only the new extension. Numbers continue to match only _+X. and _X.
    // Hang-up (h) matches nothing and does not reenter Stasis.
    const abc = fromTrunkMatches("abc");
    if (abc === null) {
      expect(process.env.CI, "in CI, the telephony server's dialplan must be readable through Docker").toBeFalsy();
      test.info().annotations.push({ type: "dialplan", description: "não lido: esta máquina não alcança o Docker da instalação" });
    } else {
      expect.soft(abc).toEqual(["_[a-zA-Z*#]."]);
      expect.soft(fromTrunkMatches("*123")).toEqual(["_[a-zA-Z*#]."]);
      expect.soft(fromTrunkMatches("+553133334444")).toEqual(["_+X."]);
      expect.soft(fromTrunkMatches("553133334444")).toEqual(["_X."]);
      expect.soft(fromTrunkMatches("s")).toEqual(["s"]);
      for (const special of ["h", "i", "t", "T", "e", "a", "o"]) expect.soft(fromTrunkMatches(special), special).toEqual([]);
    }

    const agent = await page.request.post("/api/v1/agents", { data: { name: `${name} agente`, engine: "simulated" } });
    expect(agent.status()).toBe(200);
    const agentId = ((await agent.json()) as { data: { id: string } }).data.id;

    // T4: send "abc" from an address that matches no trunk and confirm it is still refused without creating
    // a call.
    const strangerCaller = mobile();
    const stranger = await probe.invite(host, { to: "abc", from: strangerCaller });
    pending.push(stranger);
    measured("T4 endereço desconhecido, destino abc", stranger);
    expect(stranger.answered, "the telephony server did not answer the INVITE at all").toBe(true);
    expect(stranger.status).toBeGreaterThanOrEqual(300);
    await settle();
    expect(await callsFrom(strangerCaller)).toEqual([]);

    // Identify the single-number registration trunk with the registration `line` as a carrier would return
    // it. Send registration to the second probe, then call from the first using its `line` with the inbound
    // filter disabled, the path covered above by OPTIONS. This scenario checks the dialplan separately from
    // filtering.
    const single = await page.request.post("/api/v1/trunks", {
      data: { name: `${name} um número`, host: `${registrar.local.address}:${registrar.local.port}`, username: "sonda", password: `sonda-${unique()}${unique()}`, authMode: "register" },
    });
    expect(single.status()).toBe(200);
    const singleId = ((await single.json()) as { data: { id: string } }).data.id;
    trunks.push(singleId);
    const singleNumber = mobile();
    await addNumber(singleId, singleNumber, agentId);
    const lineToken = (): string | undefined => registrar.seen.filter((request) => request.method === "REGISTER" && request.line !== undefined).at(-1)?.line;
    await expect.poll(lineToken, { timeout: 60_000 }).toBeDefined();
    expect((await page.request.patch(`/api/v1/trunks/${singleId}/inbound-filter`, { data: { enabled: false } })).status()).toBe(200);

    // T1: "abc" through the single-number trunk is answered by its agent (it used to return 404).
    const answered = await dial(probe, "abc", lineToken, (answer) => answer.status === 200);
    measured("T1 linha de um número, destino abc", answered.answer);
    expect(answered.answer.status, "the call to 'abc' on a one-number line was not answered").toBe(200);
    expect(answered.calls).toMatchObject([{ direction: "inbound", agentId, to: singleNumber }]);
    // T3: the answered call hangs up without creating another call.
    await answered.answer.hangup();
    await settle();
    expect.soft(await callsFrom(answered.caller)).toHaveLength(1);

    // T5: the trunk's number still reaches the same agent on the same number with "+".
    const numeric = await dial(probe, singleNumber, lineToken, (answer) => answer.status === 200);
    measured("T5 linha de um número, destino numérico", numeric.answer);
    expect(numeric.answer.status).toBe(200);
    expect(numeric.calls).toMatchObject([{ direction: "inbound", agentId, to: singleNumber }]);
    await numeric.answer.hangup();
    await settle();
    expect.soft(await callsFrom(numeric.caller)).toHaveLength(1);

    // T2: add a IP trunk with two numbers and an agent on each. "abc" does not select either one, so return
    // `no_agent` and show the original destination in the panel notice.
    const double = await page.request.post("/api/v1/trunks", { data: { name: `${name} dois números`, host: `${host}:${probe.local.port}`, authMode: "ip" } });
    expect(double.status()).toBe(200);
    const doubleId = ((await double.json()) as { data: { id: string } }).data.id;
    trunks.push(doubleId);
    for (const number of [mobile(), mobile()]) await addNumber(doubleId, number, agentId);
    const refused = await dial(probe, "abc", () => undefined, (_answer, calls) => calls.length > 0);
    measured("T2 linha de dois números, destino abc", refused.answer);
    expect(refused.calls, "the call to 'abc' on a two-number line never reached the voice process").toMatchObject([{ status: "refused", endReason: "no_agent", to: null }]);
    expect(refused.answer.status).toBeGreaterThanOrEqual(300);
    const callId = refused.calls[0]?.id;
    const notices = ((await (await page.request.get("/api/v1/notifications")).json()) as { data: NoticeRow[] }).data.filter((notice) => notice.callId === callId);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.body).toContain("“abc”");
    expect(notices[0]?.body).not.toMatch(/null|undefined/);
    // T3 also applies on refusal. A channel that hangs up inside `[from-trunk]` never reenters Stasis.
    await settle();
    expect.soft(await callsFrom(refused.caller)).toHaveLength(1);
  } finally {
    for (const answer of pending) await answer.hangup().catch(() => undefined);
    await probe.close();
    await registrar.close();
    // An abandoned trunk causes "com falha" in system health, which is tested later.
    const left: string[] = [];
    for (const id of numbers) if ((await page.request.delete(`/api/v1/phone-numbers/${id}`)).status() !== 200) left.push(`number ${id}`);
    for (const id of trunks) if ((await page.request.delete(`/api/v1/trunks/${id}`)).status() !== 200) left.push(`line ${id}`);
    expect(left, "what this test created must be removed").toEqual([]);
  }
});
