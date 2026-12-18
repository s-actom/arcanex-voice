import { describe, expect, it } from "vitest";
import { fakeFetch, fakeLookup, type RecordedRequest } from "../../test/helpers";
import { DESKCOMM_NOTE_MAX, postCallNoteToDeskcomm } from "./deskcomm-note";
import type { WhatsAppConnector } from "./whatsapp";

const TOKEN = "token-do-conector";
const CRM = "https://crm.exemplo.com";
const CANAL = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c77";
const CONVERSA = "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f55";
const COM_CRM: WhatsAppConnector = { type: "deskcomm", url: "https://intermediario.exemplo.com/wa", token: TOKEN, crmUrl: CRM };
const NOTA = { phoneE164: "+14155550123", body: "Ligação pelo ARCANEX Voice · recebida\n\nQuer orçamento de pintura da sala." };

const abriu = (): Response => new Response(JSON.stringify({ data: { conversation_id: CONVERSA, contact_id: "c3a4b5d6-1e2f-4a3b-8c4d-5e6f7a8b9c33" } }), { status: 200 });
const gravou = (): Response => new Response(JSON.stringify({ data: { id: "e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a55" } }), { status: 201 });

function crm(responder: (request: RecordedRequest) => Response = (request) => (request.url.endsWith("/open-with-contact") ? abriu() : gravou())) {
  return fakeFetch(responder);
}

/** A fetch that settles only when the `safeFetch` deadline aborts it. */
const semResposta: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });

