import { parseArgs } from "node:util";
import { describe, expect, it } from "vitest";
import { cliArgs } from "./args";

const options = { email: { type: "string" }, "password-stdin": { type: "boolean" } } as const;

describe("cliArgs", () => {
  it("removes the leading `--` that pnpm passes before options", () => {
    expect(cliArgs(["--", "--email", "a@b.co", "--password-stdin"])).toEqual(["--email", "a@b.co", "--password-stdin"]);
  });

  it("preserves arguments passed directly without `--`", () => {
    expect(cliArgs(["--email", "a@b.co"])).toEqual(["--email", "a@b.co"]);
  });

  it("preserves an internal `--` as the end-of-options marker", () => {
    expect(cliArgs(["--email", "a@b.co", "--", "resto"])).toEqual(["--email", "a@b.co", "--", "resto"]);
  });

  it("lets parseArgs read options in the format used by the installer", () => {
    const { values } = parseArgs({ args: cliArgs(["--", "--email", "a@b.co", "--password-stdin"]), options });
    expect(values).toEqual({ email: "a@b.co", "password-stdin": true });
  });

  it("shows that parseArgs rejects the raw pnpm arguments", () => {
    expect(() => parseArgs({ args: ["--", "--email", "a@b.co", "--password-stdin"], options })).toThrow(/positional/);
  });
});
