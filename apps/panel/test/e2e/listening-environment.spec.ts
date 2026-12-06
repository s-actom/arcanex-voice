import { expect, test, type Page } from "@playwright/test";
import agents from "../../src/i18n/en/agents";
import common from "../../src/i18n/en/common";
import { signIn, unique } from "./session";

const save = async (page: Page) => {
  const patch = page.waitForRequest((request) => request.method() === "PATCH" && /\/api\/v1\/agents\/[^/]+$/.test(request.url()));
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  // The missing engine key warning is also a "status", so find only the save confirmation.
  await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toHaveText(common.actions.saved);
  return (await patch).postDataJSON() as { listeningEnvironment?: string };
};

const createAgent = async (page: Page, data: Record<string, unknown>): Promise<string> => {
  const created = await page.request.post("/api/v1/agents", { data: { name: `Ambiente ${unique()}`, ...data } });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { data: { id: string } }).data.id;
};

test("defaults to Normal, keeps it on save, and remembers Noisy after a reload", async ({ page }) => {
  await signIn(page);
  // Create without this field, like an agent from before the option appeared in the panel.
  const agentId = await createAgent(page, { engine: "openai-realtime" });

  await page.goto(`/agents/${agentId}`);
  const field = page.getByRole("combobox", { name: agents.listeningEnvironment });
  await expect(field).toHaveValue("normal");
  await expect(field.locator("option:checked")).toHaveText(agents.listeningEnvironmentNormal);

  // Saving without editing the field keeps its saved value.
  expect((await save(page)).listeningEnvironment).toBe("normal");
  await page.reload();
  await expect(page.getByRole("combobox", { name: agents.listeningEnvironment })).toHaveValue("normal");

  await page.getByRole("combobox", { name: agents.listeningEnvironment }).selectOption({ label: agents.listeningEnvironmentNoisy });
  expect((await save(page)).listeningEnvironment).toBe("noisy");

  await page.reload();
  await expect(page.getByRole("combobox", { name: agents.listeningEnvironment })).toHaveValue("noisy");
  const stored = (await (await page.request.get(`/api/v1/agents/${agentId}`)).json()) as { data: { listeningEnvironment: string } };
  expect(stored.data.listeningEnvironment).toBe("noisy");
});

test("offers Noisy on Gemini Live and preserves the choice across reloads", async ({ page }) => {
  await signIn(page);
  const agentId = await createAgent(page, { engine: "gemini-live" });

  await page.goto(`/agents/${agentId}`);
  // As vozes do Gemini na lista provam que a tela já está no motor do agente.
  const geminiVoice = page.locator("option", { hasText: /^Zephyr\b/ });
  await expect(geminiVoice).toHaveCount(1);
  const field = page.getByRole("combobox", { name: agents.listeningEnvironment });
  await expect(field).toHaveValue("normal");
  await expect(page.getByText(agents.listeningEnvironmentHint)).toHaveCount(1);
  await expect(page.getByText(agents.listeningEnvironmentOnlyProven)).toHaveCount(0);

  await field.selectOption({ label: agents.listeningEnvironmentNoisy });
  expect((await save(page)).listeningEnvironment).toBe("noisy");

  await page.reload();
  await expect(geminiVoice).toHaveCount(1);
  await expect(page.getByRole("combobox", { name: agents.listeningEnvironment })).toHaveValue("noisy");
  // Gemini supports the setting, so show no unsupported-engine or "Voltar para Normal" warning.
  const warning = page.getByText(agents.listeningEnvironmentUnproven.slice(0, agents.listeningEnvironmentUnproven.indexOf("{engine}")));
  await expect(warning).toHaveCount(0);
  await expect(page.getByRole("button", { name: agents.listeningEnvironmentBackToNormal, exact: true })).toHaveCount(0);
  const stored = (await (await page.request.get(`/api/v1/agents/${agentId}`)).json()) as { data: { listeningEnvironment: string } };
  expect(stored.data.listeningEnvironment).toBe("noisy");
});

