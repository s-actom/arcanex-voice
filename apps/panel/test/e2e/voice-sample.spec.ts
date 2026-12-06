// Click "Ouvir" in the Voice field (DESA-397, slice 1b, caveat on #559). The panel says
// "A amostra não tocou" if the browser rejects `play()` or `<audio>` gives `error` for a missing file. The
// `sample` is a fixture in the `/api/v1/engines` response. No real MP3 is checked in and it points to a
// nonexistent file.
import { expect, test, type Page } from "@playwright/test";
import { fill } from "../../src/i18n/locales";
import agents from "../../src/i18n/en/agents";
import { signIn, unique } from "./session";

const SAMPLE = "voice-samples/e2e-fixture/sem-arquivo.pt-BR.mp3";

/** Use a Gemini Live agent whose default engine voice has a fixture `sample`. Return the voice. */
async function openAgentWithFixtureSample(page: Page): Promise<string> {
  let voice = "";
  await page.route("**/api/v1/engines", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as { data: { id: string; defaultVoice?: string; voices?: { id: string; sample?: unknown }[] }[] };
    for (const engine of body.data) {
      if (engine.id !== "gemini-live") continue;
      voice = engine.defaultVoice ?? "";
      engine.voices = (engine.voices ?? []).map((v) => (v.id === voice ? { ...v, sample: { "pt-BR": SAMPLE } } : v));
    }
    await route.fulfill({ response, json: body });
  });
  await signIn(page);
  const created = await page.request.post("/api/v1/agents", { data: { name: `Amostra ${unique()}`, engine: "gemini-live" } });
  expect(created.status()).toBe(200);
  const agentId = ((await created.json()) as { data: { id: string } }).data.id;
  await page.goto(`/agents/${agentId}`);
  await expect(page.locator("option", { hasText: /^Zephyr\b/ })).toHaveCount(1);
  expect(voice).not.toBe("");
  return voice;
}

test("shows a preview error when the browser rejects play()", async ({ page }) => {
  await page.addInitScript(() => {
    HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException("recusado pelo teste", "NotAllowedError"));
  });
  const voice = await openAgentWithFixtureSample(page);
  const listen = page.getByRole("button", { name: fill(agents.voiceListenLabel, { voice }) });
  await expect(listen).toBeEnabled();
  await expect(page.getByText(agents.voiceSampleInPortuguese)).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: agents.voiceSampleFailed })).toHaveCount(0);
  await listen.click();
  await expect(page.getByRole("alert").filter({ hasText: agents.voiceSampleFailed })).toBeVisible();
});

test("shows a preview error when the audio file cannot load", async ({ page }) => {
  // The play() call succeeds and only requests the file. The `error` from <audio> causes "não tocou" here.
  await page.addInitScript(() => {
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      this.load();
      return Promise.resolve();
    };
  });
  const asked: string[] = [];
  await page.route(`**/${SAMPLE}`, (route) => {
    asked.push(route.request().url());
    return route.fulfill({ status: 404, body: "" });
  });
  const voice = await openAgentWithFixtureSample(page);
  const listen = page.getByRole("button", { name: fill(agents.voiceListenLabel, { voice }) });
  await expect(listen).toBeEnabled();
  await expect(page.getByText(agents.voiceSampleInPortuguese)).toBeVisible();
  // Nothing downloads before the click (`preload="none"`).
  expect(asked).toEqual([]);
  await listen.click();
  await expect(page.getByRole("alert").filter({ hasText: agents.voiceSampleFailed })).toBeVisible();
  expect(asked.length).toBeGreaterThan(0);
});
