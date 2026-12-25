// Shared test support (CODEMAP 8): ids from a seed, so a golden names the same card, rev and file on every run.
// Same alphabets and lengths as @kartka/proto/ids; each `SeededIds` counts on its own, so two generators with one
// seed give the same sequence. Storage lives for the whole test file: give each test its own seed (or one generator
// for the file), or a second create on one id answers `exists`.
//
// Ids the DOs make themselves (link ids, member ids, doc ids) are random in the released code; a golden normalizes
// them, since seeding them would change source code.

import type { ArtifactId, FileId, LinkId, MemberId, Revision } from "@kartka/proto/ids";

const LOWER_ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** FNV-1a, 32 bits. */
function hash(seed: string): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(seed)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export class SeededIds {
  readonly seed: string;
  #state: number;

  constructor(seed: string) {
    this.seed = seed;
    this.#state = hash(seed);
  }

  /** mulberry32: the next value in [0, 1). */
  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  string(alphabet: string, length: number): string {
    let out = "";
    for (let i = 0; i < length; i++) out += alphabet.charAt(Math.floor(this.next() * alphabet.length));
    return out;
  }

  artifact(): ArtifactId {
    return this.string(LOWER_ALNUM, 12) as ArtifactId;
  }

  revision(version: number): Revision {
    return `v${version}-${this.string(LOWER_ALNUM, 8)}` as Revision;
  }

  file(): FileId {
    return this.string(LOWER_ALNUM, 16) as FileId;
  }

  link(): LinkId {
    return this.string(BASE64URL, 8) as LinkId;
  }

  member(): MemberId {
    return this.string(BASE64URL, 8) as MemberId;
  }
}

export function seededIds(seed: string): SeededIds {
  return new SeededIds(seed);
}
