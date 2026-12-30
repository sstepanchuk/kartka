// U2's row-key check (U2, CODEMAP 1): the kinds drivers walk ROUTES (rows.ts), and the keys they walk
// equal the recorded ones. Every row of ROUTES has requests in a kinds table and every request names a row (or the
// browser's shell); the stored kinds files hold exactly those requests, each for the same token kinds, in the order the
// drivers send them; and the kinds cover every proof a people route takes. Only the stored files are read here: the
// expected bytes never come from the code under test.

import { describe, expect, it } from "vitest";
import { ROUTES, rowsAt } from "../../src/routes/people/table.ts";
import type { PeopleProof } from "../../src/routes/people/table.ts";
import { KINDS_TABLES, type KindsTable } from "./rows.ts";
import { guardConsole } from "../support/console-guard.ts";

guardConsole();

const GOLDENS = import.meta.glob("./golden/*.txt", { query: "?raw", import: "default", eager: true });

const SEP = " · ";

/** The case titles of a stored golden file, in order. */
function titles(table: string): string[] {
  const text = GOLDENS[`./golden/${table}.txt`];
  if (text === undefined) throw new Error(`no golden ${table}`);
  return [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1] ?? "");
}

/** The rows that the kinds tables drive, each once, sorted. */
function drivenRows(tables: Readonly<Record<string, readonly { readonly row: string | null }[]>>): string[] {
  const rows = new Set<string>();
  for (const recipes of Object.values(tables)) for (const r of recipes) if (r.row !== null) rows.add(r.row);
  return [...rows].sort();
}

/**
 * The stored titles of `table` split into its kinds (the same list for every request) and its requests (each in the
 * order sent per kind); throws when the file is not requests × kinds.
 */
function grid(table: string): { requests: string[]; kinds: string[] } {
  const all = titles(table);
  const kinds: string[] = [];
  const requests: string[] = [];
  for (const t of all) {
    const at = t.indexOf(SEP);
    if (at < 0) throw new Error(`${table}: ${t} is no <request> · <kind>`);
    const [request, kind] = [t.slice(0, at), t.slice(at + SEP.length)];
    if (!kinds.includes(kind)) kinds.push(kind);
    if (kinds.length === 1) requests.push(request);
  }
  const want = kinds.flatMap((k) => requests.map((r) => `${r}${SEP}${k}`));
  if (JSON.stringify(want) !== JSON.stringify(all))
    throw new Error(`${table}: the cases are not each request × each kind, in order`);
  return { requests, kinds };
}

/** The proof a world.ts kind presents, by its name; null: no proof (a content token, no shape, a forged one). */
function proofOf(kind: string): PeopleProof | null {
  const name = kind.replace(/^(bad|refused): /, "");
  if (name.startsWith("link") || name.startsWith("B's link")) return "link";
  if (name.startsWith("follow")) return "follow";
  if (name.startsWith("owner")) return "owner";
  if (name.startsWith("view session")) return "view";
  return null;
}

