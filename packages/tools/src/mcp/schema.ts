import { z, type ZodType } from "zod";

/**
 * An MCP server provides third-party data. Validate the server's JSON-RPC envelope and each request
 * result, then validate each tool's `inputSchema` against a closed subset before converting it to
 * zod. The engine receives only data that passes these checks.
 */

/** Protocol versions the client supports, with the requested version first. */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-11-25", "2025-03-26", "2024-11-05"] as const;

const requestId = z.union([z.string(), z.number()]);

/**
 * JSON-RPC reply to a request. JSON-RPC 2.0 defines a closed set of envelope fields, so use
 * `strict`. Validate the `result` by request below.
 */
export const rpcResponseSchema = z.union([
  z.strictObject({ jsonrpc: z.literal("2.0"), id: requestId, result: z.record(z.string(), z.unknown()) }),
  z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: requestId.nullable(),
    error: z.object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() }),
  }),
]);

// The protocol allows extra fields inside `result`, including `_meta` and extension fields. zod
// strips them and keeps only the declared fields.
export const initializeResultSchema = z.object({
  protocolVersion: z.enum(MCP_PROTOCOL_VERSIONS),
  capabilities: z.record(z.string(), z.unknown()),
  serverInfo: z.object({ name: z.string(), version: z.string() }).optional(),
});

export const listedToolSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
});

export const toolsListResultSchema = z.object({
  tools: z.array(z.unknown()),
  nextCursor: z.string().optional(),
});

export const toolsCallResultSchema = z.object({
  content: z.array(z.looseObject({ type: z.string() })),
  isError: z.boolean().optional(),
});

/** Maximum field description length sent to the engine. */
export const MCP_FIELD_DESCRIPTION_MAX = 200;

/** Engine-facing name: `<slug>__<name>`, limited to these characters and at most 64 of them. */
export const ENGINE_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const PROPERTY_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** MCP tool name as seen by the engine. */
export const mcpToolName = (slug: string, name: string): string => `${slug}__${name}`;

/** A server tool name can go to the engine with the `slug` prefix. */
export function isSupportedToolName(slug: string, name: string): boolean {
  return ENGINE_TOOL_NAME.test(name) && ENGINE_TOOL_NAME.test(mcpToolName(slug, name));
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

// Ignore schema generator annotations that do not affect what validation accepts.
const ANNOTATIONS = new Set(["description", "title", "default", "examples"]);

/**
 * Accept only the keywords in `allowed` and the annotations, each of the right type. Reject other
 * keywords.
 */
function onlyKeys(schema: Json, allowed: readonly string[]): boolean {
  return Object.keys(schema).every((key) => allowed.includes(key) || ANNOTATIONS.has(key));
}

function describe<T extends ZodType>(type: T, schema: Json): T {
  return typeof schema.description === "string" && schema.description !== "" ? type.describe(schema.description.slice(0, MCP_FIELD_DESCRIPTION_MAX)) : type;
}

const nonNegativeInt = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

/** Non-array field: `string`, `number`, `integer`, or `boolean`. */
function scalar(schema: unknown): ZodType | null {
  if (!isObject(schema)) return null;
  if (schema.description !== undefined && typeof schema.description !== "string") return null;
  switch (schema.type) {
    case "string": {
      if (!onlyKeys(schema, ["type", "enum", "minLength", "maxLength", "format"])) return null;
      if (schema.format !== undefined && typeof schema.format !== "string") return null;
      if (schema.enum !== undefined) {
        // `enum` with length limits is redundant. Reject the combination to avoid choosing which
        // constraint takes precedence.
        if (!Array.isArray(schema.enum) || schema.enum.length === 0 || !schema.enum.every((item) => typeof item === "string")) return null;
        if (schema.minLength !== undefined || schema.maxLength !== undefined) return null;
        return describe(z.enum(schema.enum as [string, ...string[]]), schema);
      }
      let type = z.string();
      if (schema.minLength !== undefined) {
        if (!nonNegativeInt(schema.minLength)) return null;
        type = type.min(schema.minLength);
      }
      if (schema.maxLength !== undefined) {
        if (!nonNegativeInt(schema.maxLength)) return null;
        type = type.max(schema.maxLength);
      }
      // Ignore `format`. The receiver validates it.
      return describe(type, schema);
    }
    case "number":
      return onlyKeys(schema, ["type"]) ? describe(z.number(), schema) : null;
    case "integer":
      return onlyKeys(schema, ["type"]) ? describe(z.number().int(), schema) : null;
    case "boolean":
      return onlyKeys(schema, ["type"]) ? describe(z.boolean(), schema) : null;
    default:
      return null;
  }
}

function field(schema: unknown): ZodType | null {
  if (isObject(schema) && schema.type === "array") {
    if (!onlyKeys(schema, ["type", "items"])) return null;
    if (schema.description !== undefined && typeof schema.description !== "string") return null;
    const items = scalar(schema.items);
    return items === null ? null : describe(z.array(items), schema);
  }
  return scalar(schema);
}

/**
 * Converts an MCP tool's `inputSchema` to zod or returns `null` if it falls outside the supported
 * subset. Accept a top-level object with `properties` of type `string` (`enum`, `minLength`,
 * `maxLength`, with `format` ignored), `number`, `integer`, `boolean`, or an `array` of any of
 * these. Accept `required` and a field `description` truncated to 200 characters. Reject the entire
 * tool for any other keyword or unsupported shape, such as `$ref`, `oneOf`, nested objects,
 * `additionalProperties` with a schema, or `minimum`. OpenAI and Gemini support different JSON
 * Schema subsets. Both engines get schemas derived from zod by `defineTool`, with no raw schema
 * from the server.
 */
export function inputSchemaToZod(schema: unknown): ZodType<Record<string, unknown>> | null {
  if (!isObject(schema) || schema.type !== "object") return null;
  if (!onlyKeys(schema, ["type", "properties", "required", "additionalProperties", "$schema"])) return null;
  if (schema.$schema !== undefined && typeof schema.$schema !== "string") return null;
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") return null;
  const properties = schema.properties ?? {};
  if (!isObject(properties)) return null;
  const required = schema.required ?? [];
  if (!Array.isArray(required) || !required.every((name) => typeof name === "string" && Object.hasOwn(properties, name))) return null;

  const shape: Record<string, ZodType> = Object.create(null) as Record<string, ZodType>;
  for (const [name, property] of Object.entries(properties)) {
    if (!PROPERTY_NAME.test(name) || name === "__proto__") return null;
    const type = field(property);
    if (type === null) return null;
    shape[name] = required.includes(name) ? type : type.optional();
  }
  const object = schema.additionalProperties === false ? z.strictObject({ ...shape }) : z.object({ ...shape });
  return object as unknown as ZodType<Record<string, unknown>>;
}
