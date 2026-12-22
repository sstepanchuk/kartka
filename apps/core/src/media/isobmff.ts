// ISOBMFF: AVIF stills and sequences, MP4, MOV, 3GP and M4V (decision 56). Only metadata bytes change, in place,
// so every offset in the file (`stco`, `co64`, `iloc`, `sidx`) stays valid and the size stays the same:
// - `©xyz`, `loci`, `©mak`, `©mod`, `XMP_` and the XMP `uuid` box become `free` boxes with a zeroed payload;
// - in a `meta` with `keys` and `ilst`, the values of the location, make, model and camera keys are zeroed;
// - in a `meta` with items (`iinf`, `iloc`), the Exif item becomes an empty TIFF and XMP items are zeroed;
// - `xml ` and `bxml` boxes in a `meta` (XMP) become `free` boxes with a zeroed payload.
// A compressed movie header (`cmov`) cannot be checked, so a file with one is refused. More than MAX_UNITS changes
// (bytes.ts) refuse the file too: each change is a small object, and a crafted file of tiny boxes must not cost
// more memory than the file.

import { type Cleaned, FREE, MAX_UNITS, type Patch, Reader, applyPatches } from "./bytes.ts";

type Box = { type: string; start: number; body: number; end: number; large: boolean };

/** BE7ACFCB-97A9-42E8-9C71-999491E3AFAC, the XMP `uuid` box (XMP spec part 3). */
const XMP_UUID = [0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac];
const NEUTRALIZE: Readonly<Record<string, string>> = {
  "\u00a9xyz": "location",
  loci: "location",
  "\u00a9mak": "camera",
  "\u00a9mod": "camera",
  XMP_: "xmp",
};
/** Boxes that only hold boxes and may hold user data. `mdat` and sample tables are never entered. */
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "udta", "moof", "traf", "ilst"]);
const MAX_DEPTH = 16;
/** An Exif item after cleaning: exif_tiff_header_offset 0, then a big-endian TIFF header and an empty IFD0. */
const EMPTY_EXIF = new Uint8Array([0, 0, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]);

export type IsobmffNeed = "moov" | "meta" | "either";

export function cleanIsobmff(b: Uint8Array, need: IsobmffNeed): Cleaned | null {
  const w = new Walker(b);
  const len = b.length;
  let moov = false;
  let meta = false;
  let pos = 0;
  while (pos < len) {
    // Zero padding after the last box carries nothing.
    if (len - pos < 8 || w.r.u32(pos) === 0) {
      if (w.r.isZero(pos, len)) break;
    }
    const box = w.box(pos, len, true);
    if (box === null || !w.visit(box, 1) || w.patches.length > 2 * MAX_UNITS) return null;
    if (box.type === "moov") moov = true;
    if (box.type === "meta") meta = true;
    pos = box.end;
  }
  const found = need === "moov" ? moov : need === "meta" ? meta : moov || meta;
  if (!found) return null;
  if (w.patches.length === 0) return { bytes: b, removed: [] };
  return { bytes: applyPatches(b, w.patches), removed: w.removed };
}

class Walker {
  readonly r: Reader;
  readonly patches: Patch[] = [];
  readonly removed: string[] = [];
  /** Exif and XMP extents seen across every `iloc`, capped like the patches. */
  extents = 0;

  constructor(bytes: Uint8Array) {
    this.r = new Reader(bytes);
  }

  /** The box at `pos` inside [.., limit), or null when its size does not fit. Size 0 ("to the end") only on top. */
  box(pos: number, limit: number, top: boolean): Box | null {
    if (pos + 8 > limit) return null;
    const size32 = this.r.u32(pos);
    const type = this.r.fourcc(pos + 4);
    let size: number | null = size32;
    let header = 8;
    if (size32 === 1) {
      if (pos + 16 > limit) return null;
      size = this.r.u64(pos + 8);
      header = 16;
    } else if (size32 === 0) {
      if (!top) return null;
      size = limit - pos;
    }
    if (size === null || size < header || pos + size > limit) return null;
    if (type === "uuid" && pos + header + 16 > pos + size) return null;
    return { type, start: pos, body: pos + header, end: pos + size, large: size32 === 1 };
  }

