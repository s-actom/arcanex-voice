// The output directory holds participants’ audio and video. Create it from scratch with mode 0700,
// then create each file with mode 0600. Recheck and set the modes after creation so the process
// umask cannot relax them. An existing directory could have been prepared by another account.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Create the run directory. Without a path, create a randomly named directory under TMPDIR. */
export function createOutDir(requested?: string): string {
  let dir: string;
  if (requested) {
    dir = path.resolve(requested);
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`--saida ${dir} already exists. Choose a new directory for the probe to create.`);
      throw error;
    }
  } else {
    dir = mkdtempSync(path.join(tmpdir(), "sonda-reuniao-"));
  }
  chmodSync(dir, 0o700);
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0) {
    throw new Error(`The output directory ${dir} is not private to the current user.`);
  }
  return dir;
}

/** Create a file readable only by the current user. Fail if it already exists. */
export function writePrivate(file: string, data: string | Uint8Array): void {
  writeFileSync(file, data, { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
}
