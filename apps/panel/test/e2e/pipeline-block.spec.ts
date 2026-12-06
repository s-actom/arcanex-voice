// Agent page's "Pipeline" section in the browser (pipeline slice 5b-2, caveats 1 and 2 of DESA-437). For
// ElevenLabs voices, Listen reports an error when the sample URL fails and when the browser rejects
// `play()`. Saving an agent includes `pipeline` in PATCH only when selecting Pipeline or switching away from
// it (slice 6b).
// The CI installation has no ElevenLabs or brain keys. Intercept the voice, brain, and model lists in the
// browser with the expected route shapes. The page, save, PATCH, and subsequent agent read are from the real
// installation.
import { expect, test, type Page, type Route } from "@playwright/test";
import agents from "../../src/i18n/en/agents";
import common from "../../src/i18n/en/common";
import { signIn, unique } from "./session";

const SAMPLE = "/e2e-amostra-da-voz-que-falha.mp3";
const VOICE = "Bia de teste";
const fill = (text: string, values: Record<string, string>): string => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

const answer = (route: Route, data: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, data }) });

/** A ElevenLabs account with one voice and sample, plus a brain that supports conversation with a priced model. */
async function interceptPieces(page: Page): Promise<{ sampleRequests: () => number }> {
  let sampleRequests = 0;
  await page.route(/\/api\/v1\/synthesizers$/, (route) =>
    answer(route, [{ id: "elevenlabs", label: "ElevenLabs", provider: "elevenlabs", processingLocation: { kind: "undeclared" }, configured: true, consent: null }]),
  );
  await page.route(/\/api\/v1\/synthesizers\/elevenlabs\/voices$/, (route) =>
    answer(route, { configured: true, failure: null, voices: [{ id: "v-bia", name: VOICE, languages: ["pt-BR"], previewUrl: SAMPLE }] }),
  );
  await page.route(/\/api\/v1\/brains$/, (route) =>
    answer(route, [
      { id: "openai", label: "OpenAI", keyUrl: "https://platform.openai.com/api-keys", chat: true, configured: true, keyCheck: { result: "accepted", status: 200, checkedAt: "2026-11-24T12:00:00.000Z" }, modelCount: 2, fetchedAt: null, agents: [] },
    ]),
  );
  const price = { centsPerMillionInputTokens: 5, centsPerMillionOutputTokens: 40, source: "teste", checkedOn: "2026-11-24" };
  await page.route(/\/api\/v1\/brains\/openai\/models$/, (route) =>
    answer(route, { fetchedAt: "2026-11-24T12:00:00.000Z", stale: false, models: [{ id: "modelo-a", label: "Modelo A", price }, { id: "modelo-b", label: "Modelo B", price }] }),
  );
  // The provider fails to serve the sample (404, no audio).
  await page.route(`**${SAMPLE}`, (route) => {
    sampleRequests += 1;
    return route.fulfill({ status: 404, contentType: "text/plain", body: "not found" });
  });
  return { sampleRequests: () => sampleRequests };
}

const createAgent = async (page: Page, data: Record<string, unknown>): Promise<string> => {
  const created = await page.request.post("/api/v1/agents", { data: { name: `Pipeline ${unique()}`, ...data } });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { data: { id: string } }).data.id;
};

const pipelineBlock = (page: Page) => page.locator("#pipeline");
const listen = (page: Page) => pipelineBlock(page).getByRole("button", { name: fill(agents.pipelineVoiceListen, { voice: VOICE }), exact: true });
const failure = (page: Page) => pipelineBlock(page).getByRole("alert").filter({ hasText: agents.pipelineVoiceSampleFailed });

test("shows a preview playback error and waits for a click before downloading", async ({ page }) => {
  await signIn(page);
  const pieces = await interceptPieces(page);
  const agentId = await createAgent(page, { engine: "gemini-live" });
  await page.goto(`/agents/${agentId}`);

  await expect(listen(page)).toBeVisible();
  // `preload="none"`: opening the page did not request the sample.
  expect(pieces.sampleRequests()).toBe(0);
  await expect(failure(page)).toHaveCount(0);

  await listen(page).click();
  await expect(failure(page)).toBeVisible();
  expect(pieces.sampleRequests()).toBeGreaterThan(0);
});

