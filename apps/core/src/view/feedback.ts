// Agent view feedback of kartka_publish and kartka_edit (ARCHITECTURE 7, "Agent view feedback"). It shows the
// author how an AI chat reads the page: warnings that each carry one fixed sentence, a short preview, and the size
// of the page part. It warns and never refuses. Only `{{` in the notes refuses, and publish/ checks that during
// validation. Every check except orphan_state reads only the extracts of the new and the previous index.html, so it
// costs CPU and nothing more. orphan_state needs the first data page: one DO request, under its trigger only. The
// link checks (unknown_card, not_yours, not_reachable) need one getMeta per checked edge: publish/feedback.ts makes the
// calls and linkWarnings turns their states into warnings. The answer gets only what has something to say (viewAnswer):
// the field is often absent.

import type { ArtifactId, Revision } from "@kartka/proto/ids";
import type { AgentViewData } from "../contracts/artifact-rpc.ts";
import { extractUnits, type Extract, type PublishExtract } from "./extract/model.ts";
import { cutText, stripControls } from "./markdown.ts";
import { renderPagePart } from "./render/view.ts";

export type AgentWarningCode =
  | "island_invalid"
  | "island_shape"
  | "island_ids"
  | "content_in_script"
  | "content_duplicated"
  | "content_dropped"
  | "orphan_state"
  | "no_description"
  | "inline_media"
  | "unknown_card"
  | "not_yours"
  | "not_reachable";
export type AgentWarning = { code: AgentWarningCode; where?: string; fix: string };
/**
 * Every check's result, before viewAnswer. `changed`: the previous extract is unknown (a create, or a cache miss),
 * or the page part's length moved by at least VIEW_CHANGED_SHARE of the previous one.
 */
export type AgentViewFeedback = { chars: number; warnings: AgentWarning[]; preview: string; changed: boolean };
/** The `agent_view` field: at least one key, never empty. */
export type AgentViewField = { chars?: number; warnings?: AgentWarning[]; preview?: string };

/** Fixed sentences, each at most 140 bytes. Each one tells the author what to change in the page. */
export const AGENT_FIX: Readonly<Record<AgentWarningCode, string>> = {
  island_invalid: "Fix the JSON of this island. JSON.parse refuses its text.",
  island_shape:
    "Make the island a non-empty array of objects under 256 KiB, with an id of A-Z a-z 0-9 _ -. Use at most 8 islands.",
  island_ids: 'Give every row of the island a unique "id".',
  content_in_script: "Put the text in HTML, or the list in a JSON island; the text view cannot run scripts.",
  content_duplicated:
    "The view shows this list twice. Keep the list only in its island, and let the script build the HTML.",
  content_dropped: "The view shows 20 % less than before. If you did not remove that content on purpose, put it back.",
  orphan_state:
    "Some documents match no island row. Use the row id as the document id (ticks/<row id>), and keep row ids stable.",
  no_description: 'Add <meta name="description" content="..."> with one line about the page.',
  inline_media: "Upload photos as files and use their paths. Do not put data: URLs or base64 in scripts.",
  unknown_card: "Use ids from kartka_list. This id is not a page that you can open, so its link opens nothing.",
  not_yours: "This page has another author. Its link works only while you can edit that page.",
  not_reachable: 'Add <meta name="kartka-reach" content="view"> to that page; without it, its link opens nothing.',
};

/** The order of the table in ARCHITECTURE 7: warnings keep it. */
const ORDER: readonly AgentWarningCode[] = [
  "island_invalid",
  "island_shape",
  "island_ids",
  "content_in_script",
  "content_duplicated",
  "content_dropped",
  "orphan_state",
  "no_description",
  "inline_media",
  "unknown_card",
  "not_yours",
  "not_reachable",
];
const RANK: Readonly<Record<AgentWarningCode, number>> = Object.fromEntries(ORDER.map((c, i) => [c, i])) as Record<
  AgentWarningCode,
  number
>;

export const AGENT_WARNINGS_MAX = 6;
export const PREVIEW_MAX_CHARS = 300;
/** The share of the previous page part's length that a new one must move by to show the preview again. */
export const VIEW_CHANGED_SHARE = 0.2;
/** The warnings that the page part's size explains: only they bring `chars`. */
const CHARS_CODES: ReadonlySet<AgentWarningCode> = new Set(["content_in_script", "content_dropped"]);
/** `where`: an island id or a collection path. A collection path can be about 900 characters. */
const WHERE_MAX = 64;
/** content_in_script: prose literals of at least this many characters in total. */
const SCRIPT_TEXT_MIN = 1_000;
/** content_duplicated: island values that the page also holds. */
const DUPLICATES_MIN = 5;
const DUPLICATES_TESTED = 500;
/** content_dropped: units of the previous version, and the share that the new one must keep. */
const DROPPED_UNITS_MIN = 10;
const DROPPED_KEEP = 0.8;

