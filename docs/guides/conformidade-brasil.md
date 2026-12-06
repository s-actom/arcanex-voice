<a name="conformidade-no-brasil"></a>

# Compliance in Brazil

Use this guide to understand the controls in Arcanex Voice before enabling outbound calls or
having an AI agent answer on behalf of a business. The project provides software controls.
The operator is responsible for how the installation is used. Ask qualified counsel to apply
the rules to your business.

<a name="o-que-sabemos-e-com-que-certeza"></a>

## What the project checked

The table reflects the original review on November 10, 2026. Verify current requirements at the
source before making an operational decision.

| Statement | Source | Status as recorded in the review |
|---|---|---|
| Anatel blocks lines that make many short calls | Publicly known enforcement practice | High confidence in the practice. Check current criteria with Anatel |
| New blocking criteria apply from November 12, 2026 | Press reporting | The project had not reviewed the official text |
| Provisional Measure 1,396/2026 addresses the subject and awaited regulation | Press reporting | The project had not reviewed the official text |
| LGPD applies to personal data processed during calls | Law 13,709/2018 | High confidence in general applicability. Application to an individual case varies |

<a name="onde-conferir"></a>

### Where to verify requirements

- **Anatel:** check the agency's official site for telemarketing rules and criteria for blocking lines.
- **Provisional measure and its status:** check the Planalto and National Congress legislation portals.
- **ANPD:** consult the national data protection authority's LGPD guidance.
- **Your carrier:** ask in writing which terms and call limits apply to your SIP trunk.

Use those sources for decisions that could affect the business's number.

<a name="ligações-recebidas"></a>

## Inbound calls

Answering a call with AI carries its own privacy and disclosure considerations.

<a name="1-a-conversa-é-registrada"></a>

### 1. Recording and transcription

Arcanex Voice keeps the call transcript and events. Audio recording starts disabled. An owner
or administrator can enable it for an organization in **Settings → Privacy → Call recordings**.
Conversation transcripts and recordings involving an identifiable person are personal data.
Voice data merits particular care.

