// The names of a card's files: an agent file's path (ARCHITECTURE 3.3), which the Worker checks at publish and on the
// content host and the shell and rt check for a link to another file of the card (9.12), and a person's upload's file
// name on the wire (9.5), which the shell sends and the Worker cleans again. Pure string code: no DOM, no Workers
// APIs, so both import it. It imports nothing, so esbuild inlines its numbers into every bundle.

/**
 * The relative path of an agent file: 1 to `ASSET_PATH_MAX` chars, segments of `[A-Za-z0-9._-]+` that are not `.` or
 * `..`, and a first segment that does not start with `_` (reserved for `_f/` and future routes).
 */
export const ASSET_PATH_RE = /^(?!_)(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+)*$/;
export const ASSET_PATH_MAX = 256;

/**
 * The upload body is the raw file; its name rides in this header, percent-encoded (headers are bytes, names are
 * Unicode). The client's Content-Type is ignored: the Worker decides the type from the bytes.
 */
export const FILE_NAME_HEADER = "X-File-Name";

/** Longest stored file name, in UTF-16 code units after cleaning. */
export const FILE_NAME_MAX = 200;

/** Header value for a file name. */
export function encodeFileName(name: string): string {
  return encodeURIComponent(cleanFileName(name));
}

/** A safe display name from an untrusted header value: no controls or slashes, bounded, never empty. */
export function decodeFileName(header: string | null): string {
  if (header === null || header.length > FILE_NAME_MAX * 12) return "file";
  let text: string;
  try {
    text = decodeURIComponent(header);
  } catch {
    return "file";
  }
  return cleanFileName(text);
}

function cleanFileName(name: string): string {
  // Control and bidi-override characters can disguise an extension in a listing; slashes look like paths.
  let out = name
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069/\\]/g, "")
    .trim();
  if (out.length > FILE_NAME_MAX) out = out.slice(0, FILE_NAME_MAX).replace(/[\ud800-\udbff]$/, "");
  return out === "" ? "file" : out;
}
