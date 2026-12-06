import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createDb, grantInstallationAdmin, loadConfig, systemClock, type Clock, type Db, type GrantInstallationAdminResult } from "@deskvoice/core";
import { z } from "zod";
import { cliArgs } from "./args";

const inputSchema = z.object({ email: z.email("Invalid email address") });

/**
 * Grants installation admin access to an account (section 3.2 of the R8 design). Use it to recover
 * access when no active admin remains. Like `reset-password` , this command runs on the VPS, where
 * shell access already gives control of the installation. There is no dashboard route for it.
 */
export async function grantAdmin(db: Db, input: { email: string }, clock: Clock = systemClock): Promise<GrantInstallationAdminResult> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join("; "));
  return grantInstallationAdmin(db, parsed.data.email, clock.now());
}

async function main(): Promise<void> {
  const { values } = parseArgs({ args: cliArgs(), options: { email: { type: "string" } } });
  if (!values.email) throw new Error("Usage: grant-installation-admin --email <email>");

  const config = loadConfig(process.env);
  const db = createDb(config.databaseUrl, config.systemDatabaseUrl);
  try {
    const result = await grantAdmin(db, { email: values.email });
    if (result.granted) {
      process.stdout.write(`Granted installation administrator access to ${values.email}.\n`);
    } else if (result.reason === "already_granted") {
      process.stdout.write(`${values.email} already has installation administrator access. No changes were made.\n`);
      process.exitCode = 3;
    } else {
      process.stderr.write(`grant-installation-admin: No account has the email address ${values.email}. No changes were made.\n`);
      process.exitCode = 2;
    }
  } finally {
    await db.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`grant-installation-admin: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
