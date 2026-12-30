// A pair of builds under test: one build's shell (its static files, served by the real Worker) with one build's rt
// (inlined by the content host). Each pair has its own browser context, whose requests all go through the pair's
// edge (servers/edge.ts), so every pair answers at the same, deployed origins. The pair's tabs share that context's
// storage and HTTP cache, as one person's browser does; `tab({ fresh: true })` is a visitor with nothing stored.

import type { Browser, Tab } from "../cdp.ts";
import { HOST } from "../harness/imports.ts";
import type { Access } from "./access.ts";
import type { Build } from "./builds.ts";
import { contentHandler, type Fixture } from "./content.ts";
import { Edge, OTHER_HOST, type EdgeLog } from "./edge.ts";
import type { Cert } from "./tls.ts";
import type { LocalWorker } from "./worker.ts";

export type Pair = {
  label: string;
  /**
   * The recording part of a pair with a release build (record/recorder.ts recordPart): `<tag>.shell` for the tag's
   * shell with the new rt, `<tag>.rt` for the new shell with the tag's rt, `<tag>` for the tag alone; null for the new
   * pair.
   */
  part: string | null;
  /**
   * The place form of the pair's shell: true when it writes the place in the top path, with no fragment (decision 128);
   * false for a release before it, which keeps the place in the top fragment (`/<id>/<token>/#<place>`).
   */
  placePath: boolean;
  /** The shell's origin, `https://<domain>`. */
  shell: string;
  /** The content origin, `https://u.<domain>`. */
  content: string;
  /** A page of another site. */
  other: string;
  /** What the edge saw (the token and link requests, the locale and share files). */
  log: EdgeLog;
  /** The edge's knobs: a slow locale file, who asks for the owner's token. */
  edge: Edge;
  /** The Worker of this pair's shell build. */
  worker: LocalWorker;
  /** The card `id`'s address for a person's link (`/<id>/<token>/<hash>`). */
  card(id: string, hash?: string): string;
  /** A new tab in the pair's browser context, or (`fresh`) in a new context of its own. */
  tab(opts?: { fresh?: boolean }): Promise<Tab>;
  /** The browser context of the pair's tabs. */
  context: string;
  close(): Promise<void>;
};

type PairOptions = {
  browser: Browser;
  cert: Cert;
  access: Access;
  owner: string;
  /** The shell build's Worker. */
  worker: LocalWorker;
  shell: Build;
  rt: Build;
  fixtures: ReadonlyMap<string, Fixture>;
  /** The token of a person's link in `card()`. */
  token: string;
};

/** See Pair.part. */
function partOf(shell: Build, rt: Build): string | null {
  if (shell.name === rt.name) return shell.name === "new" ? null : shell.name;
  if (rt.name === "new") return `${shell.name}.shell`;
  if (shell.name === "new") return `${rt.name}.rt`;
  return `${shell.name}.shell.${rt.name}.rt`;
}

export async function startPair(o: PairOptions): Promise<Pair> {
  const edge = await Edge.start({
    cert: o.cert,
    access: o.access,
    owner: o.owner,
    worker: () => o.worker.url,
    content: contentHandler(o.fixtures, o.rt.rt),
  });
  const context = await o.browser.context(edge.proxy);
  const fresh: string[] = [];
  const shell = `https://${HOST.shell}`;
  return {
    label: `${o.shell.name} shell + ${o.rt.name} rt`,
    part: partOf(o.shell, o.rt),
    placePath: o.shell.placePath,
    shell,
    content: `https://${HOST.content}`,
    other: `https://${OTHER_HOST}`,
    log: edge.log,
    edge,
    worker: o.worker,
    context,
    card: (id, hash = "") => `${shell}/${id}/${o.token}/${hash}`,
    async tab(opts = {}) {
      if (opts.fresh !== true) return o.browser.tab(context);
      const own = await o.browser.context(edge.proxy);
      fresh.push(own);
      return o.browser.tab(own);
    },
    async close() {
      for (const c of [context, ...fresh])
        await o.browser.send("Target.disposeBrowserContext", { browserContextId: c }).catch(() => {});
      await edge.close();
    },
  };
}
