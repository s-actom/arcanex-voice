import { z, type ZodType } from "zod";
import type { Tool } from "./types";

/** Builds the tool's JSON Schema from zod itself so the model's schema and runtime validation agree. */
export function defineTool<Input>(tool: Omit<Tool<Input>, "parameters">): Tool<Input> {
  // With `io: "input"`, a field with a default is optional for the model.
  const { $schema: _dialect, ...parameters } = z.toJSONSchema(tool.inputSchema as ZodType, { io: "input" });
  return { ...tool, parameters };
}
