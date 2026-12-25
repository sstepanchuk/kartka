// The frozen seed (compat-seed.json) for one test file: every seed id and email renamed with the file's own letter, so
// files never share a DO even if a run shares storage between them. Seeding writes the dumps raw (compat-support.ts).
import { env } from "cloudflare:workers";
import SEED_TEXT from "./compat-seed.json?raw";
import { seedStorage, type StorageDump } from "./compat-support.ts";

type R2Seed = { type: string; name?: string; body: string };
/** Frozen SocketAttachment JSON per DO dump key, by the socket's own tag (`about` is a note). */
type SocketSeed = Record<string, Record<string, Record<string, unknown>>>;
type Seed = {
  T0: number;
  S: number;
  dumps: Record<string, StorageDump>;
  r2: Record<string, R2Seed>;
  sockets: SocketSeed;
};

/** Card ids of the seed (the leading `s` is the file's letter after `loadSeed`). */
export const CARD = {
  A: "a0000000001",
  B: "b0000000002",
  C: "c0000000003",
  T: "t0000000004",
  G: "g0000000005",
  U: "u0000000007",
  P: "p0000000006",
  X: "x0000000008",
} as const;

/** The seed with ids `s…` as `<letter>…` and emails `@seed.example` as `@<letter>.seed.example`. */
export function loadSeed(letter: string): Seed {
  if (!/^[a-z]$/.test(letter)) throw new Error("one lowercase letter");
  const text = SEED_TEXT.replace(/\bs([a-z0-9])(\d{9}[0-9a])\b/g, `${letter}$1$2`).replaceAll(
    "@seed.example",
    `@${letter}.seed.example`,
  );
  return JSON.parse(text) as Seed;
}

export function artifactDo(id: string): DurableObjectStub {
  return env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
}

export function spaceDo(email: string): DurableObjectStub {
  return env.SPACE.get(env.SPACE.idFromName(email));
}

/** The DO a dump key names: `artifact <id>` or `space <email>`. */
export function stubOfKey(key: string): DurableObjectStub {
  const [kind, name = ""] = key.split(" ");
  return kind === "artifact" ? artifactDo(name) : spaceDo(name);
}

/** `<space:email>` in a seed key or text, as the Space DO's hex id of this namespace. */
function withSpaceIds(text: string): string {
  return text.replace(/<space:([^>]+)>/g, (_m, email: string) => env.SPACE.idFromName(email).toString());
}

/** The hex ids back as `<space:email>`, so goldens do not hold the namespace's ids. */
export function nameSpaceIds(text: string, emails: readonly string[]): string {
  let out = text;
  for (const e of emails) out = out.replaceAll(env.SPACE.idFromName(e).toString(), `<space:${e}>`);
  return out;
}

/** Seeds the DOs (all, or the given dump keys) and the R2 objects of the seed. */
export async function plant(seed: Seed, keys: readonly string[] = Object.keys(seed.dumps)): Promise<void> {
  for (const k of keys) {
    const d = seed.dumps[k];
    if (d === undefined) throw new Error(`no seed ${k}`);
    await seedStorage(stubOfKey(k), d);
  }
  for (const [key, o] of Object.entries(seed.r2)) {
    await env.BUCKET.put(withSpaceIds(key), o.body, {
      httpMetadata: { contentType: o.type },
      ...(o.name !== undefined ? { customMetadata: { name: o.name } } : {}),
    });
  }
}

/** A row of a seeded table. */
export function row(
  seed: Seed,
  key: string,
  table: string,
  match: (r: Record<string, unknown>) => boolean,
): Record<string, unknown> {
  const r = seed.dumps[key]?.tables[table]?.find((x) => match(x as Record<string, unknown>));
  if (r === undefined) throw new Error(`no row in ${key} ${table}`);
  return r as Record<string, unknown>;
}
