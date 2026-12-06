/**
 * Environment variables the product may read. `env-vars-have-defaults` rejects variables absent
 * from this list. Each variable needs one of these labels:
 *
 * - `generated`: the installer (`install/install.sh`) supplies the value automatically.
 * - `default`: `loadConfig` or the read site provides a default so installation can start without it.
 *
 * Store operator settings in `settings` and expose them in the panel.
 */
export const ENV_ALLOWLIST: Record<string, "generated" | "default"> = {
  DATABASE_URL: "generated",
  DESKVOICE_SECRET_KEY: "generated",
  PUBLIC_URL: "generated",
  ARI_PASSWORD: "generated",
  POSTGRES_PASSWORD: "generated",
  // `install/_common.sh` generates the system-role database connection for sign-in, queuing, and
  // routing, and the token that connects the panel to the voice worker.
  SYSTEM_DATABASE_URL: "generated",
  INTERNAL_TOKEN: "generated",
  // The installer discovers the VPS public IP and writes it to `from_domain` for generated trunks.
  PUBLIC_IP: "generated",
  // The update agent (`install/agent.sh`) uses its secret to authenticate to the agent route.
  // The secret lives in `deploy/.env`. Compose passes it only to the panel.
  UPDATE_AGENT_TOKEN: "generated",
  // The panel, voice, and routines use this key to talk to WAHA for WhatsApp QR code pairing.
  // Compose passes it from `deploy/.env` to those three services. WAHA receives only its hash.
  WAHA_API_KEY: "generated",
  // The voice process uses this token to talk to WaCalls for WhatsApp calling. Compose passes it
  // from `deploy/.env` to voice and `wacalls` only.
  WACALLS_API_TOKEN: "generated",
  // Only the migration command receives the passwords for `deskvoice_app` and `deskvoice_system`.
  APP_DB_PASSWORD: "generated",
  SYSTEM_DB_PASSWORD: "generated",

  ARI_URL: "default",
  ARI_APP: "default",
  ARI_USERNAME: "default",
  AUDIOSOCKET_PORT: "default",
  RTP_START: "default",
  RTP_END: "default",
  PANEL_PORT: "default",
  // Trusted proxy count for reading the client IP. The default is 0. The installer writes 1 when
  // Arcanex Voice Caddy is the entry point, or 2 behind an operator proxy.
  TRUSTED_PROXY_HOPS: "default",
  VOICE_INTERNAL_URL: "default",
  // The voice process’s internal API port (8090) and the Asterisk trunks file it writes.
  VOICE_INTERNAL_PORT: "default",
  // The internal WebSocket port for browser calls (8091). Arcanex Voice Caddy proxies `/voice-ws` here.
  VOICE_WEB_PORT: "default",
  ASTERISK_TRUNKS_FILE: "default",
  // The voice process writes call recordings under `/recordings`. The panel reads them and routines
  // delete them after their retention period.
  RECORDINGS_DIR: "default",
  // The Asterisk container’s user and group IDs (1000), which own the trunks file.
  ASTERISK_UID: "default",
  ASTERISK_GID: "default",
  // Only the migration command receives the optional schema owner connection.
  MIGRATION_DATABASE_URL: "default",
  // The Dockerfile and Node set these values. Outside the container, defaults apply.
  APP_VERSION: "default",
  NODE_ENV: "default",
};
