// FROZEN: packages/proto/src/files.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// A person's upload's file name on the wire (ARCHITECTURE 9.5): the shell sends it, the Worker cleans it again. Pure
// string code: no DOM, no Workers APIs, so both import it.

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
  let out = name.normalize("NFC").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069/\\]/g, "").trim();
  if (out.length > FILE_NAME_MAX) out = out.slice(0, FILE_NAME_MAX).replace(/[\ud800-\udbff]$/, "");
  return out === "" ? "file" : out;
}
