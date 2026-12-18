import { describe, expect, it } from "vitest";
import { applyToChangelog, assembleSection, extractSection, latestVersion } from "./assemble";
import type { Fragment } from "./fragment";

const fragment = (overrides: Partial<Fragment>): Fragment => ({
  file: "a.md",
  impact: "nothing_changes",
  section: "fixed",
  title: "Título",
  body: "Corpo. Crédito: Gonçalo Ferro.",
  attention: null,
  ...overrides,
});

describe("assembleSection", () => {
  it("puts the notice first, followed by Added, Changed, and Fixed", () => {
    const section = assembleSection(
      [
        fragment({ file: "c.md", title: "Conserto" }),
        fragment({ file: "b.md", section: "changed", impact: "operator_action", title: "Porta nova", body: "Mudou.\nCrédito: Gonçalo Ferro.", attention: "Libere a 9093.\nDepois reinicie." }),
        fragment({ file: "a.md", section: "added", impact: "new_capability", title: "Transferência" }),
      ],
      "0.2.0",
      "2026-11-10",
    );
    expect(section).toBe(
      [
        "## [0.2.0] - 2026-11-10",
        "### Action required",
        "- **Porta nova** Libere a 9093.\n  Depois reinicie.",
        "### Added",
        "- **Transferência** Corpo. Crédito: Gonçalo Ferro.",
        "### Changed",
        "- **Porta nova** Mudou.\n  Crédito: Gonçalo Ferro.",
        "### Fixed",
        "- **Conserto** Corpo. Crédito: Gonçalo Ferro.",
      ].join("\n\n"),
    );
  });

  it("omits empty sections and omits the notice when no action is required", () => {
    const section = assembleSection([fragment({})], "0.1.1", "2026-11-10");
    expect(section).toBe("## [0.1.1] - 2026-11-10\n\n### Fixed\n\n- **Título** Corpo. Crédito: Gonçalo Ferro.");
  });

  it("requires a fragment to assemble the section", () => {
    expect(() => assembleSection([], "0.1.0", "2026-11-10")).toThrow(/no fragments/);
  });
});

describe("applyToChangelog", () => {
  const section = "## [0.2.0] - 2026-11-10\n\n### Fixed\n\n- **T** C.";

  it("creates the changelog for the first release", () => {
    const changelog = applyToChangelog("", section);
    expect(changelog.startsWith("# Changelog\n")).toBe(true);
    expect(changelog.endsWith(`${section}\n`)).toBe(true);
    expect(latestVersion(changelog)).toBe("0.2.0");
  });

  it("inserts above the prior release and preserves the header", () => {
    const before = "# Changelog\n\nIntrodução.\n\n## [0.1.0] - 2026-10-01\n\n### Added\n\n- **Antiga** X.\n";
    expect(applyToChangelog(before, section)).toBe(`# Changelog\n\nIntrodução.\n\n${section}\n\n## [0.1.0] - 2026-10-01\n\n### Added\n\n- **Antiga** X.\n`);
  });

  it("treats a literal dollar sign and ampersand in release text as text", () => {
    expect(applyToChangelog("# Changelog\n", "## [0.1.0] - 2026-11-10\n\n- **T** custa $& e $1.")).toContain("custa $& e $1.");
  });
});

describe("latestVersion e extractSection", () => {
  const changelog = "# Changelog\n\n## [0.2.0] - 2026-11-10\n\n### Fixed\n\n- **Nova** N.\n\n## [0.1.0] - 2026-10-01\n\n- **Antiga** X.\n";

  it("finds the newest release or returns null when none exists", () => {
    expect(latestVersion(changelog)).toBe("0.2.0");
    expect(latestVersion("# Changelog\n")).toBeNull();
  });

  it("extracts only the requested release text", () => {
    expect(extractSection(changelog, "0.2.0")).toBe("### Fixed\n\n- **Nova** N.");
    expect(extractSection(changelog, "0.1.0")).toBe("- **Antiga** X.");
    expect(extractSection(changelog, "9.9.9")).toBeNull();
  });
});