  /** Walks the children in [start, end). QuickTime may end a `udta` list with a 32-bit zero. */
  children(start: number, end: number, udta: boolean, each: (box: Box) => boolean): boolean {
    let pos = start;
    while (pos < end) {
      if (this.patches.length > 2 * MAX_UNITS) return false;
      if (udta && end - pos === 4 && this.r.u32(pos) === 0) return true;
      const box = this.box(pos, end, false);
      if (box === null || !each(box)) return false;
      pos = box.end;
    }
    return true;
  }

  visit(box: Box, depth: number): boolean {
    if (depth > MAX_DEPTH || box.type === "cmov") return false;
    const name = Object.hasOwn(NEUTRALIZE, box.type) ? NEUTRALIZE[box.type] : undefined;
    if (name !== undefined) return this.neutralize(box, name);
    if (box.type === "uuid" && XMP_UUID.every((v, i) => this.r.bytes[box.body + i] === v)) {
      return this.neutralize(box, "xmp");
    }
    if (box.type === "meta") return this.meta(box, depth);
    if (CONTAINERS.has(box.type)) {
      return this.children(box.body, box.end, box.type === "udta", (c) => this.visit(c, depth + 1));
    }
    return true;
  }

  note(name: string): void {
    if (!this.removed.includes(name)) this.removed.push(name);
  }

  /** Renames the box to `free` and zeroes all of it after the size fields, the `uuid` user type included. */
  neutralize(box: Box, name: string): boolean {
    this.patches.push({ at: box.start + 4, bytes: FREE });
    const from = box.start + (box.large ? 16 : 8);
    this.patches.push({ at: from, zero: box.end - from });
    this.note(name);
    return true;
  }

  zero(at: number, end: number, name: string): void {
    if (this.r.isZero(at, end)) return;
    this.patches.push({ at, zero: end - at });
    this.note(name);
  }

  meta(box: Box, depth: number): boolean {
    // ISO `meta` is a full box (version and flags first); QuickTime `meta` is not, and its first child is `hdlr`.
    let start = box.body;
    if (!(start + 8 <= box.end && this.r.startsWith(start + 4, "hdlr"))) start += 4;
    if (start > box.end) return false;
    const parts = new Map<string, Box>();
    const ok = this.children(start, box.end, false, (c) => {
      if (c.type === "keys" || c.type === "ilst" || c.type === "iinf" || c.type === "iloc" || c.type === "idat") {
        // Two of one kind would make it ambiguous which one a reader uses.
        if (parts.has(c.type)) return false;
        parts.set(c.type, c);
      }
      if (c.type === "xml " || c.type === "bxml") return this.neutralize(c, "xmp");
      return this.visit(c, depth + 1);
    });
    if (!ok) return false;
    const keys = parts.get("keys");
    const ilst = parts.get("ilst");
    if (keys !== undefined && ilst !== undefined && !this.keyed(keys, ilst)) return false;
    const iinf = parts.get("iinf");
    const iloc = parts.get("iloc");
    if (iinf !== undefined && iloc !== undefined) return this.items(iinf, iloc, parts.get("idat") ?? null);
    return true;
  }

