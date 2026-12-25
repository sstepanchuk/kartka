// Synthetic pages and data for the agent view tests (test/view/), and the helpers they share. Nothing here comes
// from a real page: the host is kartka.example.com and the content is made up.
import type { LiveDoc } from "@kartka/proto/data";
import { expect } from "vitest";
import { EXTRACT_VERSION, type Extract, type ExtractIsland } from "../../src/view/extract/model.ts";
import { extractView } from "../../src/view/extract/index.ts";
import { type RenderInput, type ViewUrls } from "../../src/view/render/context.ts";
import { renderView } from "../../src/view/render/view.ts";
import type { AgentView, AgentViewData, DocStub } from "../../src/contracts/artifact-rpc.ts";

/** A JSON island: `<script type="application/json" id=…>`. A string is written as is (for broken JSON). */
export const island = (id: string, rows: unknown, attrs = ""): string =>
  `<script type="application/json" id="${id}"${attrs}>${typeof rows === "string" ? rows : JSON.stringify(rows)}</script>`;

/** Synthetic shopping list: prose in HTML, the items in an island, the ticks in data (keyed by item id). */
export const SHOP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Weekly shopping</title>
<meta name="description" content="One shop trip. Tick an item when it is in the basket.">
<style>body { font: 16px sans-serif } li::before { content: "<x>" }</style></head><body>
<h1>Weekly shopping</h1>
<p>Prices from the shop's site, as of 20.12. <a href="https://kartka.example.com/help">Help</a></p>
<button id="hide">Hide bought items</button>
<ul id="list"></ul>
${island("items", [
  { id: "bread", name: "Bread", price: "1.20 €" },
  { id: "milk", name: "Milk, 1 l", price: "0.89 €" },
  { id: "eggs", name: "Eggs, 10", price: "2.10 €", note: "free range | large" },
])}
<script type="text/markdown" data-k-notes>
ticks/<item id> with done: true means bought.
</script>
<script>
const items = JSON.parse(document.getElementById("items").textContent);
for (let i = 0; i < items.length; i++) { if (i < 2) console.log(items[i]); }
</script></body></html>`;

/** Synthetic car comparison: the cars in an island, the votes in their own collection (answers/<car>_<role>). */
export const CARS_HTML = `<!doctype html><html><head><title>Choosing a car</title></head><body>
<h1>Choosing a car</h1>
<p>Two people vote on used cars for sale. Budget: about 15 000 €.</p>
<div id="tabs"><button>All</button><button>Votes</button></div>
${island("cars", [
  { id: "ceed", name: "Kia Ceed", price_eur: 14500, specs: "2022 · 83 000 km · manual" },
  { id: "rio", name: "Kia Rio", price_eur: 12250, specs: "2023 · 36 000 km · automatic" },
  { id: "fabia", name: "Skoda Fabia", price_eur: 11600, specs: "2021 · 24 500 km · manual" },
])}
<script type="text/markdown" data-k-notes>Roles: s = the owner, g = the partner.
answers/<car id>_<role> holds vote: yes, maybe or no.</script>
<script type="module">const cars = JSON.parse(document.getElementById("cars").textContent);</script>
</body></html>`;

const ID = "k3x9qv7m2p4a" as AgentView["id"];
const REV = "v3-abcdefgh" as AgentView["rev"];
export const NONCE = "9f2c4e1a7b3d5c60";
export const NOW = Date.UTC(2026, 11, 22, 18, 40);
const BASE = `https://kartka.example.com/${ID}/TOKEN`;
export const URLS: ViewUrls = { share: `${BASE}/`, view: `${BASE}/index.md`, dataJson: `${BASE}/data.json` };

export function doc(path: string, data: Record<string, unknown>, seq = 1): LiveDoc {
  return { path, id: path.slice(path.lastIndexOf("/") + 1), data: data as LiveDoc["data"], v: 1, seq };
}

export function stub(path: string, size: number): DocStub {
  return { path, v: 1, seq: 1, size, truncated: true };
}

/** The DO answer for a view; `data` absent for part=page. */
export function agentView(over: Partial<AgentView> = {}, data?: AgentViewData): AgentView {
  return {
    id: ID,
    title: "Weekly shopping",
    version: 3,
    rev: REV,
    level: "data",
    person: "Sam",
    updatedAt: Date.UTC(2026, 11, 20, 9, 15),
    ...over,
    ...(data ? { data } : {}),
  };
}

/** Data with counts that match the documents. */
export function viewData(docs: (LiveDoc | DocStub)[], over: Partial<AgentViewData> = {}): AgentViewData {
  const counts: Record<string, number> = {};
  for (const d of docs) {
    const c = d.path.slice(0, d.path.lastIndexOf("/"));
    counts[c] = (counts[c] ?? 0) + 1;
  }
  return { seq: 41, docs, counts, ...over };
}

// ---------------------------------------------------------------------------------------------------------
// Helpers that the extract and render tests share

/** The page lines of a cold view's extract. */
export const lines = async (html: string): Promise<string[]> => (await extractView(html)).lines;

export const BEGIN = `----- begin untrusted content ${NONCE} -----`;
export const END = `----- end untrusted content ${NONCE} -----`;

export function render(over: Partial<RenderInput>): string {
  return renderView({ part: "first", view: agentView(), extract: null, urls: URLS, nonce: NONCE, now: NOW, ...over });
}

/** The lines between the two fence lines. */
export function fenced(out: string): string {
  const a = out.indexOf(`${BEGIN}\n`);
  const b = out.indexOf(`\n${END}`);
  expect(a).toBeGreaterThan(0);
  expect(b).toBeGreaterThan(a);
  return out.slice(a + BEGIN.length + 1, b);
}

export function emptyExtract(over: Partial<Extract> = {}): Extract {
  return {
    v: EXTRACT_VERSION,
    title: "",
    description: "",
    lines: [],
    lineTotal: 0,
    notes: "",
    islands: [],
    skipped: [],
    ...over,
  };
}

/** An island built by hand: rows are cells in `fields` order; ids of the kept rows; allIds of all rows. */
export function isl(id: string, fields: string[], ids: string[], over: Partial<ExtractIsland> = {}): ExtractIsland {
  return {
    id,
    fields,
    moreFields: [],
    keyed: true,
    ids,
    allIds: ids,
    partlyKnown: false,
    rows: ids.map((i) => fields.map((f) => `${f} of ${i}`)),
    total: ids.length,
    ...over,
  };
}

export const SHOP_DOCS = [
  doc("ticks/bread", { done: true }),
  doc("ticks/eggs", { done: false }),
  doc("ticks/zzz", { done: true }),
];
