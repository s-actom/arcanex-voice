/**
 * Reuse `zod` and `ws` from `packages/voice-engine` to match the engines’ versions without changing
 * the root `package.json` or lockfile. Resolve `ws` types from the root’s existing `@types/ws`
 * dependency.
 */
import { createRequire } from "node:module";
import type * as Ws from "ws";

export { z } from "../../packages/voice-engine/node_modules/zod";

const doMotor = createRequire(new URL("../../packages/voice-engine/package.json", import.meta.url));

/**
 * The `ws` module from `voice-engine` provides `ws.WebSocket` for the client and
 * `ws.WebSocketServer` for tests.
 */
export const ws = doMotor("ws") as typeof Ws;
export type WebSocket = Ws.WebSocket;
export type RawData = Ws.RawData;
