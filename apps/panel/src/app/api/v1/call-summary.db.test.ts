import { PURGED_SUMMARY_TEXT, withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { NOW, call, createCall, createOrganization, createUser, startPanel } from "../../../../test/kit";
import { GET as detail } from "./calls/[id]/route";

/** The call page receives the full summary while it exists and a notice when retention removes it. */
const panel = startPanel();
afterAll(() => panel.close());

async function setSummaries(purgedCall: string, keptCall: string): Promise<void> {
  await withSystem(panel.app, async (q) => {
    await q.exec("update calls set summary = $2 where id = $1", [purgedCall, PURGED_SUMMARY_TEXT]);
    await q.exec("update calls set summary = $2 where id = $1", [keptCall, "Desfecho: concluída.\nConversa:\nCliente: Queria o horário.\nAgente: Abrimos às nove."]);
  });
}

describe("call summary in the panel API", () => {
  it("Reports summary expiration instead of exposing the marker and returns unexpired summaries in full", async () => {
    const organizationId = await createOrganization(panel.app, "summary-purged");
    const { cookie } = await createUser(panel.app, organizationId, "operator");
    const purged = await createCall(panel.app, organizationId, NOW);
    const kept = await createCall(panel.app, organizationId, NOW);
    await setSummaries(purged, kept);

    // Hide the internal marker. Return the summary removal status with an empty field so the panel can
    // display it in the reader's language.
    expect((await call(detail, { cookie, params: { id: purged } })).data).toMatchObject({ summary: null, summaryPurged: true });
    const shown = await call(detail, { cookie, params: { id: kept } });
    expect(shown.data).toMatchObject({ summaryPurged: false });
    expect((shown.data as { summary: string }).summary).toContain("Cliente:");
  });
});
