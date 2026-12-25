// Support for the storage-compat goldens (CODEMAP 8): deterministic randomness, a dump of a Durable
// Object's whole storage, a seed that writes such a dump back raw (frozen DDL, then the rows), a socket client and a
// poll. Only frozen surfaces are touched: RPC methods, raw SQL, sockets, R2 and the cloudflare:test helpers. No
// private field of the DO classes is read, so a rewrite that keeps behaviour keeps these tests green.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { ServerMessage } from "@kartka/proto/ws";
import { vi } from "vitest";
import { CLAIMS_HEADER, DO_WS_URL, UPGRADE_META_HEADER } from "../../src/contracts/forward.ts";
import { goldenView } from "../migrate/landed.ts";

// ---------------------------------------------------------------------------------------------------------
// Randomness: every id the code mints (mid, linkId, upload secret, socket sid) comes from a PRNG seeded per step, so
// one step's ids do not depend on how many random bytes earlier steps took.

let state = 0;

function next(): number {
  // mulberry32
  state = (state + 0x6d2b79f5) | 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Seeds the PRNG from a label (FNV-1a). */
export function reseed(label: string): void {
  let h = 0x811c9dc5;
  for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 0x01000193);
  state = h | 0;
}

/** Routes crypto.getRandomValues and crypto.randomUUID through the PRNG; the DOs run in this isolate too. */
export function installRandom(): void {
  reseed("start");
  vi.spyOn(crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    if (array === null) return array;
    const u8 = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    for (let i = 0; i < u8.length; i++) u8[i] = Math.floor(next() * 256);
    return array;
  });
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
    const hex = Array.from({ length: 32 }, () => Math.floor(next() * 16).toString(16)).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}` as `${string}-${string}-${string}-${string}-${string}`;
  });
}

// ---------------------------------------------------------------------------------------------------------
// Storage dumps

/** A cell as SQLite holds it: plain when JSON tells its type (text, integer, null), else `{ $type, v }`. */
type Cell = string | number | null | { $type: string; v: unknown };
type Row = Record<string, Cell>;

/** A Durable Object's whole storage: the DDL of every user table and index, every row, the alarm, the KV keys. */
export type StorageDump = {
  schema: { type: string; name: string; tbl_name: string; sql: string | null }[];
  tables: Record<string, Row[]>;
  alarm: number | null;
  kv: string[];
};

const USER = "name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";

function cell(value: SqlStorageValue, type: string): Cell {
  if (type === "null" && value === null) return null;
  if (type === "text" && typeof value === "string") return value;
  if (type === "integer" && typeof value === "number" && Number.isSafeInteger(value)) return value;
  return { $type: type, v: value instanceof ArrayBuffer ? [...new Uint8Array(value)] : value };
}

/** Reads every user table in primary-key order (every table's first column is its key). */
async function dumpStorage(storage: DurableObjectStorage): Promise<StorageDump> {
  const sql = storage.sql;
  const schema = sql
    .exec<{ type: string; name: string; tbl_name: string; sql: string | null }>(
      `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE ${USER} ORDER BY type DESC, name`,
    )
    .toArray();
  const tables: Record<string, Row[]> = {};
  for (const t of schema) {
    if (t.type !== "table") continue;
    const cols = sql.exec(`SELECT * FROM "${t.name}" LIMIT 0`).columnNames;
    const typed = cols.map((c, i) => `typeof("${c}") AS "t${i}"`).join(", ");
    const rows = sql.exec(`SELECT *, ${typed} FROM "${t.name}" ORDER BY 1`).toArray();
    tables[t.name] = rows.map((r) =>
      Object.fromEntries(cols.map((c, i) => [c, cell(r[c] as SqlStorageValue, String(r[`t${i}`]))])),
    );
  }
  const kv = [...(await storage.list()).keys()];
  return { schema, tables, alarm: await storage.getAlarm(), kv };
}

/** The DO's storage as it is. */
export async function dumpOf(stub: DurableObjectStub): Promise<StorageDump> {
  return runInDurableObject(stub, (_i, st: DurableObjectState) => dumpStorage(st.storage));
}

/**
 * The DO's storage as the goldens' release holds the same rows (test/migrate/landed.ts): what the storage compat
 * files compare. A migration that src holds is seen through its exact undo, so the goldens never change with it.
 */
export async function goldenDumpOf(stub: DurableObjectStub): Promise<StorageDump> {
  return goldenView(await dumpOf(stub));
}

function value(c: Cell): SqlStorageValue {
  if (c === null || typeof c !== "object") return c;
  return c.v as SqlStorageValue;
}

/**
 * Makes the DO's storage exactly `dump`: drops what the constructor's migration made, runs the frozen DDL, inserts the
 * rows raw and arms the alarm; then evicts the instance, so the next call wakes the current code on these rows alone.
 */
export async function seedStorage(stub: DurableObjectStub, dump: StorageDump): Promise<void> {
  await runInDurableObject(stub, async (_i, st: DurableObjectState) => {
    const sql = st.storage.sql;
    const made = sql
      .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${USER}`)
      .toArray();
    if (made.some((t) => t.name === "meta") && sql.exec("SELECT 1 FROM meta WHERE k = 'id'").toArray().length > 0) {
      throw new Error("seed: this DO already holds an artifact");
    }
    for (const t of made) sql.exec(`DROP TABLE "${t.name}"`);
    for (const s of dump.schema) if (s.sql !== null) sql.exec(s.sql);
    for (const [name, rows] of Object.entries(dump.tables)) {
      for (const r of rows) {
        const cols = Object.keys(r);
        sql.exec(
          `INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          ...cols.map((c) => value(r[c] ?? null)),
        );
      }
    }
    if (dump.alarm !== null) await st.storage.setAlarm(dump.alarm);
    else await st.storage.deleteAlarm();
  });
  await evictDurableObject(stub);
}

// ---------------------------------------------------------------------------------------------------------
// Sockets

/** A WebSocket client of the Artifact DO, as artifact.test.ts uses it. */
export class Client {
  readonly ws: WebSocket;
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: ((m: ServerMessage) => void)[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(res: Response) {
    const ws = res.webSocket;
    if (!ws) throw new Error(`no websocket (status ${res.status})`);
    this.ws = ws;
    ws.accept();
    ws.addEventListener("message", (e) => {
      if (e.data === "pong") return;
      const m = JSON.parse(e.data as string) as ServerMessage;
      const w = this.waiters.shift();
      if (w) w(m);
      else this.queue.push(m);
    });
    this.closed = new Promise((resolve) =>
      ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })),
    );
  }

  send(m: unknown): void {
    this.ws.send(typeof m === "string" ? m : JSON.stringify(m));
  }

  next(ms = 3000): Promise<ServerMessage> {
    const m = this.queue.shift();
    if (m) return Promise.resolve(m);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no message")), ms);
      this.waiters.push((x) => {
        clearTimeout(timer);
        resolve(x);
      });
    });
  }

  /** Messages that came without being awaited, after pending deliveries landed. */
  async idle(ms = 50): Promise<ServerMessage[]> {
    await new Promise((r) => setTimeout(r, ms));
    return this.queue.splice(0);
  }

  close(): void {
    try {
      this.ws.close(1000, "done");
    } catch {
      // already closed
    }
  }
}

/** The upgrade request the shell host's /ws route builds (contracts/forward.ts). */
export function upgrade(claims: unknown, country = "FR"): Request {
  return new Request(DO_WS_URL, {
    headers: {
      Upgrade: "websocket",
      [CLAIMS_HEADER]: JSON.stringify(claims),
      [UPGRADE_META_HEADER]: JSON.stringify({ country }),
    },
  });
}

/** `ct` and `ctExp` of welcome and reload come from the real clock (mintContentToken): masked, shape checked. */
export function maskTokens(m: unknown): unknown {
  if (m === null || typeof m !== "object") return m;
  const o = { ...(m as Record<string, unknown>) };
  if (typeof o["ct"] === "string")
    o["ct"] = /^\d{10}\.[A-Za-z0-9_-]{22}$/.test(o["ct"]) ? "<content token>" : `<bad ct ${o["ct"]}>`;
  if (typeof o["ctExp"] === "number") o["ctExp"] = "<ms>";
  if (o["t"] === "ct" && typeof o["exp"] === "number") o["exp"] = "<ms>";
  return o;
}

// ---------------------------------------------------------------------------------------------------------

/** Polls `read` until `done` holds for its value (background Space calls, close handlers). */
export async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
