// FROZEN: packages/proto/src/ids.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// Id formats (ARCHITECTURE 4.2-4.4, 5.2). No id alphabet contains '.', because '.' separates the fields of
// link, owner and content tokens.

declare const brand: unique symbol;

/** A string proven to match an id format, by its `isX()` guard or `newX()` generator. */
export type Brand<B extends string> = string & { readonly [brand]: B };

export type ArtifactId = Brand<"ArtifactId">;
export type LinkId = Brand<"LinkId">;
/** `mid`: random member id used in owner tokens instead of the email. */
export type MemberId = Brand<"MemberId">;
export type FileId = Brand<"FileId">;
/**
 * One publish of an artifact's HTML and files: `v<version>-<nonce>`, e.g. `v4-k3j2m9q1`. It names the R2 prefix
 * `a/<id>/<rev>/` and the u.kartka path segment, so u.kartka finds files without the DO. The nonce keeps two
 * publishes racing from the same base version from writing into one prefix (only one of them commits).
 */
export type Revision = Brand<"Revision">;

export const ARTIFACT_ID_LENGTH = 12;
export const LINK_ID_LENGTH = 8;
export const MID_LENGTH = 8;
export const FILE_ID_LENGTH = 16;
/** Nonce length inside a `Revision`. */
export const REVISION_NONCE_LENGTH = 8;
/** Length of document ids minted by `collection.add()` / `collection.doc()`. */
export const DOC_ID_LENGTH = 20;

/** `[a-z0-9]{12}`: lowercase so it is safe in hostnames, R2 keys and case-insensitive contexts. */
export const ARTIFACT_ID_RE = /^[a-z0-9]{12}$/;
/** `[A-Za-z0-9_-]{8}` (base64url alphabet). */
export const LINK_ID_RE = /^[A-Za-z0-9_-]{8}$/;
/** `[A-Za-z0-9_-]{8}` (base64url alphabet). */
export const MID_RE = /^[A-Za-z0-9_-]{8}$/;
/** `[a-z0-9]{16}`. */
export const FILE_ID_RE = /^[a-z0-9]{16}$/;

/** `v<version>-<nonce>`: version 1 to 999999999 without leading zeros, nonce `[a-z0-9]{8}`. */
export const REVISION_RE = /^v[1-9][0-9]{0,8}-[a-z0-9]{8}$/;

/** A string guard for one pattern. */
export const matches =
  <T extends string>(re: RegExp) =>
  (v: unknown): v is T =>
    typeof v === "string" && re.test(v);

export const isArtifactId = /* @__PURE__ */ matches<ArtifactId>(ARTIFACT_ID_RE);

export const isLinkId = /* @__PURE__ */ matches<LinkId>(LINK_ID_RE);

export const isMemberId = /* @__PURE__ */ matches<MemberId>(MID_RE);

export const isFileId = /* @__PURE__ */ matches<FileId>(FILE_ID_RE);

export const isRevision = /* @__PURE__ */ matches<Revision>(REVISION_RE);

/** The version a revision belongs to. Assumes `isRevision(rev)`. */
export function revisionVersion(rev: Revision): number {
  return Number(rev.slice(1, rev.indexOf("-")));
}

const LOWER_ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"; // ALNUM + "-_", a literal so that a bundle that does not use it drops it

// Rejection sampling keeps every symbol equally likely when 256 is not a multiple of the alphabet size.
function randomString(alphabet: string, length: number): string {
  const size = alphabet.length;
  const bound = 256 - (256 % size);
  const buf = new Uint8Array(length + 16);
  let out = "";
  while (out.length < length) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b >= bound) continue;
      out += alphabet.charAt(b % size);
      if (out.length === length) break;
    }
  }
  return out;
}

export function newArtifactId(): ArtifactId {
  return randomString(LOWER_ALNUM, ARTIFACT_ID_LENGTH) as ArtifactId;
}

export function newLinkId(): LinkId {
  return randomString(BASE64URL, LINK_ID_LENGTH) as LinkId;
}

export function newMemberId(): MemberId {
  return randomString(BASE64URL, MID_LENGTH) as MemberId;
}

export function newFileId(): FileId {
  return randomString(LOWER_ALNUM, FILE_ID_LENGTH) as FileId;
}

/** A fresh revision for `version` (a positive integer up to 999999999). */
export function newRevision(version: number): Revision {
  if (!Number.isSafeInteger(version) || version < 1 || version > 999_999_999) throw new RangeError("bad version");
  return `v${version}-${randomString(LOWER_ALNUM, REVISION_NONCE_LENGTH)}` as Revision;
}

/** A fresh document id (a valid path segment). Alphanumeric only, so it never looks like a flag or a word. */
export function newDocId(): string {
  return randomString(ALNUM, DOC_ID_LENGTH);
}
