import { loadConfig } from "@deskvoice/core";
import type { AgendaClient } from "./connectors/agenda";
import type { WhatsAppDeps } from "./connectors/whatsapp";

/** Injected dependencies for tools that use the network. Tests use fakes for all of them. */
export interface ToolDeps extends WhatsAppDeps {
  /** Key for decrypting secrets in `settings`. Defaults to the process configuration. */
  secretKey?: () => Buffer;
  /**
   * Calendar client. Without it, calendar tools refuse aloud and write nothing. DeskcommCRM uses
   * `createDeskcommAgendaClient`. The panel and session wiring are in slice 1b of #330.
   */
  agenda?: AgendaClient;
}

export const configSecretKey = (): Buffer => loadConfig(process.env).secretKey;