describe("call summary as a CRM note (#330, slice 3)", () => {
  it("opens the conversation by number and writes its note using the token", async () => {
    const net = crm();
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: true, status: 201 });

    const [abrir, nota] = net.requests;
    expect(abrir?.url).toBe(`${CRM}/api/v1/conversations/open-with-contact`);
    expect(abrir?.body).toEqual({ phone_number: NOTA.phoneE164 });
    expect(abrir?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(nota?.url).toBe(`${CRM}/api/v1/conversations/${CONVERSA}/notes`);
    expect(nota?.method).toBe("POST");
    expect(nota?.body).toEqual({ body: NOTA.body });
    expect(nota?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(net.requests).toHaveLength(2);
  });

  it("opens the conversation on the channel selected in the panel", async () => {
    const net = crm();
    await postCallNoteToDeskcomm({ ...COM_CRM, channelSessionId: CANAL } as WhatsAppConnector, NOTA, { fetch: net.fetch, lookup: fakeLookup() });
    expect(net.requests[0]?.body).toEqual({ phone_number: NOTA.phoneE164, channel_session_id: CANAL });
  });

  it("truncates the body at the CRM limit", async () => {
    const net = crm();
    await postCallNoteToDeskcomm(COM_CRM, { ...NOTA, body: "a".repeat(DESKCOMM_NOTE_MAX + 50) }, { fetch: net.fetch, lookup: fakeLookup() });
    expect((net.requests[1]?.body as { body: string }).body).toHaveLength(DESKCOMM_NOTE_MAX);
  });

  it.each<[string, WhatsAppConnector | null]>([
    ["sem conector", null],
    ["conector deskcomm sem o endereço do CRM", { type: "deskcomm", url: "https://intermediario.exemplo.com/wa", token: TOKEN }],
    ["conector webhook", { type: "webhook", url: "https://hooks.exemplo.com/aviso", token: TOKEN }],
    ["número conectado por QR Code", { type: "waha", session: "org" }],
  ])("%s: sends nothing and does not retry", async (_caso, connector) => {
    const net = crm();
    expect(await postCallNoteToDeskcomm(connector, NOTA, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "no_crm", retry: false });
    expect(net.requests).toHaveLength(0);
  });

  it("does not retry if CRM rejects opening the conversation for a missing channel or personal contact", async () => {
    const net = crm(() => new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 }));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "no_conversation", status: 404, retry: false });
    expect(net.requests).toHaveLength(1);
  });

  it("retries a 5xx while opening the conversation because opening finds or creates it", async () => {
    const net = crm(() => new Response("{}", { status: 503 }));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "http", status: 503, retry: true });
  });

  it("does not write a note or retry when opening returns malformed 2xx", async () => {
    const net = crm((request) => (request.url.endsWith("/open-with-contact") ? new Response(JSON.stringify({ data: {} }), { status: 200 }) : gravou()));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "http", status: 502, retry: false });
    expect(net.requests).toHaveLength(1);
  });

  it("does not retry when the note is rejected with 4xx", async () => {
    const recusada = crm((request) => (request.url.endsWith("/open-with-contact") ? abriu() : new Response("{}", { status: 422 })));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: recusada.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "http", status: 422, retry: false });
  });

  it("retries token write limit 429 both when opening a conversation and writing a note", async () => {
    const naAbertura = crm(() => new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429 }));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: naAbertura.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "rate_limited", status: 429, retry: true });
    const naNota = crm((request) => (request.url.endsWith("/open-with-contact") ? abriu() : new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429 })));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: naNota.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "rate_limited", status: 429, retry: true });
  });

  it("retries with a specific reason when the selected channel returns 409 for disabled or unavailable", async () => {
    const net = crm(() => new Response(JSON.stringify({ error: { code: "state_conflict" } }), { status: 409 }));
    expect(await postCallNoteToDeskcomm({ ...COM_CRM, channelSessionId: CANAL } as WhatsAppConnector, NOTA, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "channel_unavailable", status: 409, retry: true });
    expect(net.requests).toHaveLength(1);
  });

  it("reports 422 numero_sem_whatsapp separately without retrying, and still reports invalid-number 422 as no conversation", async () => {
    const semWhatsapp = crm(() => new Response(JSON.stringify({ error: { code: "numero_sem_whatsapp", message: "Este número não tem WhatsApp." } }), { status: 422 }));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: semWhatsapp.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "no_whatsapp", status: 422, retry: false });
    const invalido = crm(() => new Response(JSON.stringify({ error: { code: "validation_error" } }), { status: 422 }));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: invalido.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "no_conversation", status: 422, retry: false });
  });

  it.each([500, 502, 503, 504])("if note creation returns %i, reports uncertain and skips retry because the note may have been stored", async (status) => {
    const net = crm((request) => (request.url.endsWith("/open-with-contact") ? abriu() : new Response("<html>Bad Gateway</html>", { status })));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "uncertain", status, retry: false });
  });

  it("if the connection drops after sending the note, reports uncertain and does not retry", async () => {
    const corta: typeof fetch = async (input) => {
      if (String(input).endsWith("/open-with-contact")) return abriu();
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
    };
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: corta, lookup: fakeLookup() })).toEqual({ ok: false, reason: "uncertain", retry: false });
  });

  it("if the note response is lost mid-read, reports uncertain and does not retry", async () => {
    const quebrada = (): Response =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"data":'));
            controller.error(new Error("terminated"));
          },
        }),
        { status: 201 },
      );
    const net = crm((request) => (request.url.endsWith("/open-with-contact") ? abriu() : quebrada()));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "uncertain", retry: false });
  });

  it("if the address guard blocks the note before sending, the CRM receives nothing and retry is allowed", async () => {
    let consultas = 0;
    // The hostname resolves publicly when opening the conversation and to an internal address when writing
    // the note.
    const troca = async (): Promise<string[]> => (++consultas === 1 ? ["93.184.216.34"] : ["10.0.0.5"]);
    const net = crm();
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: net.fetch, lookup: troca })).toEqual({ ok: false, reason: "unreachable", retry: true });
    expect(net.requests).toHaveLength(1);
  });

  it("times out and retries when the open-conversation request has no response", async () => {
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: semResposta, lookup: fakeLookup(), timeoutMs: 30 })).toEqual({ ok: false, reason: "timeout", retry: true });
  });

  it("reports an uncertain outcome after sending a note without a reply, and skips retry to avoid duplication", async () => {
    const abre: typeof fetch = async (input, init) => (String(input).endsWith("/open-with-contact") ? abriu() : semResposta(input, init));
    expect(await postCallNoteToDeskcomm(COM_CRM, NOTA, { fetch: abre, lookup: fakeLookup(), timeoutMs: 30 })).toEqual({ ok: false, reason: "uncertain", retry: false });
  });

  it("sends nothing for a nonpublic CRM address and reports the address reason", async () => {
    const net = crm();
    const privado: WhatsAppConnector = { ...COM_CRM, crmUrl: "http://10.0.0.5" } as WhatsAppConnector;
    expect(await postCallNoteToDeskcomm(privado, NOTA, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "unreachable", retry: true });
    expect(net.requests).toHaveLength(0);
  });
});