describe("the kinds drivers walk ROUTES (U2)", () => {
  it("every row of ROUTES is driven, and every driven row is one: no row missing, none extra", () => {
    expect(drivenRows(KINDS_TABLES)).toEqual(Object.keys(ROUTES).sort());
  });

  it("the stored kinds files hold exactly the drivers' requests, each for every token kind", () => {
    const kindsOf = new Map<string, string[]>();
    for (const table of Object.keys(KINDS_TABLES) as KindsTable[]) {
      const { requests, kinds } = grid(table);
      expect(requests, table).toEqual(KINDS_TABLES[table].map((r) => r.name));
      kindsOf.set(table, kinds);
    }
    // The path routes take the same 28 kinds; the header routes two view sessions more (sockets-uploads.test.ts).
    const path = kindsOf.get("people-data.data-json.kinds");
    for (const t of ["people-data.index-md.kinds", "people-page.kinds"]) expect(kindsOf.get(t), t).toEqual(path);
    expect(kindsOf.get("sockets-uploads.api.kinds")).toEqual(kindsOf.get("sockets-uploads.ws.kinds"));
    expect(kindsOf.get("sockets-uploads.ws.kinds")?.slice(0, path?.length)).toEqual(path);
  });

  it("the kinds present every proof that a row takes, and tokens of no proof", () => {
    for (const table of Object.keys(KINDS_TABLES) as KindsTable[]) {
      const shown = new Set(grid(table).kinds.map(proofOf));
      for (const r of KINDS_TABLES[table]) {
        if (r.row === null) continue;
        for (const p of Object.keys(ROUTES[r.row].proofs))
          expect(shown.has(p as PeopleProof), `${table} ${r.name}: ${p}`).toBe(true);
      }
      expect(shown.has(null), table).toBe(true);
    }
  });

  it("each row sits where its match says: one row a path, two for the share URL, none for any other path", () => {
    const at = (path: string) => rowsAt(path.split("/").slice(1));
    const id = "abc123def456";
    const token = "AbCdEfGh.AAAAAAAAAAAAAAAAAAAAAA";
    expect(at(`/${id}/${token}/data.json`)).toEqual(["data_json"]);
    expect(at(`/${id}/${token}/index.md`)).toEqual(["index_md"]);
    // The share URL, with or without its last slash: the negotiation picks one (share_view first, the backstop's).
    expect(at(`/${id}/${token}/`)).toEqual(["share_view", "title"]);
    expect(at(`/${id}/${token}`)).toEqual(["share_view", "title"]);
    // The share URL at a place (decision 128): the same rows.
    expect(at(`/${id}/${token}/x.txt`)).toEqual(["share_view", "title"]);
    expect(at(`/${id}/${token}/answers/week-2`)).toEqual(["share_view", "title"]);
    // A broken or cut token, with a place or not: the share URL, whose answer is the dead link.
    for (const bad of ["AbCdEfGh.AAAA", "x.AAAAAAAAAAAAAAAAAAAA", `zzzzzzzzzzzz~AbCdEfGh.AA`])
      for (const p of [`/${id}/${bad}/`, `/${id}/${bad}/x`, `/${id}/${bad}/answers/week-2`])
        expect(at(p), p).toEqual(["share_view", "title"]);
    // A content token in a longer path stays no page.
    expect(at(`/${id}/1700000000.AAAAAAAAAAAAAAAAAAAAAA/x`)).toEqual([]);
    expect(at(`/ws/${id}`)).toEqual(["ws"]);
    expect(at(`/api/${id}/files`)).toEqual(["api"]);
    // A bad id still reaches its row by the fixed words, which answers bad_id itself.
    expect(at(`/NOTANID/${token}/data.json`)).toEqual(["data_json"]);
    for (const p of [
      "/",
      "/shell.js",
      `/up/${token}`,
      `/open/${id}`,
      "/mcp",
      `/${id}`,
      `/slug-${id}/answers`,
      `/api/${id}`,
      `/ws/${id}/`,
    ]) {
      expect(at(p), p).toEqual([]);
    }
    // Each row reads its card id and token where its carrier is: the path's, or the header's.
    const h = new Headers({ "Sec-WebSocket-Protocol": `kartka.v1, ${token}`, Authorization: `Bearer ${token}` });
    for (const [name, path] of [
      ["data_json", `/${id}/${token}/data.json`],
      ["ws", `/ws/${id}`],
      ["api", `/api/${id}/files`],
    ] as const) {
      expect(ROUTES[name].match.read(path.split("/").slice(1), h), name).toEqual({ id, token });
    }
    expect(ROUTES.ws.match.read(["ws", id], new Headers()).token).toBeNull();
  });

  it("the check bites: a row of ROUTES that no table drives, a table gone, a request renamed", () => {
    const keys = Object.keys(ROUTES).sort();
    expect(drivenRows(KINDS_TABLES)).not.toEqual([...keys, "dummy_row"].sort());
    expect(drivenRows({ ...KINDS_TABLES, "sockets-uploads.ws.kinds": [] })).not.toEqual(keys);
    const renamed = KINDS_TABLES["people-page.kinds"].map((r) => (r.name === "bot GET (title)" ? "bot GET" : r.name));
    expect(grid("people-page.kinds").requests).not.toEqual(renamed);
  });
});
