// The kinds tables of the route goldens (P0.3) keyed by the people routes they drive (U2's row-key check): each
// request a table sends once per token kind (world.ts kinds), in its recorded order, names the row of ROUTES
// (src/routes/people/table.ts) that serves it, or null for the share URL's browser shell, which no row serves (no MAC,
// no DO). The drivers (people-data, people-page, sockets-uploads) send exactly these; rows.test.ts checks that the rows
// named here are ROUTES' keys, no row missing and none extra, and that the stored files hold exactly these requests.
// The expected bytes are only ever the stored files.

import type { ROUTES } from "../../src/routes/people/table.ts";
import { BOT, CURL, MARKDOWN, NAVIGATE } from "./harness.ts";

type Row = keyof typeof ROUTES;

/** A request of a path route: `/<id>/<token>/<path>`. */
export type PathRecipe = {
  readonly row: Row | null;
  readonly name: string;
  readonly path: string;
  readonly method?: string;
  readonly headers: Readonly<Record<string, string>>;
};

/** A request of a header route (/ws, /api): the driver builds it; `file` is the upload's name. */
type HeaderRecipe = { readonly row: Row; readonly name: string; readonly file?: "note.txt" | "photo.png" };

/** Each kinds table's requests, by its stored file's name. */
type Tables = {
  readonly "people-data.data-json.kinds": readonly PathRecipe[];
  readonly "people-data.index-md.kinds": readonly PathRecipe[];
  readonly "people-page.kinds": readonly PathRecipe[];
  readonly "sockets-uploads.ws.kinds": readonly HeaderRecipe[];
  readonly "sockets-uploads.api.kinds": readonly HeaderRecipe[];
};

export const KINDS_TABLES: Tables = {
  "people-data.data-json.kinds": [
    { row: "data_json", name: "data.json GET", path: "data.json", headers: CURL },
    { row: "data_json", name: "data.json HEAD", path: "data.json", method: "HEAD", headers: CURL },
    { row: "data_json", name: "data.json GET ?since=x (bad query)", path: "data.json?since=x", headers: CURL },
  ],
  "people-data.index-md.kinds": [
    { row: "index_md", name: "index.md GET", path: "index.md", headers: MARKDOWN },
    { row: "index_md", name: "index.md HEAD", path: "index.md", method: "HEAD", headers: MARKDOWN },
    { row: "index_md", name: "index.md GET ?part=x (bad query)", path: "index.md?part=x", headers: MARKDOWN },
  ],
  "people-page.kinds": [
    { row: null, name: "browser GET", path: "", headers: NAVIGATE },
    { row: null, name: "browser HEAD", path: "", method: "HEAD", headers: NAVIGATE },
    { row: "title", name: "bot GET (title)", path: "", headers: BOT },
    { row: "title", name: "bot HEAD (title)", path: "", method: "HEAD", headers: BOT },
    { row: "share_view", name: "agent GET (markdown)", path: "", headers: MARKDOWN },
    { row: "share_view", name: "agent HEAD (plain)", path: "", method: "HEAD", headers: CURL },
  ],
  "sockets-uploads.ws.kinds": [{ row: "ws", name: "ws" }],
  "sockets-uploads.api.kinds": [
    { row: "api", name: "upload note.txt", file: "note.txt" },
    { row: "api", name: "upload photo.png", file: "photo.png" },
  ],
};

export type KindsTable = keyof Tables;

/** The request of `table` named `name`, for a driver that sends it on its own. */
export function recipe<T extends KindsTable>(table: T, name: string): Tables[T][number] {
  const r = (KINDS_TABLES[table] as readonly Tables[T][number][]).find((x) => x.name === name);
  if (r === undefined) throw new Error(`${table}: no request ${name}`);
  return r;
}
