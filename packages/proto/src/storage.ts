// A page's Web Storage (decision 124, item B24; ARCHITECTURE 6, 9.7): `localStorage` and `sessionStorage` work in a
// page as in a browser. Each is one area of string items per page, which the shell keeps (by link this device's
// localStorage and this tab's sessionStorage, in chat the card's memory) and rt copies into the frame (rt/storage.ts).
// What crosses between them: the frame's window.name mirror of both areas, the changes of one turn of page code
// (`storage.set`), the changes the page has not seen (`storage.changed`), and the cap.

/** An area, named as its window property without "Storage". */
export type StorageArea = "local" | "session";

/** One area's items. */
export type StorageItems = Record<string, string>;

/** Changes to one area: each key set to its string, or removed by `null`. */
export type StorageChanges = Record<string, string | null>;

/** Cap on one area of one page: the UTF-8 bytes of its items' JSON. Past it a `setItem` throws QuotaExceededError. */
export const STORAGE_MAX_BYTES = 65_536;

/**
 * A frame's window.name: this prefix, its page's id and `:`, then the JSON of {local, session}, the page's two areas.
 * The shell names every frame so when it mounts it, and rt keeps the name current, so a script that reads storage
 * while the page parses finds its items before the bridge can answer. The name is the page's own data, and rt reads
 * only the name of the page it runs (the frame's address says which). Before B24 the mirror was `kartka-local:<id>:`
 * and another map: neither rt reads the other's.
 */
export const STORAGE_NAME_PREFIX = "kartka-storage:";
