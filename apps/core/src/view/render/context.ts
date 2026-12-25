// One answer of the text view as it is built (ARCHITECTURE 9.10 steps 4 and 5): the input, the context that every
// section reads, the body writer and the section shape. view/render/view.ts assembles the sections.

import type { CollectionPath, DocPath, LiveDoc } from "@kartka/proto/data";
import type { ArtifactId } from "@kartka/proto/ids";
import type { Extract } from "../extract/model.ts";
import type { AgentView, AgentViewData, DocStub } from "../../contracts/artifact-rpc.ts";
import { autolink } from "../markdown.ts";

export type ViewPart = "first" | "page" | "data";

/** Absolute URLs, built with hosts.ts `shellUrl(id, token)` from the validated segments only. */
export type ViewUrls = {
  share: string; // …/<id>/<token>/
  view: string; // …/index.md
  dataJson: string; // …/data.json
};

export type RenderInput = {
  part: ViewPart;
  view: AgentView; // `data` is absent for "page"
  extract: Extract | null; // null for "data", and when R2 had no index.html at view.rev ("page changed")
  after?: DocPath; // the request's `after`, on a data page
  urls: ViewUrls;
  nonce: string; // newNonce()
  now: number; // ms, the "as of" time
  /**
   * The links section (9.10 step 11): the card's first edges, each with the URL through the root that the viewer
   * holds (edges.ts `followUrl`), and how many edges are not listed. Null or absent: no section. A data part shows
   * none.
   */
  links?: ViewLinks | null;
  /** A view through a follow token (4.11): the footer never offers this view's URL as an MCP ref. */
  follow?: boolean;
};

/** The edges that a view lists; `more` counts the ones it leaves out. */
export type ViewLinks = { lines: { id: ArtifactId; url: string }[]; more: number };

export type MergeResult = {
  /** Per island id: the collections that merge into it, with their merged field names. */
  merged: Map<string, { collection: CollectionPath; fields: string[] }[]>;
  /** Per merged collection: its loaded documents whose id is in no allIds of its island (empty when partly known). */
  orphans: Map<CollectionPath, (LiveDoc | DocStub)[]>;
  /** Per merged collection: how many loaded documents belong to rows that the view does not show. */
  hidden: Map<CollectionPath, number>;
  /** Collections that merged into no island, in path order. */
  plain: CollectionPath[];
};

/** Lines inside the fence, within a character limit. `fit` keeps room for the cut lines that may follow. */
export class Body {
  readonly lines: string[] = [];
  used = 0;
  /** The answer cap was reached: later sections get only their heading and a cut line. */
  cut = false;

  /** Characters of the body, newlines included. Set once the fixed parts of the answer are known. */
  limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** Writes `s` when it fits with `reserve` more characters after it. */
  fit(s: string, reserve: number): boolean {
    if (this.cut || this.used + s.length + 1 + reserve > this.limit) return false;
    this.put(s);
    return true;
  }

  /** Writes `s` into room that a reserve kept. */
  put(s: string): void {
    this.lines.push(s);
    this.used += s.length + 1;
  }

  /** Writes the cut line of a section and ends the normal writing. */
  stop(cutLine: string): void {
    if (this.cut) return;
    this.put(cutLine);
    this.cut = true;
  }

  text(): string {
    return this.lines.join("\n");
  }
}

export type Ctx = {
  input: RenderInput;
  x: Extract | null;
  data: AgentViewData | null;
  /** `data.counts` as a map: collection paths are untrusted keys. */
  counts: Map<CollectionPath, number>;
  merge: MergeResult | null;
  /** The page text starts with "Page title" when it differs from the artifact title. */
  pageTitle: boolean;
  body: Body;
  /** Per document of `data.docs`, by index: the answer printed it. */
  shown: boolean[];
  index: Map<DocPath, number>;
  /** Longest `encodeURIComponent` of a document path in this answer, for the reserves. */
  pathMax: number;
  /** Characters that `autolink` adds to each URL of this view: 2 when its URLs hold `~`, else 0. */
  al: number;
};

/** This view's URL with a query, printed. */
export function viewQuery(ctx: Ctx, query: string): string {
  return autolink(`${ctx.input.urls.view}?${query}`);
}

/**
 * One section. When the answer is cut before it, a section writes only its heading and its cut line (its
 * stub); a section without a cut line (`cutMax` 0) then writes nothing.
 */
export type Section = { heading: string; cutLine: () => string; cutMax: number; write: (tail: number) => void };
