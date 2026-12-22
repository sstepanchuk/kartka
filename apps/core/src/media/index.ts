// The media cleaner (ARCHITECTURE 9.8, decision 56): removes location and camera metadata from photos and videos
// before they are stored. Pure code over Uint8Array. kartka-core uses it for inline media in kartka_publish and
// kartka_edit; kartka-shell uses it for `/up` and `/api/<id>/files` through `@kartka/core/media`.
//
// The types are frozen (MODULES 11.1). The parsers live in sibling files, one per format family; each returns the
// cleaned bytes or null when the structure does not parse, and this module turns null into a refusal.

import { type Cleaned, sameBytes } from "./bytes.ts";
import { type Sniffed, sniff } from "./detect.ts";
import { cleanGif } from "./gif.ts";
import { cleanIsobmff } from "./isobmff.ts";
import { cleanJpeg } from "./jpeg.ts";
import { cleanPng } from "./png.ts";
import { checkBmp, cleanIco } from "./still.ts";
import { cleanWebm } from "./webm.ts";
import { cleanWebp } from "./webp.ts";

/** Image and video formats the cleaner tells apart by their first bytes. */
export type MediaFormat =
  | "jpeg"
  | "png"
  | "webp"
  | "gif"
  | "bmp"
  | "ico"
  | "avif"
  | "heif"
  | "tiff"
  | "jxl"
  | "mp4"
  | "mov"
  | "3gp"
  | "m4v"
  | "webm";

export type CleanResult =
  | {
      ok: true;
      /** The bytes to store: the input array itself when nothing was removed, else a new array. */
      bytes: Uint8Array;
      /** The detected format; null for a file the cleaner leaves alone (not an image or a video). */
      format: MediaFormat | null;
      /** What was removed or blanked, for example ["exif", "xmp"]; empty when nothing was. */
      removed: readonly string[];
    }
  | {
      ok: false;
      /**
       * heif: HEIC or HEIF (Chrome cannot show it; convert to JPEG at full size). unsupported: an image or video
       * format the cleaner does not clean (TIFF, JPEG XL). unparseable: the structure is broken or ambiguous, or
       * `type` names an image or video and the bytes are none the cleaner knows. mismatch: the bytes are an image
       * and `type` names a video, or the other way round.
       */
      code: "heif" | "unsupported" | "unparseable" | "mismatch";
      /** One plain sentence for a person or a model, with the fix. */
      reason: string;
    };

/**
 * `type` is the expected MIME type: the path's type (`assetContentType`) for agent files, the sniffed type for
 * people's files. Deterministic: the same input always gives the same bytes, so a repeated upload stores the same
 * object. Never stores raw: a refusal is the only way out for media it cannot clean.
 */
export type MediaCleaner = (bytes: Uint8Array, type: string) => CleanResult;

type Kind = "image" | "video" | "other";

const FORMATS: Readonly<Record<MediaFormat, { name: string; kind: "image" | "video" }>> = {
  jpeg: { name: "JPEG", kind: "image" },
  png: { name: "PNG", kind: "image" },
  webp: { name: "WebP", kind: "image" },
  gif: { name: "GIF", kind: "image" },
  bmp: { name: "BMP", kind: "image" },
  ico: { name: "ICO", kind: "image" },
  avif: { name: "AVIF", kind: "image" },
  heif: { name: "HEIC", kind: "image" },
  tiff: { name: "TIFF", kind: "image" },
  jxl: { name: "JPEG XL", kind: "image" },
  mp4: { name: "MP4", kind: "video" },
  mov: { name: "MOV", kind: "video" },
  "3gp": { name: "3GP", kind: "video" },
  m4v: { name: "M4V", kind: "video" },
  webm: { name: "WebM", kind: "video" },
};

/**
 * True when a body must be buffered for `cleanMedia`: its first bytes (64, or fewer for a shorter file) have the
 * magic of an image or video format, or `type` names an image (not SVG) or a video. When it is false,
 * `cleanMedia` would return the bytes unchanged with `format: null`, so the body may stream straight to storage.
 */
export function needsCleaning(head: Uint8Array, type: string): boolean {
  if (typeKind(type) !== "other") return true;
  const found = sniff(head);
  return found !== null && found !== "audio";
}

export function cleanMedia(bytes: Uint8Array, type: string): CleanResult {
  try {
    return clean(bytes, type);
  } catch {
    // Every read is bounds-checked; a throw here is a parser bug, and a bug must refuse, never store raw.
    return refuse(
      "unparseable",
      "The file could not be checked, so it was not stored; export it again and upload the new file.",
    );
  }
}

