import { defineConfig, devices } from "@playwright/test";

/**
 * Testes de tela: dirigem o Chromium contra um painel que já está no ar. Não sobem nada sozinhos.
 * No CI rodam no job `install`, depois da instalação de verdade; na sua máquina, contra o painel
 * que você subiu (o passo a passo está na skill `deskvoice-contribuir`).
 *
 * - `DESKVOICE_E2E_URL`: endereço do painel (padrão: a porta local que o instalador escolhe sem domínio).
 * - `DESKVOICE_E2E_EMAIL` e `DESKVOICE_E2E_PASSWORD`: o dono. Sempre por variável, nunca no arquivo.
 */
export default defineConfig({
  testDir: ".",
  // Rastros e capturas em `test-results/`, relatório em `playwright-report/`: nomes que as cercas
  // e o `.gitignore` já tratam como saída gerada.
  outputDir: "test-results",
  // Um painel, um banco: em série, cada teste vê só o que ele mesmo fez.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // Uma nova tentativa no CI, onde o navegador divide o runner com a instalação inteira, para o log
  // mostrar se a falha é estável. Mas o teste que só passa na segunda REPROVA o job: um teste de
  // tela instável numa instalação de verdade costuma ser corrida no produto (a tela antes do dado),
  // e o relatório só sobe em falha, então "flaky" verde seria silêncio.
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]] : [["list"]],
  use: {
    baseURL: process.env.DESKVOICE_E2E_URL ?? "http://127.0.0.1:3080",
    // Specs use English unless they select a different dashboard language explicitly.
    locale: "en-US",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
