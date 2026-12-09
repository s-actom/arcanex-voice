# Arcanex Voice changelog

Release notes are generated from `.changes/` and describe what operators need to know before updating.

This changelog records the independent Arcanex Voice release series. The [historical release archive](docs/history/deskvoice-changelog.pt-BR.md) preserves earlier version history in Brazilian Portuguese.

## [1.0.0] - 2026-12-06

### Added

- **Arcanex Voice starts its independent release series** This release introduces the Arcanex Voice project documentation and a product walkthrough recorded on a real, simulated installation. The installation and update instructions explain how to run a demo and prepare a live SIP deployment. Credit: @s-actom.

### Changed

- **English is the default language for new installations** The dashboard opens in English until a language is selected, and new installations default to English for voice agents. Existing saved language settings remain in effect. Brazilian Portuguese and Spanish remain available. Credit: @s-actom.

### Fixed

- **Update voice transport and support dependencies** This release updates Werift for DTLS peer authentication and refreshes the pinned PostgreSQL image and browser test tooling. Credit: @s-actom.