const NOTES_TEMPLATE_ERROR = "Notes are not a template: remove {{ from the data-k-notes block.";

/** "Notes are not a template: remove {{ from the data-k-notes block." or null. */
export function notesTemplateError(x: PublishExtract): string | null {
  return x.rawNotes.includes("{{") ? NOTES_TEMPLATE_ERROR : null;
}

/** An island id or a collection path for `where`: controls out, at most WHERE_MAX characters. Empty: none. */
function whereOf(s: string): string | undefined {
  const t = stripControls(s).trim();
  if (t === "") return undefined;
  return t.length <= WHERE_MAX ? t : `${cutText(t, WHERE_MAX - 1)}…`;
}

function warning(code: AgentWarningCode, where?: string): AgentWarning {
  const w = where === undefined ? undefined : whereOf(where);
  return w === undefined ? { code, fix: AGENT_FIX[code] } : { code, where: w, fix: AGENT_FIX[code] };
}

/**
 * The first PREVIEW_MAX_CHARS of the page part, cut at the last line end. A long line is cut at the cap instead,
 * when the last line end would keep less than half: else a heading would hide the long line that follows it.
 */
function previewOf(part: string): string {
  if (part.length <= PREVIEW_MAX_CHARS) return part;
  const end = part.lastIndexOf("\n", PREVIEW_MAX_CHARS);
  return end >= PREVIEW_MAX_CHARS / 2 ? part.slice(0, end) : cutText(part, PREVIEW_MAX_CHARS);
}

/** content_duplicated: DUPLICATES_MIN island values also occur in the page text or equal a prose literal. */
function duplicated(x: PublishExtract): boolean {
  if (x.islandStrings.length < DUPLICATES_MIN) return false;
  const text = x.rawLines.join("\n");
  const literals = new Set(x.scriptLiterals);
  let n = 0;
  for (const s of x.islandStrings.slice(0, DUPLICATES_TESTED)) {
    if ((literals.has(s) || text.includes(s)) && ++n >= DUPLICATES_MIN) return true;
  }
  return false;
}

/** Every check except orphan_state. `prev` is the previous version's extract when known. */
export function feedback(next: PublishExtract, prev: Extract | null): AgentViewFeedback {
  const part = renderPagePart(next.view);
  const chars = part.length;
  const warnings: AgentWarning[] = [];
  if (next.invalid.length > 0) warnings.push(warning("island_invalid", next.invalid[0]));
  if (next.badShape.length > 0) warnings.push(warning("island_shape", next.badShape[0]));
  const unkeyed = next.view.islands.find((i) => !i.keyed);
  if (unkeyed) warnings.push(warning("island_ids", unkeyed.id));
  let scriptText = 0;
  for (const s of next.scriptLiterals) scriptText += s.length;
  if (scriptText >= SCRIPT_TEXT_MIN && scriptText >= chars) warnings.push(warning("content_in_script"));
  if (duplicated(next)) warnings.push(warning("content_duplicated"));
  // The server cannot compare without the previous extract, so the author sees the preview.
  let changed = true;
  if (prev !== null) {
    const before = extractUnits(prev);
    if (before >= DROPPED_UNITS_MIN && extractUnits(next.view) < before * DROPPED_KEEP)
      warnings.push(warning("content_dropped"));
    const was = renderPagePart(prev).length;
    changed = chars !== was && Math.abs(chars - was) >= was * VIEW_CHANGED_SHARE;
  }
  if (next.view.description.trim() === "") warnings.push(warning("no_description"));
  if (next.inlineMedia) warnings.push(warning("inline_media"));
  return { chars, warnings: warnings.slice(0, AGENT_WARNINGS_MAX), preview: previewOf(part), changed };
}

/**
 * The `agent_view` field, or undefined when it has nothing to say (ARCHITECTURE 7): `warnings` when there are any;
 * `preview` when `changed` (a create, an unknown previous extract, or a page part that changed much); `chars` only
 * next to a warning that it explains (content_in_script, content_dropped).
 */
