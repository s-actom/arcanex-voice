<a name="créditos"></a>

# Third-party notices and provenance

ARCANEX Voice is an independent open-source project maintained and developed by ARCANEX and
distributed under the MIT License. The inherited and current copyright notices are reproduced in
[`LICENSE`](LICENSE); [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) records the
third-party dependency inventory, licence texts and source references. Each future release attaches
complete CycloneDX image SBOMs per image and architecture, generated with Trivy from the published
images and the WaCalls build; the Node.js source inventory is supplementary and scoped to the release
runner platform. See [`docs/sbom.md`](docs/sbom.md).

## Copyright and license

- **Inherited code (original work):** Copyright (c) 2026 Rafael Melgaço e contribuidores.
  Licensed under the MIT License; the original copyright and permission notice are retained in
  [`LICENSE`](LICENSE).
- **ARCANEX contributions and modifications:** Copyright (c) 2026 ARCANEX. Licensed under the
  MIT License.
- **Historical attribution:** the [historical release archive](docs/history/deskvoice-changelog.pt-BR.md)
  preserves the original release notes and credits.

## Provenance

ARCANEX Voice includes code and design practices from the MIT-licensed
[DeskVoice](https://github.com/DeskLabs-OpenSource/DeskVoice) and
[DeskcommCRM](https://github.com/melgarafael/DeskcommCRM) projects. The projects documented below
retain their own copyright and license terms. Open an issue to correct any missing or inaccurate
provenance.

The imported baseline is DeskVoice v0.59.0 at commit
`70f42276f4836307f91e0795d8bbb8e71cec0a62` (2026-12-03). The import commit is
`3442dc90743cfe52b7631bdf962b8e1d915126da` (2026-12-06). The import also includes ARCANEX
adaptation work and files that are not present in the v0.59.0 tag; the exact upstream origin
of every file not present in that tag is not established, and those files are not claimed to be
upstream work. The migration baseline is pinned by `.github/scripts/deskvoice-v0.59.0.sha256`.

The `deskvoice-*` image names, `@deskvoice/*` workspace names and `DESKVOICE_*` environment
variables are retained compatibility identifiers, not current product branding.

<a name="código-e-conhecimento-trazidos-de-outro-projeto"></a>

## Code and practices from other projects

### DeskcommCRM

[DeskcommCRM repository](https://github.com/melgarafael/DeskcommCRM), MIT license.

The inherited AudioSocket bridge was ported from DeskcommCRM's voice module. It carries
Asterisk audio to the voice process. The installer's checks for the public address, interface
address, and audio port range draw on NAT and RTP issues observed in actual Deskcomm installations.

DeskcommCRM's use of WAHA informed the upstream QR-code pairing design. It showed which engine
variable to set so WAHA does not fall back to the browser-based engine, why to pin the image, how
to supply only the key hash to the container, how to set a memory cap, why to read the session
configuration before replacing it, when to log out of a failed session before starting, and how
to check a number's destination before sending. The upstream authors wrote `packages/tools/src/connectors/waha.ts` from WAHA's documentation.

DeskcommCRM's WaCalls spec 18 and `lib/wacalls/` informed WhatsApp calling. Pairing again means
deleting and recreating the session. The WaCalls re-pairing route (`POST /sessions/{id}/pair`)
leaves calls attached to the old client. Identify a session by its name with the full organization
ID because the first QR code arrives before creation returns the ID. `logged_out` means the code
expired or the device unlinked. `paired: false` with a fresh QR code is a different state. Log out
before deleting a session. The [WhatsApp calling design](docs/specs/2026-11-12-ligacao-pelo-whatsapp.md)
(section 8) records later work on one owner per call, replacing SDP on renegotiation, Brazil's
ninth digit, and refreshing the `call-list` snapshot on reconnect. The upstream authors wrote `apps/voice/src/wacalls-client.ts` from the WaCalls source contract.

DeskcommCRM's LGPD module informed the design of erasure on request in
`packages/core/src/erasures.ts`. ARCANEX Voice anonymizes the content while keeping the record of
service, previews what will be removed, and keeps a receipt identifying the requester.
@webtecnica adapted the design in PR #171.

The DeskcommCRM AI model catalog (`app/api/v1/ai/credentials`,
`ai/providers/[provider]/models`, `cron/sync-model-catalog`, `ModelPicker.tsx`, and
`lib/ai/provider-validators.ts`, read at `9dea1ee`) informed the inherited model catalog in
`packages/voice-engine/src/brains/` and `/settings/brains`. The upstream authors checked the list endpoints
and headers from `provider-validators.ts` against provider documentation. They also adopted
encrypted per-provider keys tested on saving and accent- and case-insensitive model search.
They wrote the files independently, one per provider. The `brains/` files shipped in PRs
#336 and #346. The settings screen shipped in #350 and was updated in #358.

The per-line inbound filter grew out of @webtecnica's measurement on a real installation. Asterisk
responded to SIP traffic from any source. PR #267 proposed a solution. In issue #274, the owner
chose filtering at the telephony service based on registered lines, without reusing code from #267.

The upstream repository also adapted skill-guided contributions, release fragments, the installer
structure, and project rules for system integration, versioning, and destructive actions from DeskcommCRM.

DeskcommCRM's `deskcomm-contribuir` kit also informed these parts of the upstream R9 workflow:

- **The `agents/openai.yaml` skill manifest.** The upstream authors adopted the four-field structure and
  wrote the text from each upstream skill.
- **The commit identity reminder (`warn-identity.sh`).** The upstream authors adapted the wording from
  `avisar-identidade.sh` and kept its advisory behavior. The warning never blocks a commit.
- **Preflight and local CI references.** DeskcommCRM supplied the structure: a page explaining
  the preflight script, and a recipe for running CI checks on your own machine. The upstream authors wrote
  the content from `preflight.sh` and `package.json`.
- **Read-only PR triage.** `.claude/commands/deskvoice-triagem-de-pr.md` and the
  `deskvoice-triagem-medidor`, `deskvoice-triagem-reprodutor`, and `deskvoice-triagem-cetico`
  profiles adapt the three roles' responsibilities, report structure, and rules from
  DeskcommCRM's `triagem-de-pr.md` and `triagem-*.md`. That includes reading exit status directly,
  verifying an empty `grep` with a positive control, checking real behavior, restoring deliberately
  altered test inputs byte for byte, and automatic rejection criteria. ARCANEX Voice applies its own
  `AGENTS.md`, `CONTRIBUTING.md`, and `GOVERNANCE.md`. The workflow reads only and uses the
  product rules to cover self-hosting through the measurement role.
- **Implementation with an independent verifier.** `.claude/commands/deskvoice-fatia.md`,
  `deskvoice-implementador`, and `deskvoice-verificador` adapt separate implementation and
  read-only verification, before-and-after worktree checks, verbatim acceptance criteria,
  minimal changes, evidence-backed verdicts, and rules for vetoes from `deskcomm-gov-loop.md`,
  `gov-implementer.md`, and `gov-verifier.md`. The profiles read ARCANEX Voice's `AGENTS.md` from `main`.
  The design and PR hold state. The workflow does not use a persistent loop, state file, or
  external publishing action.
- **Metrics with a declared measurement method.** `deskvoice-metricas` adapts its structure from
  `deskcomm-metricas`: pose the question before querying, explain the metric next to the number,
  distinguish `null` from zero, end with an action, use a five-part report, and list excluded
  practices. It groups references into access and LGPD, queries, and measurement pitfalls.
  The upstream authors wrote the queries, table and column references, and pitfalls from
  `db/migrations/` and ran each query against the test database before adding it.
- **Component integration checks.** `deskvoice-sistema-vivo` borrows the practice of naming the
  artifact that answers each project-rule question from DeskcommCRM's `sistema-vivo` skill.
  The questions come from [ARCANEX Voice's own rule](docs/doctrine/sistema-vivo.md).
- **Improve agent instructions with evidence.** `deskvoice-agente-de-voz` adapts the structure
  of `deskcomm-prompt` at `7769d21`: diagnose before rewriting, map symptoms to likely causes and
  edits, show the proposed change to the user, change one thing at a time, and measure from the
  change date. The skill also adapts the diagnostic and anatomy references, including the review
  checklist. The upstream authors wrote the content from `composeInstructions`, fixed system phrases, call
  analysis, timeline, and vocabulary. The original output gates, prompt versions, test button,
  and queries do not exist in this ARCANEX Voice workflow.

<a name="software-usado-como-serviço-à-parte"></a>

## Software run as a separate service

These programs run alongside ARCANEX Voice in their own containers. The optional WaCalls service
builds locally from the pinned source described below.

| Project | Role in ARCANEX Voice | License |
|---|---|---|
| [Asterisk](https://www.asterisk.org) | Telephony edge that exchanges SIP and RTP with the carrier and delivers audio through AudioSocket | GPLv2 |
| [PostgreSQL](https://www.postgresql.org) | Database and task queue | PostgreSQL License |
| [Caddy](https://caddyserver.com) | Serves the panel over HTTPS | Apache 2.0 |
| [WAHA](https://github.com/devlikeapro/waha) | Unofficial WhatsApp client that maintains a QR-code-paired session and sends messages | Apache 2.0 |
| [WaCalls](https://github.com/JotaDev66/WaCalls) | Unofficial WhatsApp client that pairs a number as a linked device for calls | MIT |

Compose references the `devlikeapro/waha` image published by its authors, pinned by version and
digest. ARCANEX Voice uses its HTTP API. WAHA has no affiliation with WhatsApp or Meta, and ARCANEX Voice
has no affiliation with WAHA.

The optional WaCalls service builds locally from the unmodified vendored build inputs at
commit `a6f66b912b6eb3e6970dae8b6460d54370426714`, Git tree
`ac644dc28613f74df6cdbb6df6d5b0ccb512f072`. The recipe and archive provenance are in
[`deploy/wacalls/README.md`](deploy/wacalls/README.md). The inherited caller-number fix forwards
`caller_pn` as `peerPhone`. See [upstream PR #69](https://github.com/JotaDev66/WaCalls/pull/69).
Only the ARCANEX Voice voice process connects to WaCalls through HTTP and SSE. WaCalls, by
JotaDev66 and Joseph Fernandes, retains its MIT license. It includes the MLow codec under its
original MIT license and uses `whatsmeow` (MPL-2.0). WaCalls is independent of WhatsApp and Meta.
ARCANEX Voice is independent of WaCalls.

The WaCalls image includes the MPL-2.0 licence text at
`/usr/share/licenses/wacalls/MPL-2.0.txt` and a generated Go module licence inventory. The exact
source for the MPL-covered `whatsmeow` module is
https://github.com/tulir/whatsmeow/tree/19d61352436f. The source was built without local patches.
The inventory under `/usr/share/licenses/wacalls/go/` records each Go module's licence files and
their source; verified upstream fallback texts for modules whose source tree yielded no licence
file in an earlier inventory are committed in
[`deploy/wacalls/go-license-fallbacks/`](deploy/wacalls/go-license-fallbacks/), with upstream
paths, source URLs, revisions, retrieval dates, and SHA-256 hashes in its manifest.

ARCANEX Voice uses Asterisk through the ARI and AudioSocket network interfaces. Asterisk retains its
own license, and ARCANEX Voice is MIT-licensed. The Asterisk authors wrote the AudioSocket protocol.

<a name="modelo-de-pesos-abertos-embutido-numa-imagem-do-projeto"></a>

## Open-weight model bundled in a project image

| Project | Role in ARCANEX Voice | License |
|---|---|---|
| [Laya](https://huggingface.co/convaiinnovations/laya) by Convai Innovations | Optional local decision model for the speech filter. It runs in the `deskvoice-laya` image from `deploy/laya/` under the `laya` Compose profile, disabled by default | Apache 2.0 |

The `deskvoice-laya` image contains the unmodified multilingual checkpoint from
`convaiinnovations/laya` on Hugging Face at `e333cb7c823cd1787276228260f56d02fbf5180b`.
`deploy/laya/weights.sha256` pins each file digest. The checkpoint was trained on
[JHU CLSP's mmBERT-base](https://huggingface.co/jhu-clsp/mmBERT-base) encoder under MIT.
The image also contains [`laya`](https://pypi.org/project/laya/) 0.4.31 (Apache 2.0),
[PyTorch](https://pytorch.org) for CPU (BSD and included component licenses), and Hugging Face's
`transformers`, `tokenizers`, `safetensors`, and `huggingface_hub` (Apache 2.0). See
`deploy/laya/requirements.txt` and `deploy/laya/requirements-torch.txt` for versions. The image
build enumerates every installed Python distribution with `importlib.metadata` and ships its
license files and generated inventory under `/usr/share/licenses/arcanex-voice/python/`:
`inventory.json`, `THIRD_PARTY_LICENSES.txt`, and `distributions/`. Distributions without a
license file are marked explicitly there. The inherited DeskVoice notice is shipped as
`/usr/share/licenses/arcanex-voice/LICENSE-DeskVoice`, the combined repository license as
`/usr/share/licenses/arcanex-voice/LICENSE`, the Apache 2.0 text as
`/usr/share/licenses/laya/LICENSE`, and the image notice as
`/usr/share/licenses/arcanex-voice/THIRD_PARTY_NOTICES.md`. The upstream authors wrote the image's HTTP server at
`deploy/laya/server.py`. The image does not run Laya's bundled server.

License sources read November 18, 2026: the pinned model card at
`huggingface.co/convaiinnovations/laya/raw/e333cb7c823cd1787276228260f56d02fbf5180b/README.md`
(`license: apache-2.0`), mmBERT-base on the Hugging Face API (`license: mit`), PyPI package
metadata at `pypi.org/pypi/laya/0.4.31/json` (`Apache-2.0`), and the package metadata installed
in the benchmark environment. Convai Innovations has no affiliation with ARCANEX Voice.

<a name="bibliotecas"></a>

## Libraries

ARCANEX Voice uses [Node.js](https://nodejs.org), [TypeScript](https://www.typescriptlang.org),
[pnpm](https://pnpm.io), [Next.js](https://nextjs.org), [React](https://react.dev), and other
libraries. The repository's `package.json` files list package names and versions, and the
generated `THIRD_PARTY_LICENSES.txt` in each image lists every installed package with its
declared licence and the licence files shipped by the package. Each library retains its authors'
licence. The complete inventory and the non-MIT licence texts are indexed in
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

<a name="fontes-do-painel"></a>

## Panel fonts

The panel uses [Atkinson Hyperlegible](https://www.brailleinstitute.org/freefont/) from the
Braille Institute and [IBM Plex Mono](https://github.com/IBM/plex) from IBM, both under the SIL
Open Font License 1.1. The files and licenses live in `apps/panel/src/app/fonts/`. They are the
unmodified Latin subsets published by [Fontsource](https://fontsource.org) 5.3.0.

<a name="aviso-gravado-da-caixa-postal"></a>

## Recorded voicemail notice

The upstream authors generated the notice in `apps/voice/assets/voicemail-notice/` on
November 15, 2026, with
[Piper](https://github.com/OHF-Voice/piper1-gpl) 1.8.0 (GPL-3.0). Piper runs outside the repository,
which contains the generated audio. Voices come from [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices)
(MIT repository). Each voice's `MODEL_CARD` records its training data license.

| Language | Voice | Training data |
|---|---|---|
| Brazilian Portuguese | `pt_BR-cadu-medium` | OHF-Voice/voice-datasets, CC0 (fine-tuned on the rdh voice, CC0) |
| English | `en_US-ljspeech-medium` | LJ Speech, public domain |
| Spanish | `es_ES-davefx-medium` | OHF-Voice/voice-datasets, CC0 (fine-tuned on the rdh voice, CC0) |

Run `scripts/aviso-da-caixa-postal/gerar.sh` to generate the three audio files.

<a name="provedores-de-ia"></a>

## AI providers

The direct voice engines use Google's Gemini Live and OpenAI's Realtime APIs. Operators contract
with the providers under their respective terms. ARCANEX Voice is independent of both providers.

<a name="pessoas"></a>

## Contributors

Contributors retain authorship and receive credit in the release notes. See [Contributing](CONTRIBUTING.md).

<a name="como-dar-crédito-num-pr"></a>

## Crediting work in a PR

When you use code, configuration, or an idea from another project, state the source and license
in the PR and add an entry here. Declare the origin of any imported code.
