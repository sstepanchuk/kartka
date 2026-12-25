// The extract of the text view (ARCHITECTURE 9.10 step 6): what a page's index.html gives the view, cached as JSON by
// id, rev and EXTRACT_VERSION, with its limits; and the publish-only extract that the checks of ARCHITECTURE 7 read.

import type { Reach } from "../../contracts/artifact-rpc.ts";

// Raise it with any change to the output. 2: a `kartka:` link prints its card id (links between cards, 4.11).
export const EXTRACT_VERSION = 2;

export const EXTRACT_LIMITS: {
  readonly inputBytes: number;
  readonly textChars: number;
  readonly lineChars: number;
  readonly notesChars: number;
  readonly islands: number;
  readonly islandBytes: number;
  readonly islandRows: number;
  readonly islandTableChars: number;
  readonly islandFields: number;
  readonly islandIds: number;
  readonly fieldNameChars: number;
  readonly titleChars: number;
  readonly descriptionChars: number;
} = {
  inputBytes: 2 * 1024 * 1024,
  textChars: 7_000,
  lineChars: 1_000,
  notesChars: 2_000,
  islands: 8,
  islandBytes: 256 * 1024,
  islandRows: 200,
  islandTableChars: 7_000, // island tables without state, headings and skip lines included
  islandFields: 12,
  islandIds: 2_000, // ids kept for merge, all islands together
  fieldNameChars: 64,
  titleChars: 200,
  descriptionChars: 300,
};

export type IslandSkipReason = "bad_id" | "too_large" | "invalid_json" | "not_rows" | "too_many";

export type ExtractIsland = {
  id: string; // matches [A-Za-z0-9_-]{1,64}
  fields: string[]; // escaped names, first-seen order, at most 12
  moreFields: string[]; // escaped names past the 12th
  keyed: boolean; // every row, shown or not, has a unique id that is a string or a finite number
  ids: string[]; // raw row ids as strings for the kept rows; "" for a row without one
  allIds: string[]; // raw ids of all rows that match PATH_SEGMENT_RE, within islandIds
  partlyKnown: boolean; // allIds stopped at the islandIds cap
  rows: string[][]; // escaped cells (mdValue), in `fields` order, for the kept rows
  total: number; // all rows of the island, kept or not
};

/** What the view needs. Every string except `ids` is already escaped for markdown. Cached as JSON. */
export type Extract = {
  v: number; // EXTRACT_VERSION
  title: string;
  description: string;
  lines: string[]; // prefixed page lines, at most textChars in total
  lineTotal: number; // all page lines, kept or not
  notes: string;
  islands: ExtractIsland[];
  skipped: { id: string; reason: IslandSkipReason }[];
};

/** Publish only, never cached: the view extract plus the inputs of the checks in ARCHITECTURE 7. */
export type PublishExtract = {
  view: Extract;
  rawLines: string[]; // page lines before escaping and prefixes, within textChars: content_duplicated reads them
  rawNotes: string; // notes before any processing: the `{{` check reads it
  islandStrings: string[]; // distinct island string values of 8+ characters, whitespace collapsed, at most 500
  scriptLiterals: string[]; // prose literals of the inline scripts
  invalid: string[]; // ids of islands that JSON.parse refused
  badShape: string[]; // ids of islands skipped for bad_id, too_large, not_rows or too_many
  inlineMedia: boolean; // a data: URL or a base64 run of 32 KB or more in an inline script
  reach: Reach | null; // the first meta[name="kartka-reach"]: "view", "data", or null (ARCHITECTURE 4.11 item 2)
};

/** Page lines plus island rows: the input of `content_dropped`. */
export function extractUnits(x: Extract): number {
  let n = x.lineTotal;
  for (const i of x.islands) n += i.total;
  return n;
}
