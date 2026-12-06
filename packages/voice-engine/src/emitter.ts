import type { VoiceSessionEvents } from "./types";

type AnyHandler = (...args: unknown[]) => void;

export class SessionEmitter {
  private readonly handlers = new Map<keyof VoiceSessionEvents, AnyHandler[]>();

  on<K extends keyof VoiceSessionEvents>(event: K, handler: VoiceSessionEvents[K]): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler as AnyHandler);
    this.handlers.set(event, list);
  }

  emit<K extends keyof VoiceSessionEvents>(event: K, ...args: Parameters<VoiceSessionEvents[K]>): void {
    for (const handler of this.handlers.get(event) ?? []) {
      try {
        handler(...args);
      } catch (cause) {
        // Runs inside the socket callback so a listener exception must not take down the process.
        // An error in the error handler has no further handler without causing a loop.
        if (event === "error") continue;
        this.emit("error", cause instanceof Error ? cause : new Error(String(cause)));
      }
    }
  }
}