export function viewAnswer(fb: AgentViewFeedback): AgentViewField | undefined {
  const out: AgentViewField = {};
  if (fb.warnings.some((w) => CHARS_CODES.has(w.code))) out.chars = fb.chars;
  if (fb.warnings.length > 0) out.warnings = fb.warnings;
  if (fb.changed) out.preview = fb.preview;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The row ids of the keyed islands, or null when the page has none. */
function keyedIds(x: Extract): Set<string> | null {
  let any = false;
  const ids = new Set<string>();
  for (const i of x.islands) {
    if (!i.keyed) continue;
    any = true;
    for (const id of i.allIds) ids.add(id);
  }
  return any ? ids : null;
}

/**
 * The orphan_state trigger. The caller runs it only when index.html changed. It holds on an existing artifact whose
 * new page has a keyed island, when the keyed row ids differ from the previous ones or those are unknown.
 */
export function needsOrphanCheck(created: boolean, next: Extract, prev: Extract | null): boolean {
  if (created) return false;
  const ids = keyedIds(next);
  if (ids === null) return false;
  if (prev === null) return true;
  const before = keyedIds(prev);
  if (before === null || before.size !== ids.size) return true;
  for (const id of ids) if (!before.has(id)) return true;
  return false;
}

/**
 * The orphan_state rule over the first data page; null when there is no orphan. A loaded document is an orphan when
 * its id is in the allIds of no keyed island of the new page, and another document of its collection is in such
 * allIds, or its id was a row id of the previous version. Partly known islands take no part: a collection with a
 * document in one of them is skipped, because its other rows may lie past the id cap.
 */
export function orphanWarning(next: Extract, prev: Extract | null, data: AgentViewData): AgentWarning | null {
  const rows = new Set<string>();
  const partly = new Set<string>();
  for (const i of next.islands) {
    if (!i.keyed) continue;
    for (const id of i.allIds) (i.partlyKnown ? partly : rows).add(id);
  }
  const old = new Set<string>();
  if (prev !== null) for (const i of prev.islands) if (!i.partlyKnown) for (const id of i.allIds) old.add(id);
  // Documents come in path order, so the collections do too.
  const byCollection = new Map<string, string[]>();
  for (const d of data.docs) {
    const at = d.path.lastIndexOf("/");
    const c = d.path.slice(0, at);
    const ids = byCollection.get(c);
    if (ids) ids.push(d.path.slice(at + 1));
    else byCollection.set(c, [d.path.slice(at + 1)]);
  }
  for (const [c, ids] of byCollection) {
    if (ids.some((id) => partly.has(id))) continue;
    const linked = ids.some((id) => rows.has(id));
    if (ids.some((id) => !rows.has(id) && (linked || old.has(id)))) return warning("orphan_state", c);
  }
  return null;
}

/** True when `code` would stay among the first AGENT_WARNINGS_MAX: else its check is not worth a request. */
export function hasRoom(fb: AgentViewFeedback, code: AgentWarningCode): boolean {
  return fb.warnings.length < AGENT_WARNINGS_MAX || fb.warnings.some((w) => RANK[w.code] > RANK[code]);
}

/** Adds a warning in table order and keeps at most AGENT_WARNINGS_MAX. */
export function withWarning(fb: AgentViewFeedback, w: AgentWarning): AgentViewFeedback {
  if (fb.warnings.some((x) => x.code === w.code)) return fb;
  const list = [...fb.warnings];
  const at = list.findIndex((x) => RANK[x.code] > RANK[w.code]);
  list.splice(at < 0 ? list.length : at, 0, w);
  return { ...fb, warnings: list.slice(0, AGENT_WARNINGS_MAX) };
}

/**
 * What the publish learned about one checked edge (ARCHITECTURE 7, "The link checks"). `unknown`: getMeta as the
 * publisher refused it, or the card is in the trash. A card that is both another author's and not reachable gives
 * two entries.
 */
export type LinkCheck = { id: ArtifactId; state: "unknown" | "not_yours" | "not_reachable" | "ok" };

const LINK_CODE: Readonly<Record<LinkCheck["state"], AgentWarningCode | null>> = {
  unknown: "unknown_card",
  not_yours: "not_yours",
  not_reachable: "not_reachable",
  ok: null,
};

/** The link warnings in table order: each code once, `where` the first id in link order that has it. */
export function linkWarnings(checks: readonly LinkCheck[]): AgentWarning[] {
  const first = new Map<AgentWarningCode, ArtifactId>();
  for (const c of checks) {
    const code = LINK_CODE[c.state];
    if (code !== null && !first.has(code)) first.set(code, c.id);
  }
  return ORDER.flatMap((code) => {
    const id = first.get(code);
    return id === undefined ? [] : [warning(code, id)];
  });
}

/** The seam that publish/ takes through McpDeps; tests pass fakes. */
export type AgentFeedbackDeps = {
  extract(html: string): Promise<PublishExtract>;
  readCached(id: ArtifactId, rev: Revision): Promise<Extract | null>;
  writeCached(id: ArtifactId, rev: Revision, x: Extract): void;
};
