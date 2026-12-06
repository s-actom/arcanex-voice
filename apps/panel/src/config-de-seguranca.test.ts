import { modifyRouteRegex } from "next/dist/lib/redirect-status";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import { describe, expect, it } from "vitest";
import config from "../next.config";

/**
 * Next evaluates headers when a real server starts. Component tests and type checking would miss a mistake
 * that let the panel be embedded in production. Read the same function Next calls at startup.
 */
describe("Panel security headers", () => {
  it("protege toda resposta contra iframe, MIME adivinhado e formulário forjado", async () => {
    const grupos = (await config.headers?.()) ?? [];
    // A narrower `source` would silently leave routes without headers.
    const todas = grupos.find((grupo) => grupo.source === "/:path*");
    const porNome = new Map((todas?.headers ?? []).map((h) => [h.key.toLowerCase(), h.value]));

    expect(porNome.get("x-frame-options")).toBe("DENY");
    const csp = porNome.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    // Keep CSP short. Adding script-src restrictions without a nonce would break Next startup.
    expect(csp).not.toContain("script-src");

    expect(porNome.get("x-content-type-options")).toBe("nosniff");
    // Omit includeSubDomains because the panel cannot choose the operator's policy for other subdomains.
    expect(porNome.get("strict-transport-security")).toMatch(/^max-age=\d{8,}$/);

    // "Falar com o agente" pede o microfone na própria origem: `microphone=()` desligaria a tela.
    const permissoes = (porNome.get("permissions-policy") ?? "").split(",").map((item) => item.trim());
    expect(permissoes).toContain("microphone=(self)");
    expect(permissoes).toContain("camera=()");
    expect(permissoes).toContain("geolocation=()");
  });

  it("Sends the referrer policy on every page except the public link, which sets no-referrer", async () => {
    const grupos = (await config.headers?.()) ?? [];
    const comReferencia = grupos.filter((grupo) => grupo.headers.some((h) => h.key.toLowerCase() === "referrer-policy"));
    expect(comReferencia.flatMap((grupo) => grupo.headers.map((h) => [h.key, h.value]))).toEqual([["Referrer-Policy", "strict-origin-when-cross-origin"]]);

    // Match URLs as Next does for a header rule's `source` (server/lib/router-utils/filesystem.js).
    const casa = getPathMatch(comReferencia[0]?.source ?? "", { strict: true, removeUnnamedParams: true, regexModifier: (regex) => modifyRouteRegex(regex) });
    for (const caminho of ["/", "/calls", "/calls/talk", "/settings", "/sobre", "/api/v1/calls"]) expect(casa(caminho), caminho).not.toBe(false);
    for (const caminho of ["/s/abc", "/s/abc/audio"]) expect(casa(caminho), caminho).toBe(false);
  });
});
