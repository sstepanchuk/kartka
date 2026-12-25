// Files as the scripts write and read them: whole or not at all, and JSON with a message that names the file.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { UserError } from "./cli.ts";

/**
 * Writes `path` through a temp file beside it and a rename, so a reader (a test, wrangler dev's watcher, the next
 * run) never sees half a file. The directory is made if it is missing. A failed write leaves no temp file.
 */
export async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/**
 * The JSON in `path`, or a UserError that names the file. `secret`: the file holds keys, so the message leaves out
 * the parser's text (it may quote the file).
 */
export async function readJson(path: string, opts: { secret?: boolean } = {}): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    throw new UserError(`${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UserError(
      opts.secret === true ? `${path} is not valid JSON` : `${path}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