function clean(bytes: Uint8Array, type: string): CleanResult {
  const kind = typeKind(type);
  let found: Sniffed = sniff(bytes);
  // An audio-only MP4 under a video path is still an MP4 to clean; under any other type it is audio, kept as is.
  if (found === "audio" && kind === "video") found = "mp4";
  // An `ftyp` file with brands we do not know (a camera's own, say) may hold a movie header with a location. Under
  // a video path or a path that names no media (`.m4a`, `.bin`) it is walked like an MP4 and refused when it has
  // none, so the shell's two upload routes and inline base64 all treat it the same; under an image path it is
  // refused.
  if (found === "isobmff" && kind !== "image") {
    const out = cleanIsobmff(bytes, "moov");
    if (out === null) {
      return refuse(
        "unparseable",
        "The file is an MP4-family file the server cannot check, so it was not stored; convert it to MP4 and " +
          "upload that.",
      );
    }
    if (out.bytes === bytes || sameBytes(out.bytes, bytes)) return { ok: true, bytes, format: "mp4", removed: [] };
    return { ok: true, bytes: out.bytes, format: "mp4", removed: out.removed };
  }
  if (found === null || found === "audio" || found === "isobmff") {
    if (kind === "other") return { ok: true, bytes, format: null, removed: [] };
    return refuse("unparseable", unknownReason(kind));
  }
  if (found === "heif") {
    return refuse(
      "heif",
      "HEIC and HEIF photos do not show in Chrome; convert the photo to JPEG at full size and upload that.",
    );
  }
  if (found === "tiff" || found === "jxl") {
    const what = found === "tiff" ? "TIFF and camera raw images" : "JPEG XL images";
    return refuse(
      "unsupported",
      `${what} are not accepted; convert the image to JPEG or PNG at full size and upload that.`,
    );
  }
  const format = FORMATS[found];
  if (kind !== "other" && kind !== format.kind) {
    const is = format.kind === "image" ? "an image" : "a video";
    const names = kind === "image" ? "an image" : "a video";
    return refuse(
      "mismatch",
      `The file is ${is} (${format.name}) but its path names ${names}; use a path with the right extension.`,
    );
  }
  const out = run(found, bytes);
  if (out === null) {
    return refuse(
      "unparseable",
      `The ${format.name} file is damaged or has a structure the server cannot check, so it was not stored; ` +
        "export it again and upload the new file.",
    );
  }
  // A file cleaned before (a repeated upload) comes out byte for byte the same: report nothing removed.
  if (out.bytes === bytes || sameBytes(out.bytes, bytes)) return { ok: true, bytes, format: found, removed: [] };
  return { ok: true, bytes: out.bytes, format: found, removed: out.removed };
}

function run(format: MediaFormat, bytes: Uint8Array): Cleaned | null {
  switch (format) {
    case "jpeg":
      return cleanJpeg(bytes);
    case "png":
      return cleanPng(bytes);
    case "webp":
      return cleanWebp(bytes);
    case "gif":
      return cleanGif(bytes);
    case "bmp":
      return checkBmp(bytes);
    case "ico":
      return cleanIco(bytes);
    case "avif":
      // An AVIF still has item `meta`; an image sequence (`avis`) may have only `moov`.
      return cleanIsobmff(bytes, "either");
    case "mp4":
    case "mov":
    case "3gp":
    case "m4v":
      return cleanIsobmff(bytes, "moov");
    case "webm":
      return cleanWebm(bytes);
    case "heif":
    case "tiff":
    case "jxl":
      return null;
  }
}

function typeKind(type: string): Kind {
  const t = (type.split(";")[0] ?? "").trim().toLowerCase();
  if (t === "image/svg+xml") return "other";
  if (t.startsWith("image/")) return "image";
  if (t.startsWith("video/")) return "video";
  return "other";
}

function unknownReason(kind: Kind): string {
  return kind === "image"
    ? "The file is not an image format the server can check (JPEG, PNG, WebP, GIF, AVIF, BMP or ICO); " +
        "convert it to JPEG or PNG and upload that."
    : "The file is not a video format the server can check (MP4, MOV, 3GP, M4V or WebM); convert it to MP4 and " +
        "upload that.";
}

function refuse(code: "heif" | "unsupported" | "unparseable" | "mismatch", reason: string): CleanResult {
  return { ok: false, code, reason };
}
