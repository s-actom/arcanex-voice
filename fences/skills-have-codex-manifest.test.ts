// dono: Gonçalo Ferro
// motivo: Codex uses each skill's `agents/openai.yaml` for its display name, summary, sample
//   prompt and automatic selection setting. A missing manifest can leave a new skill undiscoverable.
// revisar em: 2027-05-16
import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { listSkills } from "../scripts/sync-skills";
import { REPO_ROOT, asRecord, exists, expectClean, fixture, read } from "./_lib";

const MANIFEST = "agents/openai.yaml";
const TEXT_FIELDS = ["display_name", "short_description", "default_prompt"] as const;

function check(root: string): string[] {
  const violations: string[] = [];
  for (const skill of listSkills(root)) {
    const file = `.agents/skills/${skill}/${MANIFEST}`;
    if (!exists(root, file)) {
      violations.push(`${file}: faltando`);
      continue;
    }
    let doc: Record<string, unknown>;
    try {
      doc = asRecord(parse(read(root, file)));
    } catch (error) {
      violations.push(`${file}: invalid YAML (${(error as Error).message.split("\n")[0]})`);
      continue;
    }
    const iface = asRecord(doc.interface);
    for (const field of TEXT_FIELDS) {
      const value = iface[field];
      if (typeof value !== "string" || value.trim() === "") violations.push(`${file}: interface.${field} vazio ou ausente`);
    }
    if (asRecord(doc.policy).allow_implicit_invocation !== true) violations.push(`${file}: policy.allow_implicit_invocation must be true`);
  }
  return violations;
}

describe("skills-have-codex-manifest", () => {
  it("requires every source skill to have an agents/openai.yaml with all four fields", () => {
    expectClean(
      check(REPO_ROOT),
      "Give each skill an `agents/openai.yaml` based on a neighboring manifest and the SKILL.md description. Run `pnpm skills:sync`.",
    );
  });

  it("rejects missing or unparsable manifests, empty fields, and disabled implicit invocation", () => {
    // YAML parser messages vary by version. Compare without them.
    const violations = check(fixture("skills-have-codex-manifest")).map((v) => v.replace(/ \(.*\)$/, ""));
    expect(violations.sort()).toEqual([
      ".agents/skills/deskvoice-broken/agents/openai.yaml: invalid YAML",
      ".agents/skills/deskvoice-empty/agents/openai.yaml: interface.short_description vazio ou ausente",
      ".agents/skills/deskvoice-empty/agents/openai.yaml: policy.allow_implicit_invocation must be true",
      ".agents/skills/deskvoice-missing/agents/openai.yaml: faltando",
    ]);
  });
});
