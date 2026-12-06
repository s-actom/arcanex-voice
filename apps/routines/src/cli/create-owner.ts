import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_SPOKEN_LANGUAGE, accountExists, createDb, createMember, hashPassword, insertNewOrganization, loadConfig, recordFoundingOrganization, withSystem, type Db } from "@deskvoice/core";
import { loadTools } from "@deskvoice/tools";
import { z } from "zod";
import { cliArgs } from "./args";

export const MIN_PASSWORD_LENGTH = 10;

const inputSchema = z.object({
  email: z.email("Invalid email address"),
  name: z.string().trim().min(1, "Enter a name"),
  organization: z.string().trim().min(1, "Enter the organization name"),
  password: z.string().min(MIN_PASSWORD_LENGTH, `The password must be at least ${MIN_PASSWORD_LENGTH} characters long`),
});

export type OwnerInput = z.input<typeof inputSchema>;
export type CreateOwnerResult = { created: true; organizationId: string; userId: string; agentId: string } | { created: false; reason: "email_exists" };

const EXAMPLE_AGENT = {
  name: "Reception",
  roleLabel: "Receptionist",
  greeting: "Hello, this is reception. How can I help you today?",
  instructions: [
    "You are this company’s virtual receptionist. Answer calls in English.",
    "Use short sentences and speak in a calm, friendly, direct tone.",
    "Find out what the caller needs. Answer if you know. If you are unsure, take a message and notify the team.",
    "If the caller asks to speak to someone, transfer the call. Before ending the call, ask if they need anything else.",
  ].join("\n"),
};

/**
 * Creates the organization, owner, and example agent. As in the dashboard, `insertNewOrganization`
 * disables outbound calling and copies the installation defaults. If no default is saved, outbound
 * calling remains blocked by the installation administrator (convention 14). Records the first
 * organization as the founding organization. An existing email creates nothing. Invalid input
 * such as a short password or invalid email raises an error.
 */
export async function createOwner(db: Db, input: OwnerInput, now: Date = new Date()): Promise<CreateOwnerResult> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join("; "));
  const { email, name, organization, password } = parsed.data;

  // Check for duplicates before the deliberately expensive password hash.
  if (await accountExists(db, email)) return { created: false, reason: "email_exists" };

  const passwordHash = await hashPassword(password);
  // Discover usable tools from the folder. Exclude tools that require opt-in (`offByDefault`),
  // such as caller notes, and those the session supplies automatically (`offeredBySession`),
  // such as agent handoff.
  const tools = [...(await loadTools()).values()].filter((tool) => tool.available !== false && tool.offByDefault !== true && tool.offeredBySession !== true).map((tool) => tool.name);

  return withSystem(db, async (q) => {
    const insert = async (sql: string, params: unknown[]): Promise<string> => {
      const row = await q.one<{ id: string }>(sql, params);
      if (!row) throw new Error("Insert returned no row");
      return row.id;
    };
    const organizationId = await insertNewOrganization(q, organization, now);
    // Create the account and its owner membership together.
    const member = await createMember(q, { organizationId, email, name, passwordHash, role: "owner" });
    // Another invocation may have created this account after our check. Throw to roll back the organization.
    if (!member) throw new Error(`An account already uses the email address ${email}`);
    const userId = member.userId;
    // The first organization in a new installation is the founding organization. Its owner
    // administers the installation (R8 design, section 3.2). Later organizations confer no
    // installation-level role.
    await recordFoundingOrganization(q, organizationId);
    const agentId = await insert(
      "insert into agents (organization_id, name, role_label, instructions, greeting, engine, language, tools) values ($1, $2, $3, $4, $5, 'simulated', $6, $7) returning id",
      [organizationId, EXAMPLE_AGENT.name, EXAMPLE_AGENT.roleLabel, EXAMPLE_AGENT.instructions, EXAMPLE_AGENT.greeting, DEFAULT_SPOKEN_LANGUAGE, tools],
    );
    return { created: true as const, organizationId, userId, agentId };
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: cliArgs(),
    options: { email: { type: "string" }, name: { type: "string" }, organization: { type: "string" }, "password-stdin": { type: "boolean" } },
  });
  if (!values.email || !values.name || !values.organization || !values["password-stdin"]) {
    throw new Error('Usage: create-owner --email <email> --name "<name>" --organization "<organization>" --password-stdin (the password is read from standard input)');
  }
  const password = (await text(process.stdin)).replace(/\r?\n$/, "");

  const config = loadConfig(process.env);
  const db = createDb(config.databaseUrl, config.systemDatabaseUrl);
  try {
    const result = await createOwner(db, { email: values.email, name: values.name, organization: values.organization, password });
    process.stdout.write(
      result.created
        ? `Created organization "${values.organization}" with ${values.email} as its owner and "${EXAMPLE_AGENT.name}" as its example agent.\n`
        : `An account already uses the email address ${values.email}. No changes were made.\n`,
    );
  } finally {
    await db.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`create-owner: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
