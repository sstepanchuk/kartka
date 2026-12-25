// Route goldens (P0.3): `GET /ws/<id>` (the token in the subprotocol), `POST /api/<id>/files` (a person's upload,
// the token in `Authorization: Bearer`) and `PUT /up/<token>` (an agent's staged upload), for every token kind and
// every refusal: status, headers, body or socket messages, DO calls (the FORWARD upgrade request in full), slots
// and R2 writes.

import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { encodeFileName, FILE_NAME_HEADER } from "@kartka/proto/files";
import { beforeAll, describe, expect, it } from "vitest";
import { spaceStub } from "../../src/contracts/stubs.ts";
import { UPLOAD_TOKEN_TTL_MS } from "../../src/contracts/space-rpc.ts";
import { formatUploadToken, uploadKeyOf } from "../../src/lib/upload-token.ts";
import {
  advance,
  brokenKeys,
  env,
  expectCaseBites,
  freezeClock,
  GOLDEN_WRITE,
  makeRig,
  noOrphans,
  req,
  Scrub,
  send,
  Table,
  type Rig,
  type Sent,
} from "./harness.ts";
import { AUTHOR, Ids, viewToken } from "./seed.ts";
import { KINDS_TABLES } from "./rows.ts";
import { kinds, makeWorld, type Kind, type World } from "./world.ts";
import { guardConsole } from "../support/console-guard.ts";

guardConsole();

freezeClock();
noOrphans("sockets-uploads.");

let rig: Rig;
let w: World;

beforeAll(async () => {
  const scrub = new Scrub();
  rig = makeRig(scrub);
  w = await makeWorld(new Ids("su"), scrub);
});

/** 1x1 PNG (scripts/smoke/smoke.ts): a whole image, so the media cleaner takes it. */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);
/** A PNG signature and nothing a cleaner can read. */
const BROKEN_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
const enc = new TextEncoder();

/** Session tokens of a data link: the chat viewer's for a link that may write. */
async function moreKinds(): Promise<Kind[]> {
  const vd = await viewToken(w.a, w.scrub, { kind: "link", linkId: w.links.data.id }, "session:data");
  const old = await viewToken(w.a, w.scrub, { kind: "link", linkId: w.links.data.id }, "session:old", 11 * 60);
  return [
    { name: "view session (data link) on A", card: w.a, token: vd, bad: true, socket: true },
    { name: "bad: view session past its exp", card: w.a, token: old, bad: true },
  ];
}

function upgrade(id: string, protocol: string | null, extra: Record<string, string> = {}): Request {
  const headers: Record<string, string> = { Upgrade: "websocket", ...extra };
  if (protocol !== null) headers["Sec-WebSocket-Protocol"] = protocol;
  return req(`/ws/${id}`, { headers });
}

function upload(
  id: string,
  token: string | null,
  body: Uint8Array,
  name: string | null = "note.txt",
  extra: Record<string, string> = {},
): Request {
  const headers: Record<string, string> = { "Content-Length": String(body.byteLength), ...extra };
  if (token !== null) headers["Authorization"] = `Bearer ${token}`;
  if (name !== null) headers[FILE_NAME_HEADER] = encodeFileName(name);
  return req(`/api/${id}/files`, { method: "POST", headers, body });
}

