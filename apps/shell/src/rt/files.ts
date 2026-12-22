// `kartka.use("files")` (page-api.ts FileStore). Photos from phones are large, so images are shrunk here to
// IMAGE_MAX_PX on the longest side and re-encoded as WebP before they cross the bridge (ARCHITECTURE 9.5).

import { FILE_MAX_BYTES, IMAGE_MAX_PX } from "@kartka/proto/data";
import { isFileId } from "@kartka/proto/ids";
import type { Page } from "@kartka/proto";
import { frameBase } from "./base.ts";
import type { Bridge } from "./bridge.ts";
import { KartkaError } from "./errors.ts";

// GIF (animation) and SVG (vector) are left alone; HEIC/HEIF only work where the browser can decode them.
const COMPRESSIBLE: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
const QUALITY = 0.85;
const EXT: Readonly<Record<string, string>> = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" };

type Drawable = { width: number; height: number; close(): void };
type Ctx2d = { drawImage(img: Drawable, x: number, y: number, w: number, h: number): void };

/** Encodes `img` at w x h as `type`; null when the browser cannot produce that type. */
async function encode(img: Drawable, w: number, h: number, type: string): Promise<Blob | null> {
  let out: Blob | null = null;
  if (typeof OffscreenCanvas === "function") {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext("2d") as Ctx2d | null;
    if (ctx !== null) {
      ctx.drawImage(img, 0, 0, w, h);
      out = await c.convertToBlob({ type, quality: QUALITY });
    }
  }
  if (out === null) {
    // Older Safari: no OffscreenCanvas 2D context.
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d") as Ctx2d | null;
    if (ctx === null) return null;
    ctx.drawImage(img, 0, 0, w, h);
    out = await new Promise<Blob | null>((r) => c.toBlob(r, type, QUALITY));
  }
  // Encoders fall back to PNG for types they lack (Safari has no WebP encoder).
  return out !== null && out.type === type ? out : null;
}

/** The blob to upload: a smaller re-encoding of an image, or `blob` itself. */
export async function shrink(blob: Blob): Promise<Blob> {
  if (!COMPRESSIBLE.has(blob.type) || typeof createImageBitmap !== "function") return blob;
  let img: Drawable;
  try {
    img = await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    return blob; // not decodable here (HEIC outside Safari, a broken file): send as is
  }
  try {
    const scale = Math.min(1, IMAGE_MAX_PX / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    // Without WebP: JPEG for photos, PNG where the source may be transparent.
    const fallback = blob.type === "image/png" || blob.type === "image/webp" ? "image/png" : "image/jpeg";
    const out = (await encode(img, w, h, "image/webp")) ?? (await encode(img, w, h, fallback));
    if (out === null) return blob;
    // At full size a re-encode only pays if it is smaller; HEIC must be converted to be viewable at all.
    const mustConvert = blob.type === "image/heic" || blob.type === "image/heif";
    return scale < 1 || mustConvert || out.size < blob.size ? out : blob;
  } catch {
    return blob;
  } finally {
    img.close();
  }
}

function rename(name: string, type: string): string {
  const ext = EXT[type];
  if (ext === undefined) return name;
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name}.${ext}`;
}

/** The token in the base is signed for its rev, so a file URL keeps both (4.3). */
function fileUrl(bridge: Bridge, id: string): string {
  if (!isFileId(id)) throw new TypeError(`kartka: invalid file id: ${String(id)}`);
  const base = frameBase(bridge.base);
  return base === null ? `_f/${id}` : `${base}/_f/${id}`;
}

export function createFiles(bridge: Bridge): Page.FileStore {
  return Object.freeze({
    async upload(blob: Blob, options?: { name?: string }): Promise<Page.UploadedFile> {
      if (!(blob instanceof Blob)) throw new KartkaError("invalid", "upload needs a Blob or File");
      const original = options?.name ?? (blob as Partial<File>).name ?? "file";
      const out = await shrink(blob);
      if (out.size > FILE_MAX_BYTES) throw new KartkaError("too_large", "files are limited to 25 MB");
      const name = out === blob ? original : rename(original, out.type);
      const r = await bridge.call("files.upload", { blob: out, name, type: out.type });
      return { id: r.id, url: fileUrl(bridge, r.id) };
    },
    url: (id: string) => fileUrl(bridge, id),
  });
}
