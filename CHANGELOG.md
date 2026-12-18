# Arcanex Voice changelog

Release notes are generated from `.changes/` and describe what operators need to know before updating.

This changelog records the independent Arcanex Voice release series. The [historical release archive](docs/history/historico-de-releases.pt-BR.md) preserves earlier version history in Brazilian Portuguese.

## [1.1.0] - 2026-12-18

### Added

- **Install ARCANEX Voice on a personal computer, and finish a new installation in one run** The installation command now continues on macOS through `install/mac.sh`, and Windows has `install/windows.ps1`. A fresh Linux installation no longer stops after installing Docker or asks for a manual `git checkout`. Existing installations need no changes. Credit: Gonçalo Ferro.

### Changed

- **Licence notices and per-image SBOMs, with the ARCANEX identity** Published images include the available notices for the Node.js, Go/WaCalls and Python/Laya dependencies, and each release attaches CycloneDX SBOMs per image and architecture generated from the release builds and published image digests. The inventory covers every Node.js package without missing licence text; Laya collects the Debian base-OS and Python interpreter licences, and the non-MIT source references are gated before publication. The READMEs, brand artwork and CRM connector label use the ARCANEX identity; stored `deskcomm` settings and technical identifiers continue to work. Existing installations need no action. Credit: Gonçalo Ferro.

## [1.0.0] - 2026-12-06

### Added

- **Arcanex Voice starts its independent release series** This release introduces the Arcanex Voice project documentation and a product walkthrough recorded on a real, simulated installation. The installation and update instructions explain how to run a demo and prepare a live SIP deployment. Credit: ARCANEX.

### Changed

- **English is the default language for new installations** The dashboard opens in English until a language is selected, and new installations default to English for voice agents. Existing saved language settings remain in effect. Brazilian Portuguese and Spanish remain available. Credit: ARCANEX.

### Fixed

- **Update voice transport and support dependencies** This release updates Werift for DTLS peer authentication and refreshes the pinned PostgreSQL image and browser test tooling. Credit: ARCANEX.
