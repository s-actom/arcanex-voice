/**
 * Parses arguments for commands invoked as `pnpm run <script> -- --option value` . pnpm passes the
 * literal `--` to the script. In `parseArgs` , a `--` ends option parsing and makes the rest
 * positional. The command used to reject `--email` as an unexpected argument. The installer uses
 * this invocation to create the first user.
 */
export function cliArgs(argv: readonly string[] = process.argv.slice(2)): string[] {
  return argv[0] === "--" ? argv.slice(1) : [...argv];
}
