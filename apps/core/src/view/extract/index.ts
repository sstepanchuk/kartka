// The extractor of the text view (ARCHITECTURE 9.10 step 6): the static text of index.html, its JSON islands and
// the author's notes, already escaped for markdown. It runs at publish (for the feedback of ARCHITECTURE 7 and to
// fill the cache) and on a cold view. The result is cached by id, rev and EXTRACT_VERSION only.
//
// Two HTMLRewriter passes run as one stream. Pass 1 empties every element whose text the view skips, and every
// script that is not an island or the notes. It has no text handler, so a 2 MB inline script costs no JS calls.
// Pass 2 reads the rest with one document text handler and an explicit selector list (never `*`). A text handler
// on any element would also get the text of every script inside it: lol-html cuts script text at each "<", and a
// measured 2 MB script made 315,000 calls. Pass 1 removes that cost.

import { Collector, scriptKind } from "./collector.ts";
import { EXTRACT_LIMITS as L, type Extract, type PublishExtract } from "./model.ts";
import { scriptFacts } from "./scripts.ts";

/** The text of these elements is not page text. Pass 1 empties them. */
const SKIP_SELECTOR = "style, template, svg, math, noscript, iframe, object, canvas, select, textarea, output";

function empty(e: Element): void {
  try {
    e.setInnerContent("");
  } catch {
    // A self-closing <svg/> has no content to empty.
  }
}

/** The input as a body of at most inputBytes. A stream is cut there, and its source is cancelled. */
function limited(html: string | ReadableStream<Uint8Array>): string | Uint8Array | ReadableStream<Uint8Array> {
  const cap = L.inputBytes;
  if (typeof html === "string") {
    if (html.length * 3 <= cap) return html;
    const bytes = new TextEncoder().encode(html);
    return bytes.length <= cap ? bytes : bytes.subarray(0, cap);
  }
  let left = cap;
  return html.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        if (chunk.length >= left) {
          if (left > 0) ctl.enqueue(chunk.subarray(0, left));
          left = 0;
          ctl.terminate();
          return;
        }
        left -= chunk.length;
        ctl.enqueue(chunk);
      },
    }),
  );
}

async function run(html: string | ReadableStream<Uint8Array>, publish: boolean): Promise<Collector> {
  const c = new Collector(publish);
  const res = new Response(limited(html), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  const first = new HTMLRewriter()
    .on("script", {
      element: (e) => {
        const kind = scriptKind(e);
        if (kind !== "island" && kind !== "notes") empty(e);
      },
    })
    .on(SKIP_SELECTOR, { element: empty })
    .transform(res);
  const out = c.rewriter().transform(first);
  // Only the handlers matter: read the output to its end and drop it.
  const reader = (out.body as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  return c;
}

export async function extractView(html: string | ReadableStream<Uint8Array>): Promise<Extract> {
  return (await run(html, false)).result();
}

export async function extractForPublish(html: string): Promise<PublishExtract> {
  const c = await run(html, true);
  const scripts = scriptFacts(html);
  return {
    view: c.result(),
    rawLines: c.rawLines,
    rawNotes: c.notes.raw(),
    islandStrings: [...c.islands.strings],
    scriptLiterals: scripts.literals,
    invalid: c.islands.invalid,
    badShape: c.islands.badShape,
    inlineMedia: scripts.inlineMedia,
    reach: c.reach(),
  };
}