  /** QuickTime `keys` + `ilst`: each `ilst` item's type is a 1-based index into `keys`. */
  keyed(keys: Box, ilst: Box): boolean {
    const r = this.r;
    if (keys.body + 8 > keys.end) return false;
    const count = r.u32(keys.body + 4);
    const sensitive = new Map<number, string>();
    let p = keys.body + 8;
    for (let i = 1; i <= count; i++) {
      if (p + 8 > keys.end) return false;
      const size = r.u32(p);
      if (size < 8 || p + size > keys.end) return false;
      const name = size - 8 <= 256 ? sensitiveKey(r, p + 8, p + size) : null;
      if (name !== null) sensitive.set(i, name);
      if (sensitive.size > MAX_UNITS) return false;
      p += size;
    }
    if (sensitive.size === 0) return true;
    return this.children(ilst.body, ilst.end, false, (item) => {
      const name = sensitive.get(r.u32(item.start + 4));
      if (name === undefined) return true;
      return this.children(item.body, item.end, false, (c) => {
        if (c.type !== "data") return true;
        // A value atom: type indicator, locale, then the value.
        if (c.body + 8 > c.end) return false;
        this.zero(c.body + 8, c.end, name);
        return true;
      });
    });
  }

  /** HEIF items: finds the Exif and XMP items in `iinf` and blanks their bytes where `iloc` puts them. */
  items(iinf: Box, iloc: Box, idat: Box | null): boolean {
    const targets = this.itemTargets(iinf);
    if (targets === null) return false;
    if (targets.size === 0) return true;
    const r = this.r;
    let p = iloc.body;
    const end = iloc.end;
    const need = (n: number): boolean => p + n <= end;
    if (!need(6)) return false;
    const version = r.u8(p);
    if (version > 2) return false;
    const sizes = r.u8(p + 4);
    const sizes2 = r.u8(p + 5);
    const offSize = sizes >> 4;
    const lenSize = sizes & 15;
    const baseSize = sizes2 >> 4;
    const idxSize = version === 0 ? 0 : sizes2 & 15;
    if (![offSize, lenSize, baseSize, idxSize].every((n) => n === 0 || n === 4 || n === 8)) return false;
    p += 6;
    const wide = version === 2;
    // Extents of the Exif and XMP items, summed: more than the file means repeated or overlapping extents,
    // which would make blanking quadratic.
    let targetBytes = 0;
    if (!need(wide ? 4 : 2)) return false;
    const count = wide ? r.u32(p) : r.u16(p);
    p += wide ? 4 : 2;
    for (let i = 0; i < count; i++) {
      if (!need((wide ? 4 : 2) + (version === 0 ? 0 : 2) + 2 + baseSize + 2)) return false;
      const id = wide ? r.u32(p) : r.u16(p);
      p += wide ? 4 : 2;
      let method = 0;
      if (version !== 0) {
        method = r.u16(p) & 15;
        p += 2;
      }
      const dataRef = r.u16(p);
      const base = r.uN(p + 2, baseSize);
      p += 2 + baseSize;
      const extents = r.u16(p);
      p += 2;
      const per = idxSize + offSize + lenSize;
      if (base === null || !need(extents * per)) return false;
      const kind = targets.get(id);
      // Other items' extents are skipped in one step: with zero-width fields (legal) a loop would spin 65,535
      // times per item without reading a byte.
      if (kind === undefined) {
        p += extents * per;
        continue;
      }
      this.extents += extents;
      if (this.extents > MAX_UNITS) return false;
      const ranges: [number, number][] = [];
      for (let j = 0; j < extents; j++) {
        p += idxSize;
        const offset = r.uN(p, offSize);
        const length = r.uN(p + offSize, lenSize);
        p += offSize + lenSize;
        // Exif or XMP that lives in another file, in another item, or "to the end of the file" is not ours
        // to check: refuse rather than store it.
        if (offset === null || length === null || length === 0 || dataRef !== 0) return false;
        let at: number;
        let limit: number;
        if (method === 0) {
          at = base + offset;
          limit = r.length;
        } else if (method === 1 && idat !== null) {
          at = idat.body + base + offset;
          limit = idat.end;
        } else {
          return false;
        }
        targetBytes += length;
        if (at + length > limit || targetBytes > r.length) return false;
        ranges.push([at, at + length]);
      }
      if (kind === "exif") this.blankExif(ranges);
      else if (kind === "xmp") for (const [a, z] of ranges) this.zero(a, z, "xmp");
    }
    return true;
  }