test("shows a preview playback error when the browser rejects play()", async ({ page }) => {
  // `play()` is rejected without a bad URL because the browser blocks audio playback. Only the `play()`
  // rejection reports it because the element receives no `error`.
  await page.addInitScript(() => {
    HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException("blocked by the test", "NotAllowedError"));
  });
  await signIn(page);
  const pieces = await interceptPieces(page);
  const agentId = await createAgent(page, { engine: "gemini-live" });
  await page.goto(`/agents/${agentId}`);

  await expect(listen(page)).toBeVisible();
  await expect(failure(page)).toHaveCount(0);
  await listen(page).click();
  await expect(failure(page)).toBeVisible();
  // Nothing downloaded because the browser refused before any request.
  expect(pieces.sampleRequests()).toBe(0);
});

test("saves changes on a Gemini agent without sending pipeline settings and disables Pipeline without a transcription key", async ({ page }) => {
  await signIn(page);
  await interceptPieces(page);
  const agentId = await createAgent(page, { engine: "gemini-live" });
  await page.goto(`/agents/${agentId}`);

  // The Engine field shows Pipeline as disabled.
  const engine = page.getByRole("combobox", { name: agents.engine, exact: true });
  await expect(engine).toHaveValue("gemini-live");
  await expect(engine.locator('option[value="pipeline"]')).toBeDisabled();

  // Change the pipeline selections. They stay in the panel draft.
  const model = pipelineBlock(page).getByRole("combobox", { name: agents.pipelineModel });
  await expect(model).toHaveValue("modelo-a");
  await model.selectOption("modelo-b");
  await expect(model).toHaveValue("modelo-b");

  const patch = page.waitForRequest((request) => request.method() === "PATCH" && /\/api\/v1\/agents\/[^/]+$/.test(request.url()));
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toHaveText(common.actions.saved);
  const body = (await patch).postDataJSON() as Record<string, unknown>;
  expect(body).toEqual(expect.objectContaining({ engine: "gemini-live" }));
  expect(Object.keys(body)).not.toContain("pipeline");

  // The agent remains on Gemini without a pipeline.
  const stored = (await (await page.request.get(`/api/v1/agents/${agentId}`)).json()) as { data: { engine: string; pipeline: unknown } };
  expect([stored.data.engine, stored.data.pipeline]).toEqual(["gemini-live", null]);
});

/**
 * Pipeline ready for this organization (slice 6b): `/engines` with no pipeline refusal, OpenAI transcription
 * with a key and confirmation, and a confirmed ElevenLabs account. Everything else uses the real
 * installation.
 */
async function interceptAssembled(page: Page): Promise<void> {
  await interceptPieces(page);
  await page.route(/\/api\/v1\/engines$/, async (route) => {
    const real = (await (await route.fetch()).json()) as { data: Array<Record<string, unknown>> };
    return answer(route, real.data.map((engine) => (engine.assembled === true ? { ...engine, unavailable: null } : engine)));
  });
  await page.route(/\/api\/v1\/transcribers$/, (route) =>
    answer(route, [{ id: "openai", label: "OpenAI (gpt-4o-mini-transcribe)", provider: "openai", processingLocation: { kind: "undeclared" }, keyConfigured: true, consent: { name: "Ana", at: "2026-11-26T12:00:00.000Z" } }]),
  );
  await page.route(/\/api\/v1\/synthesizers$/, (route) =>
    answer(route, [{ id: "elevenlabs", label: "ElevenLabs", provider: "elevenlabs", processingLocation: { kind: "undeclared" }, configured: true, consent: { name: "Ana", at: "2026-11-26T12:00:00.000Z" } }]),
  );
}

