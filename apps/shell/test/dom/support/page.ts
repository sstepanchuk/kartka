// Shared test support (CODEMAP 8): the shell page as the Worker serves it, from apps/shell/static/index.html
// (page.ts sends the file as it is), in place of the hand-written `#status`/`#stage`/`.agents` bodies of the shell
// tests. The <html> attributes, the head and the body come from the file. The module script and the stylesheet link
// are taken out and listed instead, so happy-dom loads nothing; the test imports shell.ts itself (`bootShell`).
// A closed local port is the content origin by default, so a mounted frame never reaches the network.
//
// Each shell.ts import adds its window and document listeners again; they stay for the rest of the file, as with the
// hand-written loaders.

import { vi } from "vitest";

/** A closed local port (as the shell tests use): a frame mounted there fails at once, offline. */
export const CLOSED_ORIGIN = "http://127.0.0.1:9";

let cached: string | null = null;

/** The bytes of apps/shell/static/index.html. */
export async function staticIndex(): Promise<string> {
  if (cached === null) {
    const path = decodeURIComponent(new URL("../../../static/index.html", import.meta.url).pathname);
    cached = ((await import(/* @vite-ignore */ `${path}?raw`)) as { default: string }).default;
  }
  return cached;
}

type PageOptions = {
  /** The address; default "/". */
  path?: string;
  /** history.state for the address; default: the current one, as a reload keeps it. */
  state?: unknown;
  /** The `kartka-content-origin` meta (local dev only, dom.ts readContentBase); null: none. Default CLOSED_ORIGIN. */
  contentOrigin?: string | null;
};

type LoadedPage = {
  /** The script src and stylesheet href that were taken out, in order. */
  scripts: string[];
  styles: string[];
};

/** Puts the static page into the document at `path`. */
export async function loadPage(opts: PageOptions = {}): Promise<LoadedPage> {
  // Taken out of the text, not the parsed tree: happy-dom loads a stylesheet as soon as the parser makes the link.
  const scripts: string[] = [];
  const styles: string[] = [];
  const html = (await staticIndex())
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>\n?/g, (_m, attrs: string) => {
      scripts.push(/\bsrc="([^"]*)"/.exec(attrs)?.[1] ?? "");
      return "";
    })
    .replace(/<link\b([^>]*\brel="stylesheet"[^>]*)>\n?/g, (_m, attrs: string) => {
      styles.push(/\bhref="([^"]*)"/.exec(attrs)?.[1] ?? "");
      return "";
    });
  const parsed = new DOMParser().parseFromString(html, "text/html");
  if (opts.contentOrigin !== null) {
    const meta = parsed.createElement("meta");
    meta.setAttribute("name", "kartka-content-origin");
    meta.setAttribute("content", opts.contentOrigin ?? CLOSED_ORIGIN);
    parsed.head.append(meta);
  }

  history.replaceState(opts.state === undefined ? history.state : opts.state, "", opts.path ?? "/");
  const root = document.documentElement;
  for (const name of root.getAttributeNames()) root.removeAttribute(name);
  for (const name of parsed.documentElement.getAttributeNames())
    root.setAttribute(name, parsed.documentElement.getAttribute(name) ?? "");
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML;
  for (const name of document.body.getAttributeNames()) document.body.removeAttribute(name);
  return { scripts, styles };
}

/** loadPage, then a fresh shell.ts (it runs main() on import). Stub WebSocket first (support/websocket.ts). */
export async function bootShell(opts: PageOptions = {}): Promise<LoadedPage> {
  const page = await loadPage(opts);
  vi.resetModules();
  await import("../../../src/shell.ts");
  return page;
}

/** An empty document at "/" with no state, for afterEach. */
export function resetPage(): void {
  history.replaceState(null, "", "/");
  const root = document.documentElement;
  for (const name of root.getAttributeNames()) root.removeAttribute(name);
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  for (const name of document.body.getAttributeNames()) document.body.removeAttribute(name);
}
