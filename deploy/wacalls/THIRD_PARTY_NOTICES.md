# Third-party notices — Arcanex Voice WaCalls image

This image builds the optional WhatsApp voice-call bridge from the vendored
WaCalls source archive at commit
`a6f66b912b6eb3e6970dae8b6460d54370426714`:

- WaCalls (upstream: https://github.com/JotaDev66/WaCalls): MIT License,
  Copyright (c) 2026 jotadev66. The image is built from the pinned source
  revision `a6f66b912b6eb3e6970dae8b6460d54370426714`; see `CREDITS.md` in
  the Arcanex Voice repository for the maintained-source provenance. The
  upstream `LICENSE` is at `/usr/share/licenses/wacalls/LICENSE`.
- MLow codec, bundled by WaCalls: MIT License. Its license is at
  `/usr/share/licenses/wacalls/mlow/LICENSE`.
- `whatsmeow` (https://github.com/tulir/whatsmeow; Go module path
  `go.mau.fi/whatsmeow`) at module version
  `v0.0.0-20261116172437-19d61352436f`: MPL-2.0. The exact upstream source is
  https://github.com/tulir/whatsmeow/tree/19d61352436f. The source is built
  without local patches. The MPL-2.0 text is copied to
  `/usr/share/licenses/wacalls/MPL-2.0.txt`.

The complete list of Go modules in the pinned `go.mod` graph is in
`/usr/share/licenses/wacalls/go/MODULES.txt`. Each row records the number of
licence files copied and their source: `module` when the collector copied them
from the module source, `fallback` when it used the committed fallback manifest,
and `none` when neither supplied a licence file. The licence files themselves
are under `/usr/share/licenses/wacalls/go/modules/`. No module is silently
omitted. `/usr/share/licenses/wacalls/go/FALLBACKS.txt` records each fallback's
upstream path, source URL and revision, module archive URL, retrieval date, and
SHA-256.

The committed `go-license-fallbacks/` directory contains only verified upstream
licence texts and a manifest. It currently covers the three modules whose
licence files were missing from an earlier image inventory:
`github.com/agnivade/levenshtein@v1.2.1` (`License.txt`, MIT, Copyright (c) 2015
Agniva De Sarker), `github.com/kr/pretty@v0.3.1` (`License`, MIT, Copyright 2012
Keith Rarick), and `github.com/kr/text@v0.2.0` (`License`, MIT, Copyright 2012
Keith Rarick). Those module archives do contain those files, and the collector
also matches their mixed-case names; the committed fallback is still copied for
the exact `module@version` match, replacing the same relative path without
adding a second file. The files are part of the Docker build context and are
never fetched from the network.

MPL-2.0 requires recipients of the executable form to be able to obtain the
source of MPL-covered files. The exact `whatsmeow` revision above and the
generated module inventory provide that source reference. No licence is
changed or replaced by ARCANEX.

The WaCalls source also uses other Go modules with their own licenses. Those
licences are copied from the module sources into the generated inventory; if a
module tree yields no licence file, the committed fallback or an explicit
`none` row records it.
