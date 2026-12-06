import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import common from "../../src/i18n/en/common";
import ivr from "../../src/i18n/en/ivr";
import { signIn, unique } from "./session";

// Convert the keypad menu announcement in the browser (DESA-187, item 3 of DESA-180). Chromium-decodable
// inputs become the line's WAV with the correct duration. Reject other inputs with an explanation and a next
// step. Never save silence.
// Files in `fixtures/` contain a project-generated synthetic mono tone at 440 Hz for 1 seconds, with no
// third-party copyright.
//
// `ffmpeg -f lavfi -i "sine=frequency=440:duration=1:sample_rate=22050" -ac 1 -b:a 32k -map_metadata -1 -fflags +bitexact tone-1s.mp3`
//
// `ffmpeg -f lavfi -i "sine=frequency=440:duration=1:sample_rate=22050" -ac 1 -c:a aac -b:a 32k -map_metadata -1 -fflags +bitexact -movflags +faststart tom-1s.m4a`

/** Resolve beside the spec without ESM or CommonJS. */
const fixture = (name: string): Promise<Buffer> => readFile(path.join(path.dirname(test.info().file), "fixtures", name));
const TOLERANCE_MS = 50;
/** Duration written to `prompt_audio_ms` for a 1-second tone is 1000 ms ± 100 (slice 1d design). */
const STORED_TOLERANCE_MS = 100;
const MIN_MS = 200;

interface Menu {
  id: string;
  name: string;
  promptAudioMs: number | null;
}

const createMenu = async (page: Page): Promise<Menu> => {
  const name = `Anúncio ${unique()}`;
  const created = await page.request.post("/api/v1/ivr-menus", { data: { name, options: [{ digit: "1", label: "Recepção", action: "transfer", transferTo: "+5531988887777" }] } });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { data: Menu }).data;
};

const menuOf = async (page: Page, id: string): Promise<Menu> => ((await (await page.request.get(`/api/v1/ivr-menus/${id}`)).json()) as { data: Menu }).data;

/** Menu row in the Phone line page. */
const rowOf = async (page: Page, menu: Menu): Promise<Locator> => {
  await page.goto("/line");
  const row = page.getByRole("listitem").filter({ has: page.getByText(menu.name, { exact: true }) });
  await expect(row).toHaveCount(1);
  return row;
};

const uploadsOf = (page: Page, menu: Menu): string[] => {
  const seen: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith(`/api/v1/ivr-menus/${menu.id}/audio`)) seen.push(request.url());
  });
  return seen;
};

/**
 * Inspect the saved content as well as "passou". Check the `prompt_audio_ms` stored in the database, the WAV
 * returned by "Ouvir" with the same duration, and the audio it contains. The 440 Hz tone crosses zero about
 * 880 times per second. Silence never crosses it, and audio at the wrong sample rate crosses at a different
 * cadence.
 */
const expectToneOfOneSecond = async (page: Page, menu: Menu): Promise<void> => {
  const stored = (await menuOf(page, menu.id)).promptAudioMs;
  expect(stored, "prompt_audio_ms gravado").not.toBeNull();
  expect(Math.abs((stored ?? 0) - 1000), `prompt_audio_ms ${stored}`).toBeLessThanOrEqual(STORED_TOLERANCE_MS);
  const { ms, pcm } = await savedWav(page, menu);
  expect(ms).toBe(stored);
  expect(Math.abs(ms - 1000), `${ms} ms`).toBeLessThanOrEqual(TOLERANCE_MS);
  // Use hysteresis so noise around zero during decoder warm-up does not count as a crossing.
  let peak = 0;
  let crossings = 0;
  let side = 0;
  for (let i = 0; i < pcm.length / 2; i += 1) {
    const sample = pcm.readInt16LE(i * 2);
    peak = Math.max(peak, Math.abs(sample));
    const now = sample > 500 ? 1 : sample < -500 ? -1 : side;
    if (side !== 0 && now !== side) crossings += 1;
    side = now;
  }
  expect(peak, "o anúncio tem som").toBeGreaterThan(1000);
  const perSecond = (crossings * 1000) / ms;
  expect(Math.abs(perSecond - 880), `${Math.round(perSecond)} cruzamentos por segundo`).toBeLessThanOrEqual(80);
};

/** Server's WAV: mono PCM16 at 8 kHz, its duration in milliseconds, and the samples. */
const savedWav = async (page: Page, menu: Menu): Promise<{ ms: number; pcm: Buffer }> => {
  const response = await page.request.get(`/api/v1/ivr-menus/${menu.id}/audio`);
  expect(response.status()).toBe(200);
  const wav = await response.body();
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
  expect(wav.readUInt16LE(20), "PCM").toBe(1);
  expect(wav.readUInt16LE(22), "mono").toBe(1);
  expect(wav.readUInt32LE(24), "8 kHz").toBe(8000);
  expect(wav.readUInt16LE(34), "16 bits").toBe(16);
  const pcm = wav.subarray(44, 44 + wav.readUInt32LE(40));
  return { ms: Math.round((pcm.length / 2 / 8000) * 1000), pcm };
};

