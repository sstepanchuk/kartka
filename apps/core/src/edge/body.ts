// Request and response bodies on the route kit (ARCHITECTURE 9.3, 9.5, 9.8, 9.14): the declared length, a bounded
// head of a request body, a body of a declared length read or streamed exactly, a body of unknown length read up to a
// limit and handed on whole, and the end of a response body as an event. None of them holds more than it was asked to.

const LENGTH_RE = /^[0-9]{1,15}$/;

/**
 * The declared length of a body: `Content-Length` as at most 15 decimal digits (so a safe integer); `absent` without the
 * header, `bad` for any other value.
 */
export function contentLength(headers: Headers): number | "absent" | "bad" {
  const text = headers.get("Content-Length");
  if (text === null) return "absent";
  return LENGTH_RE.test(text) ? Number(text) : "bad";
}

/** The first chunks of the body, at least `want` bytes unless the body is shorter (`ended`: nothing more). */
export async function readHead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  want: number,
): Promise<{ head: Uint8Array; ended: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let ended = false;
  while (size < want) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  if (chunks.length === 1 && chunks[0] !== undefined) return { head: chunks[0], ended };
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return { head: out, ended };
}

/** How a body differs from its declared length: it ended first, or ran past it (`seen`: the bytes counted then). */
export type Mismatch = { readonly kind: "short" } | { readonly kind: "long"; readonly seen: number };

const EMPTY: Uint8Array = new Uint8Array(0);

/**
 * The body of exactly `length` bytes, `head` (read already) first, in one buffer; else its mismatch. When it runs
 * long the reader is left open, so the caller may count on (to tell too large from merely wrong) or cancel it.
 */
export async function readExact(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  length: number,
  head: Uint8Array = EMPTY,
): Promise<Uint8Array | Mismatch> {
  if (head.byteLength > length) return { kind: "long", seen: head.byteLength };
  const out = new Uint8Array(length);
  out.set(head);
  let n = head.byteLength;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > length) return { kind: "long", seen: n + value.byteLength };
    out.set(value, n);
    n += value.byteLength;
  }
  return n === length ? out : { kind: "short" };
}

/**
 * Why a body did not reach its sink whole: its length (a Mismatch), its reading failed (`read`: the sender's side), or
 * the sink stopped taking it (`write`: the receiver's side, such as storage failing mid-stream).
 */
type PumpFailure = Mismatch | { readonly kind: "read" } | { readonly kind: "write" };

/**
 * `head`, then the rest of `reader`, into `writable`, which closes after exactly `length` bytes; null then. Else its
 * failure, after the writable is aborted (so whatever reads it fails) and the reader cancelled. It never throws.
 */
export async function pumpExact(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  writable: WritableStream<Uint8Array>,
  length: number,
  head: Uint8Array = EMPTY,
): Promise<PumpFailure | null> {
  const writer = writable.getWriter();
  const put = (chunk: Uint8Array): Promise<PumpFailure | null> =>
    writer.write(chunk).then(
      () => null,
      () => WRITE_FAILED,
    );
  let n = head.byteLength;
  let failed: PumpFailure | null = n > length ? { kind: "long", seen: n } : n > 0 ? await put(head) : null;
  while (failed === null) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch {
      failed = READ_FAILED;
      break;
    }
    if (next.done) break;
    n += next.value.byteLength;
    failed = n > length ? { kind: "long", seen: n } : await put(next.value);
  }
  if (failed === null && n !== length) failed = { kind: "short" };
  if (failed === null)
    return writer.close().then(
      () => null,
      () => WRITE_FAILED,
    );
  await writer.abort(new Error(`the body did not reach its sink whole (${failed.kind})`)).catch(() => {});
  await reader.cancel().catch(() => {});
  return failed;
}

const READ_FAILED: PumpFailure = { kind: "read" };
const WRITE_FAILED: PumpFailure = { kind: "write" };

/**
 * Reads a body of unknown length until it ends or passes `limit` bytes. Returns the same request again (the bytes
 * read go back in front of the rest) and the whole size, or null for the size when the body is longer than `limit`.
 */
export async function peek(request: Request, limit: number): Promise<{ request: Request; size: number | null }> {
  const reader = request.body!.getReader();
  const head: Uint8Array[] = [];
  let read = 0;
  let done = false;
  while (read <= limit) {
    const r = await reader.read();
    if (r.done) {
      done = true;
      break;
    }
    head.push(r.value);
    read += r.value.byteLength;
  }
  if (done) {
    const whole = new Uint8Array(read);
    let at = 0;
    for (const c of head) {
      whole.set(c, at);
      at += c.byteLength;
    }
    return { request: new Request(request, { body: whole }), size: read };
  }
  const rest = new ReadableStream<Uint8Array>({
    async pull(c) {
      const next = head.shift();
      if (next !== undefined) return c.enqueue(next);
      const r = await reader.read();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { request: new Request(request, { body: rest }), size: null };
}

/**
 * `res` again, calling `release` when its body ends, fails or is cancelled (at once when it has none). A cancel may
 * call it twice, so `release` must be safe to call again, as a hold's is (edge/hold.ts).
 */
export function releaseAtEnd(res: Response, release: () => void): Response {
  if (res.body === null) {
    release();
    return res;
  }
  const reader = res.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await reader.read();
        if (r.done) {
          release();
          c.close();
          return;
        }
        c.enqueue(r.value);
      } catch (e) {
        release();
        c.error(e);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
  return new Response(body, res);
}
