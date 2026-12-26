// One program at a time for a file, because the command line, an AI app and Guard can all run at once on the same computer.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";

export class Busy extends Error {}
export async function withLock<T>(file: string, work: () => T | Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let i = 0; ; i++) {
    try { closeSync(openSync(lock, "wx")); break; } catch (e) {
      if (!["EEXIST", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e; // Windows says EPERM while a deleted lock is still going away
      try { if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { force: true }); } catch { /* gone already */ }
      if (i > 100) throw new Busy(`${path.basename(file)} is in use by another program. Try again`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try { return await work(); } finally { rmSync(lock, { force: true }); }
}
export const readIf = (file: string) => { try { return readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } };
/** Written beside the old file and then put in its place, so a crash leaves one or the other. */
export function replace(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(`${file}.new`, "w", 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(`${file}.new`, file);
}
