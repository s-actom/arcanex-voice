// dono: Gonçalo Ferro
// motivo: Installation and runtime entry points must work without the former maintainers' infrastructure.
// revisar em: 2027-06-06
import { describe, expect, it } from "vitest";
import { expectClean, listFiles, read, REPO_ROOT } from "./_lib";

const formerDomains = /\b(?:hostgator\.com\.br|deskvoice\.com\.br)\b/i;
const formerHosts = /(?:github\.com\/(?:repos\/)?|raw\.githubusercontent\.com\/|ghcr\.io\/)desklabs-opensource\b/i;
const isText = (file: string): boolean => /\.(md|sh|tsx?|yml|yaml|env|json)$/.test(file);

function findDomains(root: string): string[] {
  const files = [
    "AGENTS.md", "README.md", "README.en.md", "README.es.md", "README.pt-BR.md",
    ...[".agents", ".github", "apps", "brand", "deploy", "install", "packages"].flatMap((dir) =>
      listFiles(root, dir, (file) => isText(file) && !file.includes("/test/") && !file.endsWith(".test.ts")
        && file !== "deploy/wacalls/README.md")),
  ];
  return files.filter((file) => {
    const text = read(root, file);
    return formerDomains.test(text) || formerHosts.test(text);
  });
}

describe("independent installation and runtime", () => {
  it("uses project-owned installation and release endpoints without former promotional links", () => {
    expectClean(findDomains(REPO_ROOT), "Use the Arcanex Voice project repository for installation and support references.");
  });

  it("detects links on the former hosting and product websites", () => {
    expect(formerDomains.test("https://www.hostgator.com.br/VPS")).toBe(true);
    expect(formerDomains.test("https://deskvoice.com.br/install")).toBe(true);
    expect(formerDomains.test("https://github.com/s-actom/arcanex-voice")).toBe(false);
  });

  it("detects the former repository and registry paths", () => {
    expect(formerHosts.test("https://api.github.com/repos/DeskLabs-OpenSource/ARCANEX Voice/releases")).toBe(true);
    expect(formerHosts.test("https://raw.githubusercontent.com/DeskLabs-OpenSource/ARCANEX Voice/main/install/get.sh")).toBe(true);
    expect(formerHosts.test("ghcr.io/desklabs-opensource/wacalls")).toBe(true);
    expect(formerHosts.test("ghcr.io/s-actom/deskvoice-panel")).toBe(false);
  });
});