/** A mono WAV PCM16 at 8 kHz with `ms` of silence. The browser decodes it but it is too short. */
const shortWav = (ms: number): Buffer => {
  const samples = (ms * 8000) / 1000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(samples * 2, 40);
  return wav;
};

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("stores a one-second MP3 announcement as 8 kHz mono PCM16 WAV with the original tone", async ({ page }) => {
  const menu = await createMenu(page);
  const row = await rowOf(page, menu);
  const saved = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith(`/api/v1/ivr-menus/${menu.id}/audio`));
  await row.locator('input[type="file"]').setInputFiles({ name: "tone-1s.mp3", mimeType: "audio/mpeg", buffer: await fixture("tone-1s.mp3") });
  expect((await saved).status()).toBe(200);
  await expectToneOfOneSecond(page, menu);
  await expect(row.getByText(ivr.unreadable)).toHaveCount(0);
});

test("converts a one-second M4A announcement or shows a clear rejection", async ({ page }) => {
  const menu = await createMenu(page);
  const uploads = uploadsOf(page, menu);
  const row = await rowOf(page, menu);
  const saved = page
    .waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith(`/api/v1/ivr-menus/${menu.id}/audio`))
    .then((response) => ({ kind: "saved" as const, status: response.status() }));
  const refused = row
    .getByText(ivr.unreadable)
    .waitFor()
    .then(() => ({ kind: "refused" as const, status: 0 }));
  await row.locator('input[type="file"]').setInputFiles({ name: "tom-1s.m4a", mimeType: "audio/mp4", buffer: await fixture("tom-1s.m4a") });
  const outcome = await Promise.race([saved, refused]);
  // Handle the losing promise so it cannot produce an unhandled rejection after the test ends.
  void saved.catch(() => undefined);
  void refused.catch(() => undefined);
  test.info().annotations.push({ type: "m4a", description: outcome.kind });
  if (outcome.kind === "saved") {
    expect(outcome.status).toBe(200);
    expect((await menuOf(page, menu.id)).promptAudioMs).toBeGreaterThanOrEqual(MIN_MS);
    await expectToneOfOneSecond(page, menu);
  } else {
    // Without the AAC codec, show the error and do not upload or save anything.
    await expect(row.getByText(ivr.unreadable)).toBeVisible();
    expect(uploads).toEqual([]);
    expect((await menuOf(page, menu.id)).promptAudioMs).toBeNull();
  }
});

test("rejects a non-audio file and an announcement shorter than 0.2 seconds without uploading either", async ({ page }) => {
  const menu = await createMenu(page);
  const uploads = uploadsOf(page, menu);
  const row = await rowOf(page, menu);
  const input = row.locator('input[type="file"]');

  await input.setInputFiles({ name: "nota.mp3", mimeType: "audio/mpeg", buffer: Buffer.from("isto não é áudio, é uma nota em texto") });
  await expect(row.getByText(ivr.unreadable)).toBeVisible();

  // The browser opens this file, but at 0,1 seconds it would save silence as the announcement.
  await page.reload();
  const again = page.getByRole("listitem").filter({ has: page.getByText(menu.name, { exact: true }) });
  await again.locator('input[type="file"]').setInputFiles({ name: "curto.wav", mimeType: "audio/wav", buffer: shortWav(100) });
  await expect(again.getByText(ivr.unreadable)).toBeVisible();

  expect(uploads).toEqual([]);
  expect((await menuOf(page, menu.id)).promptAudioMs).toBeNull();
});

test("shows the specific server error for announcements shorter than 0.2 seconds", async ({ page }) => {
  const menu = await createMenu(page);
  const row = await rowOf(page, menu);
  // The panel rejects it before upload. To exercise route rejection, send PUT from the panel using the
  // 1-second tone and replace it before it reaches the server with a WAV of 0,1 seconds.
  await page.route(`**/api/v1/ivr-menus/${menu.id}/audio`, (route) =>
    route.request().method() === "PUT" ? route.continue({ postData: shortWav(100) }) : route.continue(),
  );
  const refused = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith(`/api/v1/ivr-menus/${menu.id}/audio`));
  await row.locator('input[type="file"]').setInputFiles({ name: "tone-1s.mp3", mimeType: "audio/mpeg", buffer: await fixture("tone-1s.mp3") });
  const response = await refused;
  expect(response.status()).toBe(400);
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("ivr_prompt_too_short");
  await expect(row.getByText(common.errors.ivr_prompt_too_short)).toBeVisible();
  await expect(row.getByText(common.errors.fallback)).toHaveCount(0);
  expect((await menuOf(page, menu.id)).promptAudioMs).toBeNull();
});
