import path from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  output: "standalone",
  devIndicators: false,
  transpilePackages: ["@deskvoice/core", "@deskvoice/tools", "@deskvoice/voice-engine"],
  // A raiz é o monorepo: os pacotes `@deskvoice/*` e as pastas de motores e ferramentas ficam fora de apps/panel.
  turbopack: { root: path.resolve(import.meta.dirname, "../..") },
  outputFileTracingRoot: path.resolve(import.meta.dirname, "../.."),
  // The build type-checks only code that ships in the image. `pnpm typecheck` reads the full tsconfig.json.
  // Some panel tests start the internal voice API, so they depend on apps/voice, which is outside the panel
  // image.
  typescript: { tsconfigPath: "tsconfig.build.json" },
  // Next sets origin security headers. Installations can run without a proxy or a domain, using HTTP at
  // 127.0.0.1:3080, so Next handles framing and MIME headers directly.
  // The CSP is deliberately focused. `frame-ancestors` prevents clickjacking, `base-uri` protects the base
  // of relative links, and `form-action` prevents forms from posting login data elsewhere. Next injects
  // inline bootstrap scripts and the panel uses WebSocket, so stricter `script-src` and `style-src` rules
  // would need nonce support. `nosniff` and the referrer policy cover MIME sniffing and referrer leakage.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          // The panel cannot be embedded. Transfer, deletion, and update controls are one click away.
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'" },
          // The panel serves only the types it generates. A file upload cannot make a browser render HTML by
          // guessing its type.
          { key: "X-Content-Type-Options", value: "nosniff" },
          // Omit `includeSubDomains` because the panel can share a company's primary domain with unrelated
          // subdomains. Browsers ignore this header over HTTP or for IP addresses (RFC 6797, section 8.1),
          // so a domainless installation accessed through a tunnel keeps working.
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
          // Only the panel itself can request microphone access. “Falar com o agente” (audio/call.ts) needs
          // it. The panel does not use the camera or location, and embedded pages cannot request them.
          { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=()" },
        ],
      },
      {
        // The page path can contain a call ID. Keep the full path on the same origin. Public links (/s/...)
        // set `no-referrer` themselves, so this rule excludes them to preserve the route's policy.
        source: "/:path((?!s/).*)",
        headers: [{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" }],
      },
    ];
  },
};

export default config;
