/**
 * Parse and validate fragments in .changes/. Contributors describe the effect on an
 * existing installation. The release tooling calculates the version from that effect.
 */
export const IMPACTS = ["nothing_changes", "new_capability", "operator_action"] as const;
export type Impact = (typeof IMPACTS)[number];

export const SECTIONS = ["added", "changed", "fixed"] as const;
export type Section = (typeof SECTIONS)[number];

export interface Fragment {
  /** Filename reported in validation errors. */
  file: string;
  impact: Impact;
  section: Section;
  title: string;
  /** One paragraph for installation operators, including author credit. */
  body: string;
  /** Operator instructions when the impact is operator_action. */
  attention: string | null;
}

export class InvalidFragment extends Error {}

const ATTENTION_HEADING = /^##\s+(?:Action required|Requer atenção)\s*$/i;
const CREDIT = /(?:Credit|Crédito):\s*(?:Gonçalo Ferro|ARCANEX)/;
const FIELDS = ["impact", "section", "title"];

function oneOf<T extends string>(field: string, value: string | undefined, allowed: readonly T[]): T {
  const found = allowed.find((item) => item === value);
  if (found) return found;
  const options = `${allowed.slice(0, -1).join(", ")} or ${allowed.at(-1)}`;
  throw new InvalidFragment(value ? `\`${field}\` is \`${value}\`. Use ${options}.` : `missing \`${field}\` (${options})`);
}

function splitFrontmatter(text: string): { fields: Record<string, string>; rest: string[] } {
  const lines = text.replace(/^﻿/, "").replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") throw new InvalidFragment("the first line must be `---` to open the frontmatter");
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end === -1) throw new InvalidFragment("missing `---` at the end of the frontmatter");

  const fields: Record<string, string> = {};
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    const separator = line.indexOf(":");
    const key = line.slice(0, separator).trim();
    if (separator === -1 || !FIELDS.includes(key)) {
      throw new InvalidFragment(`unknown frontmatter line \`${line.trim()}\`. Supported fields: ${FIELDS.join(", ")}.`);
    }
    const value = line.slice(separator + 1).trim();
    // Strip only matching quotes around the full value.
    fields[key] = /^(["'])(.*)\1$/.exec(value)?.[2] ?? value;
  }
  return { fields, rest: lines.slice(end + 1) };
}

export function parseFragment(file: string, text: string): Fragment {
  const { fields, rest } = splitFrontmatter(text);
  const impact = oneOf("impact", fields.impact, IMPACTS);
  const section = oneOf("section", fields.section, SECTIONS);
  const title = fields.title ?? "";
  if (!title) throw new InvalidFragment("missing `title`, the bold text at the start of the release note");

  const attentionAt = rest.findIndex((line) => ATTENTION_HEADING.test(line.trim()));
  const bodyLines = attentionAt === -1 ? rest : rest.slice(0, attentionAt);
  const attentionLines = attentionAt === -1 ? [] : rest.slice(attentionAt + 1);

  // Reserve headings for the assembled changelog and the action-required marker.
  const heading = [...bodyLines, ...attentionLines].find((line) => line.startsWith("#"));
  if (heading) throw new InvalidFragment(`heading inside the fragment (\`${heading.trim()}\`). The only supported heading is \`## Action required\`.`);

  const body = bodyLines.join("\n").trim();
  if (!body) throw new InvalidFragment("empty body. Describe what the installation owner needs to know before updating.");
  if (/\n\s*\n/.test(body)) throw new InvalidFragment("the body must be a single paragraph. Put implementation details in the pull request.");
  if (!CREDIT.test(body)) throw new InvalidFragment("missing author credit. End the body with `Credit: Gonçalo Ferro.`");

  const attention = attentionLines.join("\n").trim() || null;
  if (impact === "operator_action" && !attention) {
    throw new InvalidFragment("`impact: operator_action` requires an `## Action required` section with instructions for the operator");
  }
  if (attention && impact !== "operator_action") {
    throw new InvalidFragment(`\`## Action required\` with \`impact: ${impact}\`. Use \`operator_action\` when the operator needs to do something.`);
  }

  return { file, impact, section, title, body, attention };
}
