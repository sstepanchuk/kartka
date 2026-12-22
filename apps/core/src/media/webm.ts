// WebM and Matroska (decision 56): each `Tags` element becomes a `Void` element of the same total size with a zeroed
// payload, so the `SeekHead` and `Cues` positions stay valid. Browser recordings (MediaRecorder) write a Segment and
// Clusters of unknown size; those are walked child by child.

import { type Cleaned, MAX_UNITS, type Patch, Reader, applyPatches } from "./bytes.ts";

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const TAGS = 0x1254c367;
const VOID = 0xec;
/** Elements that may follow a Cluster at Segment level: they end a Cluster of unknown size. */
const SEGMENT_CHILDREN = new Set([
  ...[0x114d9b74, 0x1549a966, 0x1654ae6b, CLUSTER], // SeekHead, Info, Tracks, Cluster
  ...[0x1c53bb6b, 0x1941a469, 0x1043a770, TAGS], // Cues, Attachments, Chapters, Tags
]);

type Vint = { value: number; length: number; unknown: boolean };
type Element = { id: number; start: number; data: number; end: number; unknown: boolean };

export function cleanWebm(b: Uint8Array): Cleaned | null {
  const r = new Reader(b);
  const len = b.length;
  const patches: Patch[] = [];
  let segment = false;
  let pos = 0;
  while (pos < len) {
    const el = element(r, pos, len);
    if (el === null) return null;
    if (pos === 0 && el.id !== EBML) return null;
    if (el.id === EBML || el.id === VOID) {
      if (el.unknown) return null;
      pos = el.end;
      continue;
    }
    if (el.id !== SEGMENT) return null;
    segment = true;
    pos = walkSegment(r, el, patches);
    if (pos < 0) return null;
  }
  if (!segment) return null;
  if (patches.length === 0) return { bytes: b, removed: [] };
  return { bytes: applyPatches(b, patches), removed: ["tags"] };
}

/** Walks one Segment; returns where it ends, or -1. */
function walkSegment(r: Reader, seg: Element, patches: Patch[]): number {
  let pos = seg.data;
  const end = seg.end;
  while (pos < end) {
    const el = element(r, pos, end);
    if (el === null) return -1;
    // A Segment of unknown size runs to the end of the file, or to the next EBML header of a chained file.
    if (seg.unknown && (el.id === EBML || el.id === SEGMENT)) return pos;
    if (el.unknown) {
      if (el.id !== CLUSTER) return -1;
      pos = walkUnknownCluster(r, el.data, end);
      if (pos < 0) return -1;
      continue;
    }
    if (el.id === TAGS) {
      patches.push(...voidPatches(el));
      // Each Tags element is two small objects; a crafted file of tiny ones must not cost more than the file.
      if (patches.length > 2 * MAX_UNITS) return -1;
    }
    pos = el.end;
  }
  return pos;
}

/** A Cluster of unknown size ends where an element that belongs to the Segment (or a new file) starts. */
function walkUnknownCluster(r: Reader, start: number, end: number): number {
  let pos = start;
  while (pos < end) {
    const id = readId(r, pos, end);
    if (id === null) return -1;
    if (SEGMENT_CHILDREN.has(id.value) || id.value === EBML || id.value === SEGMENT) return pos;
    const el = element(r, pos, end);
    if (el === null || el.unknown) return -1;
    pos = el.end;
  }
  return pos;
}

/** `Tags` to `Void` of the same total size: a 1-byte id, a size vint long enough to cover the rest, zeros. */
function voidPatches(el: Element): Patch[] {
  const total = el.end - el.start;
  const header = el.data - el.start;
  // The Tags id takes 4 bytes; the Void id takes 1, so its size vint gets the 3 spare bytes, at most 8 in all.
  const sizeLength = Math.min(header - 1, 8);
  const dataLength = total - 1 - sizeLength;
  const head = new Uint8Array(1 + sizeLength);
  head[0] = VOID;
  let v = dataLength;
  for (let i = sizeLength; i >= 1; i--) {
    head[i] = v % 256;
    v = Math.floor(v / 256);
  }
  head[1] = (head[1] ?? 0) | (0x80 >> (sizeLength - 1));
  return [
    { at: el.start, zero: total },
    { at: el.start, bytes: head },
  ];
}

function element(r: Reader, pos: number, limit: number): Element | null {
  const id = readId(r, pos, limit);
  if (id === null) return null;
  const size = readVint(r, pos + id.length, limit);
  if (size === null) return null;
  const data = pos + id.length + size.length;
  if (size.unknown) return { id: id.value, start: pos, data, end: limit, unknown: true };
  const end = data + size.value;
  if (end > limit) return null;
  return { id: id.value, start: pos, data, end, unknown: false };
}

/** An element id keeps its length marker; ids are at most 4 bytes. */
function readId(r: Reader, pos: number, limit: number): Vint | null {
  if (pos >= limit) return null;
  const first = r.u8(pos);
  const length = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0;
  if (length === 0 || pos + length > limit) return null;
  let value = 0;
  for (let i = 0; i < length; i++) value = value * 256 + r.u8(pos + i);
  return { value, length, unknown: false };
}

/** A data size: 1-8 bytes, the marker bit removed; all value bits set means unknown. */
function readVint(r: Reader, pos: number, limit: number): Vint | null {
  if (pos >= limit) return null;
  const first = r.u8(pos);
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 8 || pos + length > limit) return null;
  let value = first & (0xff >> length);
  let allOnes = value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    const byte = r.u8(pos + i);
    if (byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  if (allOnes) return { value: 0, length, unknown: true };
  if (value > Number.MAX_SAFE_INTEGER) return null;
  return { value, length, unknown: false };
}