const CHOICE = { transcriber: "openai", brain: "openai", model: "modelo-a", synthesizer: "elevenlabs", voiceId: "v-bia" };
const engineField = (page: Page) => page.getByRole("combobox", { name: agents.engine, exact: true });
const agentPatch = (page: Page) => page.waitForRequest((request) => request.method() === "PATCH" && /\/api\/v1\/agents\/[^/]+$/.test(request.url()));

test("saves Pipeline component selections and shows the server rejection", async ({ page }) => {
  await signIn(page);
  await interceptAssembled(page);
  const agentId = await createAgent(page, { engine: "gemini-live" });
  await page.goto(`/agents/${agentId}`);

  await expect(engineField(page).locator('option[value="pipeline"]')).toBeEnabled();
  await engineField(page).selectOption("pipeline");
  await expect(engineField(page)).toHaveValue("pipeline");
  // The provisional transcription notice appears in the Engine field and the Pipeline section.
  await expect(page.getByText(agents.pipelineTranscriberProvisional, { exact: true })).toHaveCount(2);

  // Without a voice selected, saving names the missing component and sends no request.
  let patches = 0;
  page.on("request", (request) => {
    if (request.method() === "PATCH" && /\/api\/v1\/agents\/[^/]+$/.test(request.url())) patches += 1;
  });
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByText(agents.pipelineMissingPiece.voice, { exact: true })).toBeVisible();
  expect(patches).toBe(0);

  await pipelineBlock(page).getByRole("radio", { name: fill(agents.pipelineVoiceUse, { voice: VOICE }), exact: true }).check();
  await expect(page.getByText(agents.pipelineMissingPiece.voice, { exact: true })).toHaveCount(0);
  const patch = agentPatch(page);
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  const body = (await patch).postDataJSON() as Record<string, unknown>;
  // The previous engine stays in `engine`. Component choices go into `pipeline` using the 5a shape.
  expect(body).toEqual(expect.objectContaining({ engine: "gemini-live", pipeline: CHOICE }));

  // The CI installation has no brain price list. The server returns `pipeline_piece_unpriced` and the panel
  // identifies the component.
  await expect(page.getByText(common.errors.pipeline_piece_unpriced.replace("{piece}", common.pipelinePieces.brain ?? ""), { exact: true })).toBeVisible();
  const stored = (await (await page.request.get(`/api/v1/agents/${agentId}`)).json()) as { data: { engine: string; pipeline: unknown } };
  expect([stored.data.engine, stored.data.pipeline]).toEqual(["gemini-live", null]);
});

test("restores saved Pipeline selections and clears them when switching back to Gemini", async ({ page }) => {
  await signIn(page);
  await interceptAssembled(page);
  const agentId = await createAgent(page, { engine: "gemini-live" });
  // Read the agent as if already on Pipeline. CI cannot save that configuration because the brain has no
  // price.
  await page.route(new RegExp(`/api/v1/agents/${agentId}$`), async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const real = (await (await route.fetch()).json()) as { data: Record<string, unknown> };
    return answer(route, { ...real.data, pipeline: CHOICE });
  });
  await page.goto(`/agents/${agentId}`);

  await expect(engineField(page)).toHaveValue("pipeline");
  await expect(pipelineBlock(page).getByRole("radio", { name: fill(agents.pipelineVoiceUse, { voice: VOICE }), exact: true })).toBeChecked();
  await expect(pipelineBlock(page).getByRole("combobox", { name: agents.pipelineModel })).toHaveValue("modelo-a");

  await engineField(page).selectOption("gemini-live");
  const patch = agentPatch(page);
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toHaveText(common.actions.saved);
  expect((await patch).postDataJSON()).toEqual(expect.objectContaining({ engine: "gemini-live", pipeline: null }));
});

