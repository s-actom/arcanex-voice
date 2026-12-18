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

- **Inherited code (original work):** Licensed under the MIT License; the original copyright and
  permission notice are retained in [`LICENSE`](LICENSE).
- **Contributions and modifications:** Copyright (c) 2026 Gonçalo Ferro. Licensed under the
  MIT License.
- **Historical release notes:** the [historical release archive](docs/history/historico-de-releases.pt-BR.md)
  preserves the original release notes.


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
license file are marked explicitly there. The same build inventories Debian base-OS packages and
their `/usr/share/doc/*/copyright` files via `/var/lib/dpkg/status`, copies
`/usr/share/common-licenses`, and includes the Python interpreter's `LICENSE.txt` under
`base-os/`; the Python inventory is the complete manifest for that image build. The combined
repository license is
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
