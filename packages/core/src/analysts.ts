import { z } from "zod";

/**
 * Live analyst configuration (design `docs/specs/2026-11-17-analistas-ao-vivo.md`, section 3.1):
 * the operator's decision model, temperature, and objections with guidance for the agent. One rule
 * validates when the route saves and again when the call reads (`analystObjectionsOf`). The panel
 * can import this file directly because it has no database dependency.
 */

export const ANALYST_NAME_MAX = 40;
export const ANALYST_OBJECTIONS_MAX = 8;
export const ANALYST_OBJECTION_KEY = /^[a-z0-9_]{1,30}$/;
export const ANALYST_LABEL_MAX = 60;
export const ANALYST_GUIDANCE_MAX = 280;
/** The model's "no objection" option. Operators cannot use this key for an objection. */
export const ANALYST_NO_OBJECTION = "none";

export const analystObjectionSchema = z.object({
  key: z
    .string()
    .regex(ANALYST_OBJECTION_KEY, "must be 1 to 30 lowercase letters, digits or '_'")
    .refine((key) => key !== ANALYST_NO_OBJECTION, `'${ANALYST_NO_OBJECTION}' is reserved`),
  label: z.string().trim().min(1).max(ANALYST_LABEL_MAX),
  guidance: z.string().trim().min(1).max(ANALYST_GUIDANCE_MAX),
});
export type AnalystObjection = z.output<typeof analystObjectionSchema>;

export const analystObjectionsSchema = z
  .array(analystObjectionSchema)
  .max(ANALYST_OBJECTIONS_MAX)
  .refine((items) => new Set(items.map((item) => item.key)).size === items.length, "objection keys must be unique");

export const analystNameSchema = z.string().trim().min(1).max(ANALYST_NAME_MAX);

/**
 * Fields the operator writes. `decisionModel` checks the format only. The route checks which models
 * are installed.
 */
export const analystFieldsSchema = z.object({
  name: analystNameSchema,
  decisionModel: z.string().trim().min(1).max(80),
  temperature: z.boolean(),
  objections: analystObjectionsSchema,
});
export type AnalystFields = z.output<typeof analystFieldsSchema>;

/**
 * Revalidates stored objections on read. Treat an invalid row, such as a write outside the API or
 * data from an older rule, as having no objections. The call proceeds without guidance.
 */
export function analystObjectionsOf(stored: unknown): AnalystObjection[] {
  const parsed = analystObjectionsSchema.safeParse(stored);
  return parsed.success ? parsed.data : [];
}
