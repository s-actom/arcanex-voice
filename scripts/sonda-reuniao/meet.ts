// Join Google Meet as a guest. Validate the link, append “(IA)” to the name, and run the browser
// steps. Google may change its page, so name each step in the report and take a screenshot on
// failure to show where it stopped.
import type { Page } from "./dependencias";

/**
 * Accept only a Meet meeting URL such as `https://meet.google.com/abc-defg-hij`. Reject other URLs
 * before opening the browser.
 */
export function meetingCode(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "meet.google.com" || url.port || url.username || url.password) return null;
  const code = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})$/.exec(url.pathname)?.[1];
  return code ?? null;
}

/** The meeting code grants room access. Show only its ends in the report. */
export const maskCode = (code: string): string => `${code.slice(0, 3)}-****-${code.slice(-3)}`;

/** Always end the display name with “(IA)” as required by section 6 of the design. */
export function displayName(name: string): string {
  const clean = name.replace(/\s*\(IA\)\s*$/i, "").trim() || "Arcanex Voice Probe";
  return `${clean} (IA)`;
}

export type Admission = "admitted" | "denied" | "waited_too_long" | "no_join_button";

export interface Step {
  name: string;
  atMs: number;
  ok: boolean;
  detail?: string;
}

// Browser `--lang` requests English or Portuguese. Google can ignore it.
const JOIN = /^(Ask to join|Pedir para participar|Join now|Participar agora|Participar)$/i;
const LEAVE = /Leave call|Sair da chamada/i;
const DENIED = /denied your request|recusou (o seu|seu) pedido|You can't join this video call|Não é possível participar desta videochamada|removed you|removeu você/i;
const DISMISS = /^(Got it|Entendi|Dismiss|Dispensar|Fechar|Close)$/i;
const NAME = /Your name|Seu nome|Qual é o seu nome|What's your name/i;
const CAMERA_OFF = /Turn off camera|Desativar câmera|Desligar câmera/i;

/**
 * Open the link, enter the name, disable the camera, and ask to join. Wait up to `waitMs` for
 * admission.
 */
export async function join(page: Page, link: string, name: string, waitMs: number, now: () => number, steps: Step[]): Promise<Admission> {
  const step = (stepName: string, ok: boolean, detail?: string): void => {
    steps.push({ name: stepName, atMs: now(), ok, ...(detail ? { detail } : {}) });
  };
  await page.goto(link, { waitUntil: "domcontentloaded" });
  step("abriu_o_link", true);
  for (const button of await page.getByRole("button", { name: DISMISS }).all()) await button.click({ timeout: 2000 }).catch(() => undefined);
  const nameBox = page.getByRole("textbox", { name: NAME }).first();
  const hasName = await nameBox.waitFor({ timeout: 20_000 }).then(() => true, () => false);
  if (hasName) await nameBox.fill(name);
  step("escreveu_o_nome", hasName, hasName ? undefined : "The name field is missing. The meeting page may require sign-in.");
  const camera = page.getByRole("button", { name: CAMERA_OFF }).first();
  if (await camera.isVisible().catch(() => false)) await camera.click().catch(() => undefined);
  const joinButton = page.getByRole("button", { name: JOIN }).first();
  if (!(await joinButton.waitFor({ timeout: 20_000 }).then(() => true, () => false))) {
    step("pediu_para_entrar", false, "The button to request admission is missing.");
    return "no_join_button";
  }
  await joinButton.click();
  step("pediu_para_entrar", true);
  const outcome = await Promise.race([
    page.getByRole("button", { name: LEAVE }).first().waitFor({ timeout: waitMs }).then(() => "admitted" as const),
    page.getByText(DENIED).first().waitFor({ timeout: waitMs }).then(() => "denied" as const),
  ]).catch(() => "waited_too_long" as const);
  step("resposta_do_anfitriao", outcome === "admitted", outcome);
  return outcome;
}

/**
 * Leave using the meeting button. If it is gone because the meeting ended, close the page anyway.
 */
export async function leave(page: Page): Promise<boolean> {
  const button = page.getByRole("button", { name: LEAVE }).first();
  return button.click({ timeout: 5000 }).then(() => true, () => false);
}
