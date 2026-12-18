// CRM channel name longer than the previous cap (DESA-460, um contribuidor connector, #590). The name comes
// from CRM and the panel must ensure it can be saved.
import { DESKCOMM_CHANNEL_LABEL_MAX } from "@deskvoice/tools/deskcomm-channel";
import { describe, expect, it } from "vitest";
import { settingDefinition } from "../../../server/settings";
import { channelLabelOf } from "./deskcomm-crm";

const CRM = "https://crm.example.test";
const CHANNEL_ID = "6f1c2a8e-3b4d-4c5e-9f60-718293a4b5c6";
const KEY = Buffer.alloc(32, 7);
const channel = (name: string, phone: string | null = null) => ({ id: CHANNEL_ID, provider: "whatsapp", name, phone });

/** Save the connector through the route with the name supplied by the panel. Throw if API rejects it. */
async function save(channelLabel: string): Promise<unknown> {
  const definition = await settingDefinition("whatsapp.connector");
  return definition!.store({ type: "deskcomm", url: CRM, crmUrl: CRM, token: "t", channelSessionId: CHANNEL_ID, channelLabel }, KEY, undefined);
}

describe("CRM channel name", () => {
  it("a short name is sent in full", async () => {
    expect(channelLabelOf(channel("Vendas"))).toBe("Vendas");
    await expect(save(channelLabelOf(channel("Vendas")))).resolves.toMatchObject({ channelLabel: "Vendas" });
  });

  it("At 121 characters or more the panel truncates to the limit and the save succeeds", async () => {
    for (const name of ["a".repeat(DESKCOMM_CHANNEL_LABEL_MAX + 1), `Atendimento ${"x".repeat(200)}`, "😀".repeat(100)]) {
      const label = channelLabelOf(channel(name));
      expect(label.length, name).toBeLessThanOrEqual(DESKCOMM_CHANNEL_LABEL_MAX);
      expect(label.endsWith("…"), name).toBe(true);
      expect(label.slice(0, -1), name).toBe(name.slice(0, label.length - 1));
      await expect(save(label), name).resolves.toMatchObject({ channelLabel: label });
    }
  });

  it("Includes the number in the limit, so a nearly full name still fits with its number", async () => {
    const label = channelLabelOf(channel("b".repeat(DESKCOMM_CHANNEL_LABEL_MAX - 3), "+5511999990000"));
    expect(label.length).toBeLessThanOrEqual(DESKCOMM_CHANNEL_LABEL_MAX);
    await expect(save(label)).resolves.toMatchObject({ channelLabel: label });
  });

  it("API rejects values above the limit, and the panel and API share the same limit", async () => {
    await expect(save("a".repeat(DESKCOMM_CHANNEL_LABEL_MAX + 1))).rejects.toThrow();
    await expect(save("a".repeat(DESKCOMM_CHANNEL_LABEL_MAX))).resolves.toBeTruthy();
  });
});