test("reverts to Normal with a notice when an agent switches to an unsupported engine", async ({ page }) => {
  await signIn(page);

  // With an unsupported engine and Normal selected, hide the field but still tell the user the mode exists.
  const simulatedId = await createAgent(page, { engine: "simulated" });
  await page.goto(`/agents/${simulatedId}`);
  // Show the simulated engine note only after the agent's engine has loaded.
  await expect(page.getByText(agents.engineSimulated)).toBeVisible();
  await expect(page.getByRole("combobox", { name: agents.listeningEnvironment })).toHaveCount(0);
  await expect(page.getByText(agents.listeningEnvironmentOnlyProven)).toBeVisible();
  await expect(page.getByText(agents.listeningEnvironmentHint)).toHaveCount(0);

  const agentId = await createAgent(page, { engine: "openai-realtime", listeningEnvironment: "noisy" });
  await page.goto(`/agents/${agentId}`);
  const field = page.getByRole("combobox", { name: agents.listeningEnvironment });
  await expect(field).toHaveValue("noisy");
  // OpenAI gets the field's one hint without repeating the standalone note.
  await expect(page.getByText(agents.listeningEnvironmentHint)).toHaveCount(1);
  await expect(page.getByText(agents.listeningEnvironmentOnlyProven)).toHaveCount(0);
  const warning = page.getByText(agents.listeningEnvironmentUnproven.slice(0, agents.listeningEnvironmentUnproven.indexOf("{engine}")));
  await expect(warning).toHaveCount(0);

  // When switching to the unsupported simulated engine, keep the Noisy field visible with the warning.
  await page.getByRole("combobox", { name: agents.engine, exact: true }).selectOption("simulated");
  // A nota do motor simulado prova que a tela já está nele.
  const simulatedNote = page.getByText(agents.engineSimulated);
  await expect(simulatedNote).toBeVisible();
  await expect(field).toHaveValue("noisy");
  await expect(warning).toBeVisible();

  // Saving preserves the field and the warning is still present after reload.
  expect((await save(page)).listeningEnvironment).toBe("noisy");
  await page.reload();
  await expect(simulatedNote).toBeVisible();
  await expect(warning).toBeVisible();

  // When switching back to Normal, PATCH sends `normal` and the field is hidden on reload.
  await page.getByRole("button", { name: agents.listeningEnvironmentBackToNormal, exact: true }).click();
  await expect(warning).toHaveCount(0);
  expect((await save(page)).listeningEnvironment).toBe("normal");
  await page.reload();
  await expect(simulatedNote).toBeVisible();
  await expect(page.getByRole("combobox", { name: agents.listeningEnvironment })).toHaveCount(0);
});

test("marks Normal as a draft change until it is saved", async ({ page }) => {
  await signIn(page);
  const agentId = await createAgent(page, { engine: "openai-realtime", listeningEnvironment: "noisy" });
  await page.goto(`/agents/${agentId}`);

  // When Noisy is already saved, show no draft warning.
  await expect(page.getByRole("combobox", { name: agents.listeningEnvironment })).toHaveValue("noisy");
  await expect(page.getByText(agents.listeningEnvironmentUnsaved)).toHaveCount(0);

  // When switching to the unsupported simulated engine, keep the field visible because of the saved value.
  await page.getByRole("combobox", { name: agents.engine, exact: true }).selectOption("simulated");
  await expect(page.getByText(agents.engineSimulated)).toBeVisible();
  const backToNormal = page.getByRole("button", { name: agents.listeningEnvironmentBackToNormal, exact: true });
  await expect(backToNormal).toBeVisible();

  // Switching to Normal changes only the draft. Hide the field and explain that the change still needs
  // saving.
  await backToNormal.click();
  await expect(page.getByRole("combobox", { name: agents.listeningEnvironment })).toHaveCount(0);
  await expect(page.getByText(agents.listeningEnvironmentOnlyProven)).toBeVisible();
  await expect(page.getByText(agents.listeningEnvironmentUnsaved)).toBeVisible();

  // Reloading without saving keeps Noisy selected. The warning is the only prompt to save the change.
  await page.reload();
  await expect(page.getByRole("combobox", { name: agents.listeningEnvironment })).toHaveValue("noisy");

  // When switching back and saving, PATCH sends `normal`, the warning clears, and it stays clear on reload.
  await page.getByRole("combobox", { name: agents.engine, exact: true }).selectOption("simulated");
  await expect(page.getByText(agents.engineSimulated)).toBeVisible();
  await page.getByRole("button", { name: agents.listeningEnvironmentBackToNormal, exact: true }).click();
  await expect(page.getByText(agents.listeningEnvironmentUnsaved)).toBeVisible();
  expect((await save(page)).listeningEnvironment).toBe("normal");
  await expect(page.getByText(agents.listeningEnvironmentUnsaved)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(agents.listeningEnvironmentUnsaved)).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: agents.listeningEnvironment })).toHaveCount(0);
});
