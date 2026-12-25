// The probe's cards and people: the card ids, revisions and tokens the cases use, the content host's card pages
// (servers/content.ts serves them), and what the Worker holds before a case (the owner's cards, the share panel's
// links). Nothing here names a real host, person or token.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Fixture } from "../servers/content.ts";
import type { LinkRow, LocalWorker } from "../servers/worker.ts";
import {
  labPage,
  labSeed,
  listPage,
  otherPage,
  outsidePage,
  OWNER_TOKEN,
  plainPage,
  png,
  recipesPage,
  storagePage,
} from "../fixtures.ts";
import { REPO } from "./imports.ts";

/**
 * Link-token shaped; the fake socket checks nothing. KARTKA_PROBE_TOKEN replaces it, for example with a follow token
 * `<A>~<root>` (ARCHITECTURE 4.11): every case then runs at a follow address, which must work as any card (9.12).
 */
export const TOKEN = process.env["KARTKA_PROBE_TOKEN"] ?? "Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA";
export const REV1 = "v1-aaaaaaaa";
export const REV2 = "v2-bbbbbbbb";
export const REV3 = "v3-cccccccc";
/** Card ids (12 of [a-z0-9]): each one selects a fixture on the content host. */
export const LAB = "lab000000001";
export const KAUF = "kauf00000001";
export const CAR = "car000000001";
export const CARNAV = "carnav000001";
/**
 * Moving between cards (cases 18 to 26): the list A, the recipes B, a card C, a card R that refuses and a card S that
 * never answers. ROOT is the person's link to A (the fake socket's; not real). OWNER stands for the owner's token: the
 * Worker mints it for the owner's own A (and C), and the fake socket takes only that one (fixtures.ts OWNER_TOKEN).
 */
export const A = "list00000001";
export const B = "recipes00001";
export const C = "cardc0000001";
export const R = "refuse000001";
export const S = "silent000001";
export const ROOT = "Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA";
export const OWNER = OWNER_TOKEN;
/** An owner token in a path, as a bookmark from before decision 118 has it (case 27); never a real one. */
export const OLD_OWNER = "oMbr0Prob.1999999999.AAAAAAAAAAAAAAAAAAAAAA";
/** Case 39: a card with outside links; case 40: a card that keeps state in its Web Storage. */
export const OUTSIDE = "outside00001";
export const STORE = "storage00001";
/** Case 29: a card with no background and no colour scheme, and one that declares `light dark`. */
export const BARE = "bare00000001";
export const SCHEMED = "scheme000001";

/** The example config's owner: Access lets this person through, and the Worker's cards A and C are theirs. */
export const OWNER_EMAIL = (
  JSON.parse(readFileSync(join(REPO, "kartka.config.example.json"), "utf8")) as { owners: string[] }
).owners[0]!;
/** Someone with an Access session who is no member of any card (case 27's "Session ended"). */
export const STRANGER_EMAIL = "stranger@example.net";

// -------------------------------------------------------------------------------------------------------------
// The content host's cards

export const fixtures = new Map<string, Fixture>();
const images: Record<string, Buffer> = {
  "p0.png": png(400, 300, [200, 30, 30]),
  "p1.png": png(400, 300, [30, 160, 60]),
  "p2.png": png(300, 400, [30, 60, 200]),
};
fixtures.set(LAB, {
  rev: REV1,
  level: "data",
  docs: labSeed(),
  page: (rev, file) => (file === "index.html" ? labPage(rev !== REV1) : file === "other.html" ? otherPage() : null),
  file: async (path) => images[path] ?? null,
});

// The cards of cases 18 to 26: no data, so a rebuild finds the same page at once.
for (const [id, page] of [
  [A, listPage({ b: B, c: C, r: R, s: S, self: A })],
  [B, recipesPage({ a: A, c: C })],
  [C, plainPage({ a: A })],
] as const) {
  fixtures.set(id, {
    rev: REV1,
    level: "data",
    docs: [],
    page: (_rev, file) => (file === "index.html" ? page : null),
    file: async () => null,
  });
}
for (const [id, page] of [
  [OUTSIDE, outsidePage()],
  [STORE, storagePage()],
] as const) {
  fixtures.set(id, {
    rev: REV1,
    level: "data",
    docs: [],
    page: (_rev, file) => (file === "index.html" ? page : null),
    file: async () => null,
  });
}
for (const [id, meta] of [
  [BARE, ""],
  [SCHEMED, '<meta name="color-scheme" content="light dark">'],
] as const) {
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8">${meta}<title>${id}</title></head><body><p>${id}</p></body></html>`;
  fixtures.set(id, {
    rev: REV1,
    level: "data",
    docs: [],
    page: (_rev, file) => (file === "index.html" ? page : null),
    file: async () => null,
  });
}

// -------------------------------------------------------------------------------------------------------------
// The Worker's storage

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** What the Worker holds: the owner's cards, and (`links`) the share panel's links of A. */
type Seed = {
  /** Case 37 turns it on, before it starts the Worker again. */
  links: boolean;
  /** The link ids of the seeded links, by person (the Worker makes the ids). */
  ids: Record<string, string>;
};

/** The run's seed: what every Worker holds after a start or a reset. */
export const SEED: Seed = { links: false, ids: {} };

/**
 * The owner's A (their own deck's root) and C (a card of theirs that another root's deck links to, case 27). B is
 * nobody's: the owner reaches it only through A (`/open/<B>?via=<A>`). With `seed.links`, the links of the panel's
 * screenshots on A: five working, two ended (one revoked, one past its end), each made by the Worker. The probe cannot
 * date a link back, so each starts now: Mom has 6 days left, Nika 18 hours, Andrii 2 days.
 */
export function seeder(seed: Seed): (w: LocalWorker) => Promise<void> {
  return async (w) => {
    await w.card(A, OWNER_EMAIL, "Weekend groceries");
    await w.card(C, OWNER_EMAIL, "Card C");
    if (!seed.links) return;
    const me = { kind: "member", email: OWNER_EMAIL } as const;
    const a = await w.artifact(A);
    const make = async (person: string, level: "view" | "data", life: number | null): Promise<LinkRow> => {
      const res = await a.createLink(me, { person, level, expiresAt: life === null ? null : Date.now() + life });
      if (!res.ok || res.link === undefined)
        throw new Error(`the Worker refused ${person}'s link: ${JSON.stringify(res)}`);
      seed.ids[person] = res.link.id;
      // Distinct creation times, so the list's order (newest first) is the same on every run.
      await new Promise((r) => setTimeout(r, 5));
      return res.link;
    };
    const max = await make("Max", "data", 1500);
    const olia = await make("Olia", "view", 30 * DAY_MS);
    if (!(await a.revokeLink(me, olia.id)).ok) throw new Error("the Worker did not revoke Olia's link");
    await make("Andrii", "data", 2 * DAY_MS);
    await make("Dad", "view", 29 * DAY_MS);
    await make("Nika", "view", 18 * HOUR_MS);
    await make("Dasha", "data", null);
    await make("Mom", "view", 6 * DAY_MS);
    const wait = (max.expiresAt ?? 0) + 50 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  };
}