The call opens with a notice about recording, and the notice appears on the timeline. Decide
whether to enable audio recording, make the notice reflect your actual data use, choose how
long to keep transcripts and recordings, and control access. See [retention and erasure](#retention-and-erasure).

<a name="2-a-pessoa-está-falando-com-uma-ia"></a>

### 2. Tell callers when an AI agent answers

Consider disclosing AI in the greeting. It avoids surprising the caller midway through the
conversation. Check whether your sector has specific disclosure rules.

Adapt one of these sample greetings to your business:

```text
pt-BR: "Olá, aqui é a Lia, assistente virtual da Clínica Aurora. Esta conversa é atendida por
uma inteligência artificial e pode ser registrada para melhorar o atendimento."

en: "Hello, this is Lia, the virtual assistant at Aurora Clinic. This call is handled by an
artificial intelligence and may be recorded to improve the service."

es: "Hola, soy Lia, la asistente virtual de la Clínica Aurora. Esta llamada es atendida por
una inteligencia artificial y puede quedar registrada para mejorar el servicio."
```

The source review did not identify a general LGPD requirement to announce AI aloud. It cited
Article 9 on information at the time of processing and noted disclosure of international
transfers. Check sector-specific rules. A greeting does not cover the purpose, legal basis, or
retention period. Provide this information in your privacy notice.

<a name="3-dados-sensíveis"></a>

### 3. Sensitive data

Before using an agent in a clinic, law office, financial service, or another business that
handles sensitive data:

- Define what the agent must avoid asking or recording.
- Review the AI provider's agreements, especially its retention and data-use terms.
- Keep track of what remains on the VPS and what leaves it. Arcanex Voice sends no telemetry.

<a name="4-o-que-sai-do-país-e-para-onde"></a>

### 4. International data transfers

Data storage and processing location are separate questions. The original source records these
paths and dates:

| Data | Destination | Evidence |
|---|---|---|
| Call audio and transcript with `gemini-live` | Google did not publish the countries in which the Gemini Developer API processes data | Official Google forum request remained open on November 2, 2026. Vertex AI offered an explicit region |
| Call audio and transcript with `openai-realtime` | OpenAI, based on the project and region selected in its account. The documentation listed residency options including the United States, Europe, United Kingdom, and Japan | OpenAI data documentation read November 12, 2026 |
| `simulated` calls | The same server | Engine code |
| Phone call audio | Your SIP trunk carrier | Trunk configuration |
| QR-paired WhatsApp messages (WAHA) | Meta's WhatsApp servers. The WAHA service itself runs on your VPS | WhatsApp settings |
| DeskcommCRM or operator webhook connector messages | The configured address and any onward recipients of that system | WhatsApp settings |
| Data from `call_webhook` or webhook notifications | Addresses in the allowed webhooks list | Allowed webhook settings |
| Database, transcripts, and enabled recordings | Your VPS in its contracted country | Installation |

1. The source guide cited Resolution CD/ANPD No. 19/2024 for international transfers, including
   standard contractual clauses as one mechanism. Confirm which mechanism applies with counsel.
2. A VPS in Brazil can store data in Brazil while an AI provider processes audio elsewhere.
3. Cite the source and date for any processing claim. If a location must be guaranteed, use a
   provider contract or offering that states the location in writing.

<a name="ligações-de-saída"></a>

## Outbound calls

<a name="o-recurso-vem-desligado"></a>

### Enablement starts disabled

A new Arcanex Voice installation cannot make outbound calls until the owner enables the policy
in the panel. The owner states the purpose and the legal basis. Describe the actual operation.
If the basis is unclear, get advice first.

<a name="os-cinco-controles"></a>

### Five controls

| Control | Effect | Default |
|---|---|---|
| Daily cap per line | Refuses calls after the limit is reached | 200 calls |
| Do-not-call list | Refuses calls to a listed number regardless of its format | Empty |
| Calling window | Refuses calls outside the permitted hours | 9 a.m. to 8 p.m. in the configured time zone |
| Attempts per person | Refuses further attempts after the limit | 3 attempts |
| Recording notice | Tells the caller at the start that the conversation is recorded | Always |

The defaults reflect project choices. Your applicable rules may require a lower volume,
different hours, or additional weekday and holiday restrictions. Check and adjust them.

<a name="o-que-conferir-antes-de-ligar-o-recurso"></a>

### Before enabling outbound calls

- [ ] Check current Anatel rules for telemarketing and blocking lines at the official source.
- [ ] Determine whether the use qualifies as active telemarketing. A reminder for an appointment
      the customer booked and an unsolicited sales offer are different activities.
- [ ] Check whether you need prior consent and how you can show it was given.
- [ ] Check for a required number range or caller identification.
- [ ] Check for do-not-call registries your industry must honor.
- [ ] Ask the carrier for trunk usage limits in writing.
- [ ] Give people a way to opt out and assign someone to maintain the do-not-call list.
- [ ] Set call caps, windows, and retry limits for your applicable rules.
- [ ] Make sure the purpose and legal basis in the panel describe your actual calls.

Resolve every item before enabling the policy.

<a name="chamadas-curtas"></a>

### Short calls

The enforcement pattern discussed in the source review was a large number of short calls, such
as calls that disconnect at answer or recipients hang up on immediately. Call people who expect
to hear from you, identify the caller and reason in the first sentence, and limit repeat attempts.

<a name="o-que-o-deskvoice-não-faz"></a>

### Scope of the controls

The do-not-call list is local to your installation. Operators maintain it and check any external
registries themselves. The system records the declared purpose and legal basis. It has no holiday
or day-of-week restrictions and cannot guarantee that Anatel or a carrier will keep a line active.
Bulk list imports and autodialing are out of scope. See the [outbound call policy](../doctrine/ligacoes-de-saida.md).

<a name="guardar-e-apagar"></a>

## Retention and erasure

Transcripts contain personal data. The person responsible for that data sets the retention period.
The source review did not identify a universal retention duration under LGPD.

Set the conversation retention period in Settings. It applies per organization, and only an
owner or administrator can change it.

- A blank period keeps data indefinitely. This is the default, including for installations
  that predate the setting.
- Enter between 30 and 3,650 days. The 30-day minimum protects recent calls.
- After expiry, the system replaces each utterance with a marker. The call, timestamp, and
  other timeline entries remain, and the timeline indicates that the speech was erased.
- The call summary, which may quote the caller, is replaced with a marker at the same time.
  The call screen identifies retention as the reason.
- The cleanup runs when you save the period, then daily.
- Enabled audio recordings past the same deadline are deleted in the same run. The log counts
  the deleted files.
- Cleanup is irreversible. The panel asks for confirmation before saving a period that deletes data.

**Call recordings** is a per-organization switch in the same screen, available to owners and
administrators and disabled by default. It takes effect on the next call. Turning it off leaves
existing recordings subject to retention, or kept indefinitely if no period is set. Each call
minute takes an estimated 1.9 MB for two channels at 8 kHz and 16 bits. This is a calculation.
Without retention, usage grows until you remove recordings or reach disk capacity. With less
than 1 GiB free, the call proceeds without recording and the timeline shows why.

**Voicemail** requires call recording. It plays a prerecorded notice before saving the message
and leaves out audio from before the notice ends. The message is the call's recording, so both
retention and caller-requested erasure apply. The notice cannot be edited in the panel. If you
need different wording, leave voicemail disabled. See [decision 0018](../decisions/0018-caixa-postal.md).

The `recordings` volume stores audio and voicemail without encryption at rest. Control access
to the VPS, its disk, and any copy of the disk.

Four types of data come from the conversation. The retention schedule covers the first three:

- Transcripts in call events.
- Audio recordings, if enabled.
- Call summaries, which are replaced with a marker on expiry.
- Tool arguments recorded in the timeline, such as a WhatsApp message body.

`install/backup.sh` retains the 14 latest backups. Existing backups keep a copy of the database
until the backups themselves are removed. A database erasure does not alter those backups.
Audio stays in `recordings`, outside the backup. A restore on another VPS restores call records
without audio, and disk loss can take the audio with it.

**Caller data export** is on the same privacy screen. Enter a phone number to export its calls
for that organization, their events, and its do-not-call entry. Expired speech shows as erased.
Each call's `recording` field indicates whether audio exists. Audio has its own player and is
not embedded in the text export, where it would add about 2.5 MB per minute. If a caller asks
for audio, provide it separately for each call. If the person used more than one phone number,
export each number. The export only includes data from your organization.

Treat the exported file as personal data outside the database. Use the channel agreed with the
requester and delete your copy after delivery.

**Recording download links** are available on a call with a recording, to owners and
administrators. A link lasts 72 hours and permits 10 downloads. Opening its page does not use a
download. The panel shows the URL once, lists active links, and can revoke all links for a call
immediately. A link stops working when an erasure request removes the call or retention removes
the audio.

1. Anyone with a link can download the conversation, including the agent's voice. Send it only
   to the person who requested it.
2. The link uses the installation's public address. Without a domain, the panel stays inside
   the VPS and the link stays private to that network. See [decision 0011](../decisions/0011-sem-dominio-o-painel-nao-vai-para-a-internet.md).
3. A custom proxy in front of Caddy can record the URL path in its request log. Treat that log
   as personal data or exclude `/s/` from the proxy log.

The privacy log records retention changes and previous values, recording toggles, counts of
expired utterances and recordings, caller data exports and phone numbers, link creation and
revocation, and each download. The export log retains the number after transcript expiry to
record that the request was fulfilled.

See the original decisions on [privacy controls](../decisions/0014-direitos-de-quem-ligou-pela-tela.md),
[recording off by default](../decisions/0016-gravacao-desligada-de-fabrica.md), and
[temporary recording links](../decisions/0019-link-temporario-do-titular.md).

<a name="para-implementadores"></a>

## For implementers

- Ask the client to decide whether to enable outbound calls. Have them read and complete their
  own declared purpose.
- Describe the controls and verified sources without promising compliance.
- Record who is responsible for operating the installation and maintaining its do-not-call list.
- Keep the number, trunk, and AI provider accounts in the client's name.

See the [implementation guide](ganhar-dinheiro-implementando.md).

<a name="como-este-guia-é-mantido"></a>

## Maintaining this guide

If you find a discrepancy or check a source this guide marked unverified, open a PR with the
original source and the date you read it. Keep press reporting marked as such until someone
checks the official text. See [decision 0004](../decisions/0004-ligacoes-de-saida-desligadas.md)
for the original outbound policy rationale.
