// What the tests of the share panel's views (src/share/view) share: English words through `Ui.t`, data builders with
// the demo's values (today 24 Dec 2026), the intents as spies, and the sources read from disk (the DOM project has no
// Node types, so node:fs comes in through a dynamic import).
import { type Mock, vi } from "vitest";
import type { Term } from "../../src/share/view/bits.ts";
import type { LinkScreenData, LinkScreenIntents } from "../../src/share/view/link-screen.ts";
import type { Ui } from "../../src/share/view/dom.ts";
import { SHARE_ENGLISH } from "../../src/share/words.ts";

/** The views' words in English (the panel's own), `{name}` slots filled; a slot with no value stays as it is. */
export const ui = (doc: Document = document): Ui => ({ ...SHARE_ENGLISH, doc });

/** 6 days left of 7 (Maria in the mockups). */
export const term = (over: Partial<Term> = {}): Term => ({
  left: "6 days",
  until: "30 Dec, 14:00",
  soon: false,
  frac: 6 / 7,
  ...over,
});
/** No end (Alex). */
export const NO_END: Term = { left: null, until: null, soon: false, frac: 1 };
/** 18 hours left (Ben): the warm colour. */
export const SOON: Term = { left: "18 hours", until: "25 Dec, 03:40", soon: true, frac: 0.75 };

export const URL_ = "https://krt.example/l/Mx4qT9vB#k=secret";

/** The steps of a link with an end (the PC menu's new ends) or with none. */
export const stepsOf = (hasEnd: boolean): LinkScreenData["extend"]["steps"] =>
  hasEnd
    ? [
        { days: 1, end: "31 Dec, 14:00", far: false },
        { days: 7, end: "6 Jan 2027, 14:00", far: false },
        { days: 30, end: "29 Jan 2027, 14:00", far: true },
        { days: 0, end: null, far: false },
      ]
    : [
        { days: 1, end: "25 Dec, 09:41", far: false },
        { days: 7, end: "31 Dec, 09:41", far: false },
        { days: 30, end: "23 Jan 2027, 09:41", far: false },
      ];

type Over = Partial<Omit<LinkScreenData, "extend">> & { extend?: Partial<LinkScreenData["extend"]> };

/** Maria's link screen, everything closed; `over` changes any part (and any field of `extend`). */
export function screen(over: Over = {}): LinkScreenData {
  const t = over.term ?? term();
  const { extend, ...rest } = over;
  return {
    pc: false,
    name: "Maria",
    level: "view",
    url: URL_,
    created: "23 Dec, 14:00",
    opens: null,
    term: t,
    fresh: false,
    copied: false,
    qr: false,
    revoke: "idle",
    notice: null,
    enter: null,
    ...rest,
    extend: {
      open: false,
      steps: stepsOf(t.left !== null),
      from: t.left === null ? null : "30 Dec",
      busy: null,
      ok: null,
      note: null,
      ...extend,
    },
  };
}

/** Every intent as a spy, Send included. */
export function intents(): { [K in keyof LinkScreenIntents]-?: Mock<NonNullable<LinkScreenIntents[K]>> } {
  return {
    copy: vi.fn(),
    copied: vi.fn(),
    send: vi.fn(),
    qr: vi.fn(),
    extend: vi.fn(),
    step: vi.fn(),
    revoke: vi.fn(),
    keep: vi.fn(),
    confirm: vi.fn(),
    another: vi.fn(),
    signIn: vi.fn(),
  };
}

type Fs = {
  readdirSync(p: string): string[];
  readFileSync(p: string, enc: "utf8"): string;
  existsSync(p: string): boolean;
};

/** A file of apps/shell (`rel` from its root), from either working directory of the tests. */
export async function shellFile(rel: string): Promise<string> {
  const fsName = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsName)) as Fs;
  const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
  const path = [`${cwd}/${rel}`, `${cwd}/apps/shell/${rel}`].find((p) => fs.existsSync(p));
  if (path === undefined) throw new Error(`${rel} not found from ${cwd}`);
  return fs.readFileSync(path, "utf8");
}

/** The names of the .ts files of a directory of apps/shell. */
export async function shellDir(rel: string): Promise<string[]> {
  const fsName = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsName)) as Fs;
  const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
  const dir = [`${cwd}/${rel}`, `${cwd}/apps/shell/${rel}`].find((p) => fs.existsSync(p));
  if (dir === undefined) throw new Error(`${rel} not found from ${cwd}`);
  return fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));
}