test("opens Agent, scrolls to the missing component, and skips the PATCH from another tab", async ({ page }) => {
  // Reviewer caveat on #605. The missing component is in a section of the Agent tab, but save can come from
  // any tab. The browser does not validate this section as an input. `reveal` opens the tab and scrolls to
  // the section.
  await signIn(page);
  await interceptAssembled(page);
  const agentId = await createAgent(page, { engine: "gemini-live" });
  await page.goto(`/agents/${agentId}`);
  const agentTab = page.getByRole("tab", { name: agents.tabs.agente, exact: true });
  const advancedTab = page.getByRole("tab", { name: agents.tabs.avancado, exact: true });

  // Pipeline is selected without a voice, so the voice is the missing component.
  await engineField(page).selectOption("pipeline");
  await expect(engineField(page)).toHaveValue("pipeline");
  // From the top of the Agent tab, the section is below the fold and needs scrolling to be visible.
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(pipelineBlock(page)).not.toBeInViewport();

  await advancedTab.click();
  await expect(advancedTab).toHaveAttribute("aria-selected", "true");
  await expect(pipelineBlock(page)).toBeHidden();
  await page.evaluate(() => window.scrollTo(0, 0));

  let patches = 0;
  page.on("request", (request) => {
    if (request.method() === "PATCH" && /\/api\/v1\/agents\/[^/]+$/.test(request.url())) patches += 1;
  });
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();

  await expect(agentTab).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/\?aba=agente$/);
  await expect(pipelineBlock(page)).toBeInViewport();
  await expect(page.getByText(agents.pipelineMissingPiece.voice, { exact: true })).toBeVisible();
  expect(patches).toBe(0);
});

test("keeps a pending voice visible when another engine is selected and switches only the engine when requested", async ({ page }) => {
  await signIn(page);
  await interceptAssembled(page);
  const agentId = await createAgent(page, { engine: "gemini-live" });
  await page.goto(`/agents/${agentId}`);
  await expect(engineField(page)).toHaveValue("gemini-live");
  const engineLabel = (await engineField(page).locator("option:checked").textContent()) ?? "";
  const notice = pipelineBlock(page).getByText(fill(agents.pipelineVoiceOffPipeline, { voice: VOICE, provider: "ElevenLabs", engine: engineLabel }), { exact: true });
  const usePipeline = pipelineBlock(page).getByRole("button", { name: agents.pipelineVoiceUsePipeline, exact: true });
  const radio = pipelineBlock(page).getByRole("radio", { name: fill(agents.pipelineVoiceUse, { voice: VOICE }), exact: true });

  // No warning before the section is changed.
  await expect(radio).toBeVisible();
  await expect(notice).toHaveCount(0);

  // Selecting a voice shows the warning immediately, before saving.
  await radio.check();
  await expect(notice).toBeVisible();
  await expect(usePipeline).toBeVisible();

  // Saving writes the other fields without `pipeline`. The voice stays selected, the warning stays, and the
  // tab marks an unsaved change.
  const patch = agentPatch(page);
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toHaveText(common.actions.saved);
  expect(Object.keys((await patch).postDataJSON() as Record<string, unknown>)).not.toContain("pipeline");
  await expect(radio).toBeChecked();
  await expect(notice).toBeVisible();
  await page.getByRole("tab", { name: agents.tabs.testes, exact: true }).click();
  await expect(page.getByText(agents.unsavedChanges)).toBeVisible();
  await page.getByRole("tab", { name: agents.tabs.agente, exact: true }).click();

  // The button switches the Engine selection without sending a request. Save writes it.
  let patches = 0;
  page.on("request", (request) => {
    if (request.method() === "PATCH" && /\/api\/v1\/agents\/[^/]+$/.test(request.url())) patches += 1;
  });
  await usePipeline.click();
  await expect(engineField(page)).toHaveValue("pipeline");
  await expect(notice).toHaveCount(0);
  await expect(radio).toBeChecked();
  expect(patches).toBe(0);
  const stored = (await (await page.request.get(`/api/v1/agents/${agentId}`)).json()) as { data: { engine: string; pipeline: unknown } };
  expect([stored.data.engine, stored.data.pipeline]).toEqual(["gemini-live", null]);

  // Save sends the component choices. The CI server refuses the unpriced brain as in the 6b test.
  const second = agentPatch(page);
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  expect((await second).postDataJSON()).toEqual(expect.objectContaining({ engine: "gemini-live", pipeline: CHOICE }));
});