  /** Item ids of Exif and XMP items, or null when `iinf` does not parse. */
  itemTargets(iinf: Box): Map<number, "exif" | "xmp"> | null {
    const r = this.r;
    if (iinf.body + 6 > iinf.end) return null;
    const start = iinf.body + 4 + (r.u8(iinf.body) === 0 ? 2 : 4);
    const targets = new Map<number, "exif" | "xmp">();
    const ok = this.children(start, iinf.end, false, (infe) => {
      if (infe.type !== "infe") return true;
      const end = infe.end;
      if (infe.body + 4 > end) return false;
      const version = r.u8(infe.body);
      let p = infe.body + 4;
      let id: number;
      let type = "";
      if (version >= 2) {
        const idSize = version === 2 ? 2 : 4;
        if (p + idSize + 6 > end) return false;
        id = idSize === 2 ? r.u16(p) : r.u32(p);
        p += idSize + 2;
        type = r.fourcc(p);
        p += 4;
      } else {
        if (p + 4 > end) return false;
        id = r.u16(p);
        p += 4;
      }
      if (targets.size >= MAX_UNITS) return false;
      if (type === "Exif") {
        targets.set(id, "exif");
        return true;
      }
      if (version >= 2 && type !== "mime") return true;
      p = afterString(r, p, end);
      if (isXmpType(r, p, end)) targets.set(id, "xmp");
      return true;
    });
    return ok ? targets : null;
  }

  /** Writes the empty Exif across the extents in order and zeroes the rest; nothing if it is there already. */
  blankExif(ranges: readonly [number, number][]): void {
    let k = 0;
    const want: Patch[] = [];
    let same = true;
    for (const [a, z] of ranges) {
      for (let i = a; i < z; i++, k++) {
        if (this.r.bytes[i] !== (EMPTY_EXIF[k] ?? 0)) same = false;
      }
    }
    if (same) return;
    k = 0;
    for (const [a, z] of ranges) {
      want.push({ at: a, zero: z - a });
      const head = EMPTY_EXIF.subarray(Math.min(k, EMPTY_EXIF.length), Math.min(k + z - a, EMPTY_EXIF.length));
      if (head.length > 0) want.push({ at: a, bytes: head });
      k += z - a;
    }
    this.patches.push(...want);
    this.note("exif");
  }
}

/** The offset after a NUL-terminated string; a missing NUL ends the string at `end`. */
function afterString(r: Reader, p: number, end: number): number {
  const nul = r.bytes.subarray(p, end).indexOf(0);
  return nul < 0 ? end : p + nul + 1;
}

function isXmpType(r: Reader, p: number, end: number): boolean {
  const nul = r.bytes.subarray(p, end).indexOf(0);
  const stop = Math.min(nul < 0 ? end : p + nul, p + 128);
  let text = "";
  for (let i = p; i < stop; i++) text += String.fromCharCode(r.u8(i));
  return text.split(";")[0]?.trim().toLowerCase() === "application/rdf+xml";
}

function sensitiveKey(r: Reader, start: number, end: number): string | null {
  let key = "";
  for (let i = start; i < end; i++) key += String.fromCharCode(r.u8(i));
  const k = key.toLowerCase();
  // Apple's `com.apple.quicktime.location.*`, the plain `location` key that ffmpeg and other tools write
  // (`-movflags use_metadata_tags`), and any other key named for a location or GPS.
  if (k.includes("location") || k.includes("gps") || k.endsWith("xyz")) return "location";
  if (
    k === "make" ||
    k === "model" ||
    k.endsWith(".make") ||
    k.endsWith(".model") ||
    k.includes("serial") ||
    k.startsWith("com.apple.quicktime.camera.") ||
    k === "com.android.manufacturer"
  ) {
    return "camera";
  }
  return null;
}
