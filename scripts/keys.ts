// The keys file (decision Q95): the Worker's four signing keys in one JSON file outside the repository, mode 0600.
// `pnpm provision` makes it once and never changes it; `pnpm release` reads it for `wrangler deploy --secrets-file`.
// A new key revokes everything signed with the old one (docs/DEV.md 4), so nothing here regenerates, overwrites or
// prints a key. The owner keeps a copy in a password manager: the file is the only other copy.

import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { UserError } from "./cloudflare.ts";

/** The Worker's secrets, as `secrets.required` in apps/core/wrangler.template.jsonc lists them. */
export const KEY_NAMES = ["K_LINK", "K_CONTENT", "K_VIEW", "K_IMAGE"] as const;
export type KeyName = (typeof KEY_NAMES)[number];
export type Keys = Record<KeyName, string>;

/** MIN_SECRET_LENGTH in apps/core/src/tokens.ts: the Worker refuses a shorter key at its first token. */
export const MIN_KEY_LENGTH = 32;
/** 32 random bytes, base64url: 43 characters. */
const KEY_BYTES = 32;

/** Four new keys. Only for a deployment that has none yet. */
export function generateKeys(): Keys {
  const make = (): string => randomBytes(KEY_BYTES).toString("base64url");
  return { K_LINK: make(), K_CONTENT: make(), K_VIEW: make(), K_IMAGE: make() };
}

/** Problems with a parsed keys file, worded without the values. */
export function keyProblems(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ["the file must be a JSON object"];
  const problems: string[] = [];
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) if (!KEY_NAMES.includes(k as KeyName)) problems.push(`unknown key ${k}`);
  for (const k of KEY_NAMES) {
    const v = obj[k];
    if (v === undefined) problems.push(`${k} is missing`);
    else if (typeof v !== "string" || v.length < MIN_KEY_LENGTH || /[\s"\\]/.test(v)) {
      problems.push(`${k} must be a string of at least ${MIN_KEY_LENGTH} characters without spaces or quotes`);
    }
  }
  return problems;
}

/**
 * Whether the file exists. A broken link or a directory counts as existing: it must not be written over, and
 * readKeys then refuses it while provision is still reading. `lstat`, because `stat` follows a link to a missing
 * target (a password-manager mount that is not mounted) and would call it absent: provision would plan new keys,
 * apply its other changes, and only then fail to create the file.
 */
export async function keysFileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/** Reads and checks the keys file. Refuses a file others can read: the keys sign every link. */
export async function readKeys(path: string): Promise<Keys> {
  let mode: number;
  try {
    mode = (await stat(path)).mode;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    if (await keysFileExists(path)) {
      throw new UserError(`${path} is a link to a file that does not exist: mount or restore its target, or remove the link`);
    }
    throw new UserError(`${path} does not exist: run \`pnpm provision\` first (it makes the keys file)`);
  }
  if ((mode & 0o077) !== 0) {
    throw new UserError(`${path} can be read by other users (mode ${(mode & 0o777).toString(8)}); run: chmod 600 ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch {
    // The parser's message may quote the file's text, which is a key.
    throw new UserError(`${path} is not valid JSON`);
  }
  const problems = keyProblems(raw);
  if (problems.length > 0) throw new UserError(`${path}:\n  ${problems.join("\n  ")}`);
  return raw as Keys;
}

/**
 * Writes a new keys file with mode 0600 (its directory 0700 if this makes it). `wx`: fails if the file appeared in
 * the meantime, so an existing file is never written over.
 */
export async function writeKeysFile(path: string, keys: Keys): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(keys, null, 2)}\n`);
  } finally {
    await handle.close();
  }
}
