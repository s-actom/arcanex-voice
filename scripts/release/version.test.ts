import { describe, expect, it } from "vitest";
import type { Fragment } from "./fragment";
import { computeBump, nextVersion, requiresOperatorAction } from "./version";

describe("computeBump", () => {
  it("uses patch for fixes alone", () => {
    expect(computeBump(["nothing_changes", "nothing_changes"])).toBe("patch");
  });

  it("uses minor for new capabilities", () => {
    expect(computeBump(["nothing_changes", "new_capability"])).toBe("minor");
  });

  it("uses minor for operator action", () => {
    expect(computeBump(["operator_action"])).toBe("minor");
  });

  it("requires an explicit major version request", () => {
    expect(computeBump(["nothing_changes"], true)).toBe("major");
  });

  it("refuses to cut a release without fragments even when major is requested", () => {
    expect(() => computeBump([], true)).toThrow(/no fragments/);
  });
});

describe("nextVersion", () => {
  it.each([
    ["0.0.0", "minor", "0.1.0"],
    ["1.4.2", "patch", "1.4.3"],
    ["1.4.2", "minor", "1.5.0"],
    ["v1.4.2", "major", "2.0.0"],
  ] as const)("%s + %s = %s", (current, bump, expected) => {
    expect(nextVersion(current, bump)).toBe(expected);
  });

  it("rejects versions outside X.Y.Z", () => {
    expect(() => nextVersion("1.4", "patch")).toThrow(/X\.Y\.Z/);
  });
});

describe("requiresOperatorAction", () => {
  const base: Fragment = { file: "a.md", impact: "new_capability", section: "added", title: "T", body: "B", attention: null };

  it("keeps the flag separate from the version number", () => {
    expect(requiresOperatorAction([base])).toBe(false);
    expect(requiresOperatorAction([base, { ...base, impact: "operator_action", attention: "Faça X." }])).toBe(true);
  });
});
