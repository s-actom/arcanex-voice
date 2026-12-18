// dono: Gonçalo Ferro
// motivo: The LICENSE, CREDITS, README and image notices are the legal attribution surface. A cleanup
//   removed the inherited copyright once; these checks keep the originals and their shipped copies.
// revisar em: 2027-06-17
import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { exists, read, REPO_ROOT } from "./_lib";

const READMES = ["README.md", "README.en.md", "README.pt-BR.md", "README.es.md"];
const EXPECTED_LICENSE_SHA256 = "c0e960d91d9ef5ef63761e66abb45c94bd84d04420832ca5195739c42db4f7d0";
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const ORIGINAL_NOTICE_PHRASE: Record<string, string> = {
  "README.md": "original copyright notice",
  "README.en.md": "original copyright notice",
  "README.pt-BR.md": "aviso de copyright original",
  "README.es.md": "aviso de copyright original",
};

function check(root: string): string[] {
  const violations: string[] = [];
  const need = (file: string, text: string): void => {
    if (!exists(root, file)) violations.push(`${file}: file is missing`);
    else if (!read(root, file).includes(text)) violations.push(`${file}: missing ${JSON.stringify(text)}`);
  };
  
  if (exists(root, "LICENSE") && sha256(read(root, "LICENSE")) !== EXPECTED_LICENSE_SHA256) {
    violations.push("LICENSE: must preserve the inherited and current copyright notices");
  }
  need("LICENSE", "Copyright (c) 2026 Gonçalo Ferro");
  need("LICENSE", "Permission is hereby granted, free of charge");
  need("LICENSE", "The above copyright notice and this permission notice");
  need("CREDITS.md", "Copyright (c) 2026 Gonçalo Ferro");
  need("CREDITS.md", "DeskVoice v0.59.0");
  need("CREDITS.md", "70f42276f4836307f91e0795d8bbb8e71cec0a62");
  need("CREDITS.md", "3442dc9");
  need("CREDITS.md", "THIRD_PARTY_NOTICES.md");
  for (const readme of READMES) {
    need(readme, "(THIRD_PARTY_NOTICES.md)");
    need(readme, ORIGINAL_NOTICE_PHRASE[readme] ?? "original copyright notice");
  }

  need("THIRD_PARTY_NOTICES.md", "DeskVoice");
  need("THIRD_PARTY_NOTICES.md", "DeskcommCRM");
  need("THIRD_PARTY_NOTICES.md", "WaCalls");
  need("THIRD_PARTY_NOTICES.md", "whatsmeow");
  need("THIRD_PARTY_NOTICES.md", "MPL-2.0");
  need("THIRD_PARTY_NOTICES.md", "Laya");
  need("THIRD_PARTY_NOTICES.md", "Apache 2.0");
  need("THIRD_PARTY_NOTICES.md", "SIL Open Font License 1.1");
  need("THIRD_PARTY_NOTICES.md", "THIRD_PARTY_LICENSES.txt");
  need("THIRD_PARTY_NOTICES.md", "sbom-node-source-");
  need("THIRD_PARTY_NOTICES.md", "docs/sbom.md");
  need("THIRD_PARTY_NOTICES.md", "https://github.com/tulir/whatsmeow/tree/19d61352436f");
  for (const [file, header] of [
    ["licenses/MPL-2.0.txt", "Mozilla Public License Version 2.0"],
    ["licenses/LGPL-3.0-or-later.txt", "GNU LESSER GENERAL PUBLIC LICENSE"],
  ] as const) {
    if (!exists(root, file)) violations.push(`${file}: file is missing`);
    else if (!read(root, file).includes(header)) violations.push(`${file}: missing licence header ${JSON.stringify(header)}`);
  }

  need(".dockerignore", "!CREDITS.md");
  need(".dockerignore", "!THIRD_PARTY_NOTICES.md");
  need("Dockerfile", "THIRD_PARTY_NOTICES.md");
  need("Dockerfile", "CREDITS.md");
  need("Dockerfile", "scripts/licenses/inventory.mjs");
  need("Dockerfile", "THIRD_PARTY_LICENSES.txt");
  need("Dockerfile", "OFL-atkinson-hyperlegible.txt");
  need("Dockerfile", "OFL-ibm-plex-mono.txt");
  need("deploy/wacalls/Dockerfile", "collect-go-licenses.sh");
  need("deploy/wacalls/Dockerfile", "THIRD_PARTY_NOTICES.md");
  need("deploy/wacalls/Dockerfile", "MPL-2.0.txt");
  need("deploy/wacalls/Dockerfile", "/usr/share/licenses/wacalls/go");
  need("deploy/wacalls/.dockerignore", "!THIRD_PARTY_NOTICES.md");
  need("deploy/wacalls/.dockerignore", "!collect-go-licenses.sh");
  need("deploy/wacalls/THIRD_PARTY_NOTICES.md", "whatsmeow");
  need("deploy/wacalls/THIRD_PARTY_NOTICES.md", "https://github.com/tulir/whatsmeow/tree/19d61352436f");
  const rootLicense = exists(root, "LICENSE") ? read(root, "LICENSE") : "";
  if (!exists(root, "deploy/laya/LICENSE-ARCANEX")) {
    violations.push("deploy/laya/LICENSE-ARCANEX: file is missing");
  } else if (read(root, "deploy/laya/LICENSE-ARCANEX") !== rootLicense) {
    violations.push("deploy/laya/LICENSE-ARCANEX: must be an exact copy of LICENSE");
  }
  need("deploy/laya/THIRD_PARTY_NOTICES.md", "Apache 2.0");
  need("deploy/laya/THIRD_PARTY_NOTICES.md", "importlib.metadata");
  need("deploy/laya/THIRD_PARTY_NOTICES.md", "inventory.json");
  need("deploy/laya/THIRD_PARTY_NOTICES.md", "THIRD_PARTY_LICENSES.txt");
  need("deploy/laya/THIRD_PARTY_NOTICES.md", "DeskVoice");
  need("deploy/laya/Dockerfile", "collect-python-licenses.py");
  need("deploy/laya/Dockerfile", "/usr/share/licenses/arcanex-voice/python");
  need("deploy/laya/Dockerfile", "LICENSE-ARCANEX");
  need("deploy/laya/Dockerfile", "THIRD_PARTY_NOTICES.md");
  need("deploy/laya/Dockerfile", "/usr/share/licenses/laya/LICENSE");
  need("deploy/laya/.dockerignore", "!collect-python-licenses.py");
  need("deploy/laya/.dockerignore", "!LICENSE-ARCANEX");
  need("deploy/laya/.dockerignore", "!THIRD_PARTY_NOTICES.md");
  need("THIRD_PARTY_NOTICES.md", "collect-python-licenses.py");
  need("THIRD_PARTY_NOTICES.md", "/usr/share/licenses/arcanex-voice/python/inventory.json");
  need("CREDITS.md", "/usr/share/licenses/arcanex-voice/python/");
  need("scripts/licenses/check-image-notices.sh", EXPECTED_LICENSE_SHA256);
  need("scripts/licenses/check-image-notices.sh", "wacalls");
  need("scripts/licenses/check-image-notices.sh", "laya");
  need(".github/workflows/publish-image.yml", "scripts/licenses/check-image-notices.sh");
  need(".github/workflows/publish-image.yml", "panel voice routines laya");
  need(".github/workflows/publish-image.yml", "laya:${LAYA_DIGEST}");
  need(".github/workflows/publish-image.yml", "scripts/licenses/inventory.mjs");
  need(".github/workflows/publish-image.yml", "sbom-node-source-${VERSION}.cdx.json");
  need(".github/workflows/publish-image.yml", "THIRD_PARTY_LICENSES.txt");
  need(".github/workflows/publish-image.yml", "scripts/licenses/validate-sbom.mjs");
  if (!exists(root, "scripts/licenses/check-image-notices.sh")) violations.push("scripts/licenses/check-image-notices.sh: file is missing");
  if (!exists(root, "scripts/licenses/inventory.mjs")) violations.push("scripts/licenses/inventory.mjs: file is missing");
  if (!exists(root, "deploy/laya/collect-python-licenses.py")) violations.push("deploy/laya/collect-python-licenses.py: file is missing");
  if (!exists(root, "deploy/laya/test_collect_python_licenses.py")) violations.push("deploy/laya/test_collect_python_licenses.py: file is missing");

  return violations;
}

describe("licenses-and-notices", () => {
  it("preserves the inherited notice and ships the notices with the images", () => {
    const violations = check(REPO_ROOT);
    expect(violations, `Fix the legal attribution surface:\n${violations.map((v) => `  - ${v}`).join("\n")}`).toEqual([]);
  });
});
