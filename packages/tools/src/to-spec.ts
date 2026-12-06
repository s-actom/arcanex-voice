import type { ToolSpec } from "@deskvoice/voice-engine";
import type { Tool } from "./types";

/** Tool fields the voice engine receives: name, description, and argument JSON Schema. */
export function toSpec(tool: Tool): ToolSpec {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}
