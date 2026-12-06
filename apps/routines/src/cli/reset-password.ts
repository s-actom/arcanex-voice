import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { accountExists, createDb, hashPassword, loadConfig, resetAccountPassword, type Db } from "@deskvoice/core";
import { z } from "zod";
import { cliArgs } from "./args";
import { MIN_PASSWORD_LENGTH } from "./create-owner";

const inputSchema = z.object({
  email: z.email("Invalid email address"),
  password: z.string().min(MIN_PASSWORD_LENGTH, `The password must be at least ${MIN_PASSWORD_LENGTH} characters long`),
});

export type ResetPasswordInput = z.input<typeof inputSchema>;
export type ResetPasswordResult = { changed: true; sessionsClosed: number } | { changed: false; reason: "email_not_found" };

/**
 * Troca a senha da conta pelo e-mail e encerra as sessões abertas dela.
 *
 * Só roda por linha de comando, na própria VPS: quem tem acesso ao servidor já é dono da
 * instalação. Não existe rota de painel para isto de propósito (seria um caminho de tomada de
 * conta sem e-mail de confirmação, que a fundação ainda não envia).
 */
export async function resetPassword(db: Db, input: ResetPasswordInput): Promise<ResetPasswordResult> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join("; "));
  const { email, password } = parsed.data;

  // Antes do hash, que é caro de propósito.
  if (!(await accountExists(db, email))) return { changed: false, reason: "email_not_found" };

  // A senha é da conta. Sessão aberta com a senha antiga não pode sobreviver à troca: quem perdeu a
  // senha pode tê-la perdido para alguém. Caem as sessões de todos os vínculos da conta.
  const sessionsClosed = await resetAccountPassword(db, email, await hashPassword(password));
  if (sessionsClosed === null) return { changed: false, reason: "email_not_found" };
  return { changed: true, sessionsClosed };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ args: cliArgs(), options: { email: { type: "string" }, "password-stdin": { type: "boolean" } } });
  if (!values.email || !values["password-stdin"]) {
    throw new Error("Usage: reset-password --email <email> --password-stdin (the password is read from standard input)");
  }
  const password = (await text(process.stdin)).replace(/\r?\n$/, "");

  const config = loadConfig(process.env);
  const db = createDb(config.databaseUrl, config.systemDatabaseUrl);
  try {
    const result = await resetPassword(db, { email: values.email, password });
    if (!result.changed) {
      process.stderr.write(`reset-password: No user has the email address ${values.email}. No changes were made.\n`);
      process.exitCode = 2;
      return;
    }
    process.stdout.write(`Reset the password for ${values.email} and closed ${result.sessionsClosed} sessions.\n`);
  } finally {
    await db.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`reset-password: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
