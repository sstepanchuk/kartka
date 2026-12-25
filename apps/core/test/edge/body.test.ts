// The route kit's body reads (src/edge/body.ts): the declared length, a bounded head, a body of a declared length
// streamed into a sink, a body of unknown length read up to a limit and handed on whole, and the end of a response
// body as an event.
import { describe, expect, it } from "vitest";
import { contentLength, peek, pumpExact, readHead, releaseAtEnd } from "../../src/edge/body.ts";

/** A stream of these chunks, one per pull. */
function chunks(...parts: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(c) {
      const next = parts.shift();
      if (next === undefined) c.close();
      else c.enqueue(next);
    },
  });
}

const bytes = (n: number, fill = 1) => new Uint8Array(n).fill(fill);

describe("contentLength", () => {
  it("at most 15 decimal digits; absent and bad apart", () => {
    const of = (v: string | null) => contentLength(new Headers(v === null ? {} : { "Content-Length": v }));
    expect(of(null)).toBe("absent");
    expect(of("0")).toBe(0);
    expect(of("007")).toBe(7);
    expect(of("999999999999999")).toBe(999_999_999_999_999);
    for (const bad of ["", "1000000000000000", "-1", "+1", "1e3", "0x10", "1 2", "1.0"])
      expect(of(bad), bad).toBe("bad");
    // Headers trims a value's outer whitespace itself.
    expect(of(" 12 ")).toBe(12);
  });
});

describe("readHead", () => {
  it("reads whole chunks until it has `want` bytes, and says when the body ended first", async () => {
    const r1 = chunks(bytes(3), bytes(3), bytes(3)).getReader();
    const a = await readHead(r1, 4);
    expect([a.head.byteLength, a.ended]).toEqual([6, false]);
    const r2 = chunks(bytes(2)).getReader();
    const b = await readHead(r2, 4);
    expect([b.head.byteLength, b.ended]).toEqual([2, true]);
  });
});

describe("pumpExact", () => {
  /** A sink that keeps what it reads; `failAfter` chunks read, it cancels its side (as storage failing mid-stream). */
  function sink(failAfter = Infinity): { writable: WritableStream<Uint8Array>; done: Promise<number> } {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const done = (async () => {
      const r = readable.getReader();
      let n = 0;
      for (let i = 0; ; i++) {
        if (i === failAfter) {
          await r.cancel(new Error("test: the sink failed"));
          return -1;
        }
        const next = await r.read().catch(() => null);
        if (next === null) return -1;
        if (next.done) return n;
        n += next.value.byteLength;
      }
    })();
    return { writable, done };
  }

  it("streams exactly the declared length after the head; a body of another length is its mismatch", async () => {
    const ok = sink();
    expect(await pumpExact(chunks(bytes(10), bytes(10)).getReader(), ok.writable, 24, bytes(4))).toBeNull();
    expect(await ok.done).toBe(24);
    const short = sink();
    expect(await pumpExact(chunks(bytes(10)).getReader(), short.writable, 24, bytes(4))).toEqual({ kind: "short" });
    expect(await short.done).toBe(-1);
    const long = sink();
    expect(await pumpExact(chunks(bytes(10), bytes(20)).getReader(), long.writable, 24, bytes(4))).toEqual({
      kind: "long",
      seen: 34,
    });
    expect(await long.done).toBe(-1);
  });

  it("tells the sender's failure (`read`) from the sink's (`write`), and never throws (item B27)", async () => {
    let pulls = 0;
    const broken = new ReadableStream<Uint8Array>({
      pull(c) {
        if (++pulls === 2) c.error(new Error("test: the sender went away"));
        else c.enqueue(bytes(10));
      },
    });
    const a = sink();
    expect(await pumpExact(broken.getReader(), a.writable, 30)).toEqual({ kind: "read" });
    expect(await a.done).toBe(-1);
    const b = sink(1);
    expect(await pumpExact(chunks(bytes(10), bytes(10), bytes(10)).getReader(), b.writable, 30)).toEqual({
      kind: "write",
    });
  });
});

describe("peek", () => {
  it("a body that ends within the limit comes back whole, with its size", async () => {
    const req = new Request("https://x.test/", { method: "POST", body: chunks(bytes(5, 7), bytes(5, 8)) });
    const p = await peek(req, 16);
    expect(p.size).toBe(10);
    expect([...new Uint8Array(await p.request.arrayBuffer())]).toEqual([...bytes(5, 7), ...bytes(5, 8)]);
  });

  it("a body past the limit has no size, and its read bytes go back in front of the rest", async () => {
    const req = new Request("https://x.test/", { method: "POST", body: chunks(bytes(6, 1), bytes(6, 2), bytes(6, 3)) });
    const p = await peek(req, 8);
    expect(p.size).toBeNull();
    expect([...new Uint8Array(await p.request.arrayBuffer())]).toEqual([
      ...bytes(6, 1),
      ...bytes(6, 2),
      ...bytes(6, 3),
    ]);
  });
});

describe("releaseAtEnd", () => {
  it("releases once the body ends, or at once without a body; the bytes pass unchanged", async () => {
    let n = 0;
    const res = releaseAtEnd(new Response(chunks(bytes(2), bytes(2))), () => n++);
    expect(n).toBe(0);
    expect((await res.arrayBuffer()).byteLength).toBe(4);
    expect(n).toBe(1);
    releaseAtEnd(new Response(null, { status: 204 }), () => n++);
    expect(n).toBe(2);
  });

  it("releases when the reader cancels (perhaps twice: a hold's release is safe to call again)", async () => {
    let n = 0;
    const res = releaseAtEnd(new Response(chunks(bytes(2), bytes(2))), () => n++);
    await res.body?.cancel();
    expect(n).toBeGreaterThanOrEqual(1);
  });
});