describe("/ws", () => {
  it("every token kind", async () => {
    advance(61_000);
    const t = new Table(
      "sockets-uploads.ws.kinds",
      "GET /ws/<id> with `Sec-WebSocket-Protocol: kartka.v1, <token>` for every token kind; the client sends hello.",
    );
    for (const k of [...(await kinds(w)), ...(await moreKinds())]) {
      for (const r of KINDS_TABLES["sockets-uploads.ws.kinds"]) {
        const s = await send(rig, `${r.name} · ${k.name}`, upgrade(k.card.id, `kartka.v1, ${k.token}`));
        t.add(s.lines);
        if (k.bad && k.socket !== true) {
          expect(rig.rec.slots, `${k.name}: a bad token takes no slot`).toEqual([]);
          expect(rig.rec.do, `${k.name}: a bad token reaches no DO`).toEqual([]);
        }
      }
    }
    await t.check();
  });

  it("the handshake's refusals, limits and errors", async () => {
    advance(61_000);
    const t = new Table(
      "sockets-uploads.ws.edges",
      "/ws: the upgrade, the method, the id, the subprotocol, the follow limits and the error profiles.",
    );
    const { a, b } = w;
    const tok = w.links.data.token;
    t.add(
      (
        await send(
          rig,
          "no Upgrade header",
          req(`/ws/${a.id}`, { headers: { "Sec-WebSocket-Protocol": `kartka.v1, ${tok}` } }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "Upgrade: h2c",
          req(`/ws/${a.id}`, { headers: { Upgrade: "h2c", "Sec-WebSocket-Protocol": `kartka.v1, ${tok}` } }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "POST with Upgrade",
          req(`/ws/${a.id}`, {
            method: "POST",
            headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${tok}` },
          }),
        )
      ).lines,
    );
    t.add((await send(rig, "bad id", upgrade("NOT-AN-ID", `kartka.v1, ${tok}`))).lines);
    t.add(
      (await send(rig, "id of no card (link shape, MAC fails)", upgrade("rtsu99999999", `kartka.v1, ${tok}`))).lines,
    );
    for (const p of [null, "kartka.v1", `${tok}`, `kartka.v2, ${tok}`, `kartka.v1, ${tok}, x`, "kartka.v1, "]) {
      t.add((await send(rig, `subprotocol ${JSON.stringify(p)}`, upgrade(a.id, p))).lines);
    }
    t.add(
      (
        await send(
          rig,
          "/ws with no id",
          req("/ws/", { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${tok}` } }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "/ws/<id>/x",
          req(`/ws/${a.id}/x`, { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${tok}` } }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "a client X-Kartka-Claims never reaches the DO",
          upgrade(a.id, `kartka.v1, ${tok}`, {
            "X-Kartka-Claims": '{"kind":"owner"}',
            Cookie: "a=b",
            Authorization: "Bearer x",
          }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "cf country goes into the meta header",
          new Request(`https://kartka.example.com/ws/${a.id}`, {
            headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${tok}` },
            cf: { country: "UA" },
          } as RequestInit),
        )
      ).lines,
    );

    const rk = w.links.rate;
    rig.full.add("<A>:f:l:<A.rate#id>");
    t.add(
      (
        await send(
          rig,
          "follow: A's follow budget full in the binding (429)",
          upgrade(b.id, `kartka.v1, ${a.id}~${rk.token}`),
        )
      ).lines,
    );
    rig.full.clear();
    rig.failing.add(`${a.id}.vouch`);
    t.add(
      (await send(rig, "follow: A's vouch throws (502)", upgrade(b.id, `kartka.v1, ${a.id}~${w.links.view.token}`)))
        .lines,
    );
    rig.failing.clear();
    rig.failing.add(`${a.id}.fetch`);
    t.add((await send(rig, "link: A's DO throws on the upgrade (502)", upgrade(a.id, `kartka.v1, ${tok}`))).lines);
    rig.failing.clear();
    t.add(
      (await send(rig, "every HMAC throws (500)", upgrade(a.id, `kartka.v1, ${tok}`), { env: brokenKeys(rig) })).lines,
    );
    await t.check();
  });
});

describe("/api/<id>/files", () => {
  it("every token kind, a text file and a photo", async () => {
    advance(61_000);
    const t = new Table(
      "sockets-uploads.api.kinds",
      "POST /api/<id>/files with `Authorization: Bearer <token>` for every token kind: a 5-byte text file, then a PNG (the media path).",
    );
    for (const k of [...(await kinds(w)), ...(await moreKinds())]) {
      for (const r of KINDS_TABLES["sockets-uploads.api.kinds"]) {
        const body =
          r.file === "photo.png"
            ? upload(k.card.id, k.token, PNG, "photo.png")
            : upload(k.card.id, k.token, enc.encode("hello"));
        t.add((await send(rig, `${r.name} · ${k.name}`, body)).lines);
        if (k.bad && k.socket !== true) {
          expect(rig.rec.do, `${k.name}: a bad token reaches no DO`).toEqual([]);
          expect(rig.rec.r2, `${k.name}: a bad token writes nothing`).toEqual([]);
        }
      }
    }
    await t.check();
  });

  it("the framing, the preflight, the cleaner and errors", async () => {
    advance(61_000);
    const t = new Table(
      "sockets-uploads.api.edges",
      "/api: the preflight, methods, ids, the Authorization, the length checks, the cleaner, the DO and R2 failures, the 500.",
    );
    const { a, b } = w;
    const tok = w.links.data.token;
    const path = `/api/${a.id}/files`;
    const add = (s: Sent): void => t.add(s.lines);
    add(
      await send(
        rig,
        "OPTIONS preflight (no token check, no DO)",
        req(path, {
          method: "OPTIONS",
          headers: {
            Origin: "https://claude.ai",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization, x-file-name",
          },
        }),
      ),
    );
    for (const m of ["GET", "PUT", "DELETE"])
      add(await send(rig, `method ${m}`, req(path, { method: m, headers: { Authorization: `Bearer ${tok}` } })));
    add(await send(rig, "bad id", upload("NOT-AN-ID", tok, enc.encode("hello"))));
    add(await send(rig, "no Authorization", upload(a.id, null, enc.encode("hello"))));
    add(
      await send(
        rig,
        "Authorization not Bearer",
        upload(a.id, null, enc.encode("hello"), "note.txt", { Authorization: `Basic ${tok}` }),
      ),
    );
    add(
      await send(
        rig,
        "no Content-Length (a stream)",
        req(path, {
          method: "POST",
          headers: { Authorization: `Bearer ${tok}`, [FILE_NAME_HEADER]: encodeFileName("s.txt") },
          body: new Blob(["hello"]).stream(),
        }),
      ),
    );
    add(await send(rig, "Content-Length 0", upload(a.id, tok, new Uint8Array(0))));
    add(
      await send(
        rig,
        "Content-Length not digits (400)",
        upload(a.id, tok, enc.encode("hello"), "note.txt", { "Content-Length": "5.0" }),
      ),
    );
    add(
      await send(
        rig,
        "Content-Length over the file limit (413, no DO)",
        upload(a.id, tok, enc.encode("hello"), "note.txt", { "Content-Length": String(FILE_MAX_BYTES + 1) }),
      ),
    );
    add(
      await send(
        rig,
        "a body longer than its Content-Length (no DO)",
        upload(a.id, tok, enc.encode("hello"), "note.txt", { "Content-Length": "3" }),
      ),
    );
    add(
      await send(
        rig,
        "a body shorter than its Content-Length (no DO)",
        upload(a.id, tok, enc.encode("hello"), "note.txt", { "Content-Length": "9" }),
      ),
    );
    add(await send(rig, "no file name header", upload(a.id, tok, enc.encode("hello"), null)));
    add(
      await send(
        rig,
        "a file name with spaces and Cyrillic",
        upload(a.id, tok, enc.encode("hello"), "Мій файл (1).txt"),
      ),
    );
    add(await send(rig, "a cleaner refusal: a broken PNG (415)", upload(a.id, tok, BROKEN_PNG, "broken.png")));
    add(
      await send(rig, "follow: A.data through A on B (reach data)", upload(b.id, `${a.id}~${tok}`, PNG, "photo.png")),
    );
    rig.failing.add(`${a.id}.vouch`);
    add(await send(rig, "follow: A's vouch throws (502)", upload(b.id, `${a.id}~${tok}`, enc.encode("hello"))));
    rig.failing.clear();
    rig.failing.add(`${a.id}.recordFile`);
    add(await send(rig, "recordFile throws (502)", upload(a.id, tok, enc.encode("hello"))));
    rig.failing.clear();
    rig.failing.add(`${a.id}.canUpload`);
    add(await send(rig, "canUpload throws (502)", upload(a.id, tok, PNG, "photo.png")));
    rig.failing.clear();
    rig.failing.add("r2.put");
    add(await send(rig, "the R2 put fails: the row is forgotten (502)", upload(a.id, tok, PNG, "photo.png")));
    rig.failing.clear();
    rig.failing.add("r2.put.midway");
    const chunks = (n: number): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(enc.encode("x".repeat(100)));
          if (--n === 0) c.close();
        },
      });
    const streamed = {
      Authorization: `Bearer ${tok}`,
      "Content-Length": "300",
      [FILE_NAME_HEADER]: encodeFileName("notes.txt"),
    };
    add(
      await send(
        rig,
        "the R2 put fails while the body streams: the row is forgotten (502, item B27)",
        req(path, { method: "POST", headers: streamed, body: chunks(3) }),
      ),
    );
    rig.failing.clear();
    add(await send(rig, "every HMAC throws (500)", upload(a.id, tok, enc.encode("hello")), { env: brokenKeys(rig) }));
    await t.check();
  });
});

describe("/up/<token>", () => {
  it("an agent's staged upload: every answer", async () => {
    advance(61_000);
    const t = new Table(
      "sockets-uploads.up",
      "PUT /up/<space id>.<secret>: the token's checks, the length and sha256 checks, the cleaner, a replay and a conflict.",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const space = spaceStub(env.SPACE, AUTHOR);
    const spaceId = env.SPACE.idFromName(AUTHOR).toString();
    w.scrub.add(spaceId, "<space:author>");
    const sha = async (b: Uint8Array) =>
      [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))]
        .map((x) => x.toString(16).padStart(2, "0"))
        .join("");
    const text = enc.encode("hello agent");
    let n = 0;
    const declare = async (path: string, bytes: Uint8Array, type: string) => {
      const r = await space.uploadsCreate(
        [{ path, size: bytes.byteLength, sha256: await sha(bytes), type }],
        null,
        Date.now(),
      );
      if (!r.ok) throw new Error(r.error);
      const tk = r.tickets[0]!;
      n++;
      w.scrub.add(tk.secret, `<secret:${n}>`);
      w.scrub.add(tk.id, `<upload:${n}>`);
      const key = await uploadKeyOf(tk.secret);
      if (key === null) throw new Error("bad secret");
      w.scrub.add(key.tokenHash, `<secret:${n}#sha256>`);
      return `/up/${formatUploadToken(spaceId, tk.secret)}`;
    };
    const put = (path: string, body: Uint8Array | null, headers: Record<string, string> = {}, method = "PUT") =>
      req(path, {
        method,
        headers: { ...(body === null ? {} : { "Content-Length": String(body.byteLength) }), ...headers },
        body,
      });

    const u1 = await declare("notes/a.txt", text, "text/plain; charset=utf-8");
    for (const m of ["GET", "POST", "DELETE"]) add(await send(rig, `method ${m}`, put(u1, null, {}, m)));
    add(await send(rig, "no token", put("/up/", text)));
    add(await send(rig, "no dot", put("/up/abcdef", text)));
    add(
      await send(
        rig,
        "a space id that is not hex of this namespace",
        put(`/up/${"z".repeat(64)}.${"a".repeat(43)}`, text),
      ),
    );
    add(
      await send(
        rig,
        "a real space, an unknown secret (one Space request)",
        put(`/up/${spaceId}.${"A".repeat(43)}`, text),
      ),
    );
    add(await send(rig, "a short secret", put(`/up/${spaceId}.abc`, text)));
    add(
      await send(
        rig,
        "no Content-Length (a stream)",
        req(u1, { method: "PUT", body: new Blob(["hello agent"]).stream() }),
      ),
    );
    add(await send(rig, "Content-Length past 25 MB", put(u1, text, { "Content-Length": "26214401" })));
    add(await send(rig, "a size that is not the declared one", put(u1, enc.encode("hello"))));
    add(await send(rig, "the declared size, other bytes (sha256)", put(u1, enc.encode("hello AGENT"))));
    add(await send(rig, "the right bytes (stored)", put(u1, text)));
    add(await send(rig, "the same bytes again (the stored answer, nothing written)", put(u1, text)));
    add(await send(rig, "after success: other bytes of the same size (409)", put(u1, enc.encode("hello AGENT"))));
    add(await send(rig, "after success: another size (409)", put(u1, enc.encode("hello"))));
    const u2 = await declare("img/p.png", PNG, "image/png");
    add(await send(rig, "a photo: cleaned and stored", put(u2, PNG)));
    const u3 = await declare("img/broken.png", BROKEN_PNG, "image/png");
    add(await send(rig, "a broken photo (422, the URL still works)", put(u3, BROKEN_PNG)));
    const u4 = await declare("notes/b.txt", text, "text/plain; charset=utf-8");
    rig.failing.add(`space(${spaceId}).uploadFind`);
    add(await send(rig, "the Space DO throws (502)", put(u4, text)));
    rig.failing.clear();
    advance(UPLOAD_TOKEN_TTL_MS + 1000);
    add(await send(rig, "past the token's 15 minutes (404)", put(u4, text)));
    await t.check();
  });
});

describe("the mutation check", () => {
  it.skipIf(GOLDEN_WRITE)("the goldens bite: a changed status, header or body byte fails the compare", async () => {
    await expectCaseBites(rig, "sockets-uploads.up", "no token", () =>
      req("/up/", { method: "PUT", headers: { "Content-Length": "11" }, body: enc.encode("hello agent") }),
    );
  });
});
