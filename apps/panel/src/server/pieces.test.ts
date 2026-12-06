import { describe, expect, it } from "vitest";
import { listTools } from "./pieces";

// The panel imports the tools tree cold, which can exceed the default 5 seconds on a busy machine.
describe("listTools", { timeout: 30_000 }, () => {
  it("Offers only tools that work and hides the calendar when it has no client", async () => {
    const names = (await listTools()).map((tool) => tool.name).sort();
    expect(names).toEqual(["call_webhook", "create_task", "end_call", "notify_human", "remember_caller_note", "request_approval", "send_dtmf", "send_whatsapp", "stop_recording", "transfer_to_human"]);
  });
});
