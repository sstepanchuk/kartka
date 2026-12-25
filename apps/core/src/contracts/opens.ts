// The opens log (decision 21): Workers Analytics Engine dataset `opensDataset`
// (kartka.config.json), binding OPENS of the Worker.
// Only ArtifactDO writes it: once per accepted socket (via `ws`, or `chat` when the socket came with a view session,
// so every reconnect is another event), once per `dataJson` (via `data.json`), and once per text view (via `agent`:
// `agentView` for a link or owner token without `head`, `after` and `noOpen`, 9.10 step 7). `chat` keeps an owner's
// look at a person's link in Claude apart from that person opening it (4.7).
// Never write tokens, emails or URLs into it.

import type { ArtifactId } from "@kartka/proto/ids";

export type OpenVia = "ws" | "chat" | "data.json" | "agent";

export type OpenEvent = {
  /** Epoch ms (the AE `timestamp`). */
  at: number;
  via: OpenVia;
  subject: "link" | "member";
  /** linkId or mid. For an open through another card (`from`), the id of that card's link or member. */
  id: string;
  person: string;
  country: string | null;
  /**
   * The card that the person came through (ARCHITECTURE 4.11 item 10); absent for a direct open. The build stage
   * adds it as a sixth blob to OPENS_LAYOUT ("" for a direct open), so old rows read as direct opens.
   */
  from?: ArtifactId;
};

/**
 * writeDataPoint layout: `indexes: [artifactId]`, `blobs` in this order (country "" when unknown; from "" for a direct
 * open, else the id of the card the person came through, 4.11 item 10), `doubles: [1]`. Readers select blob1..blob6
 * accordingly and use SUM(_sample_interval) for counts. Rows from before blob6 read it as "": direct opens.
 */
export const OPENS_LAYOUT = {
  index: "artifactId",
  blobs: ["via", "subject", "id", "person", "country", "from"],
} as const;

/**
 * Reads the opens log for `link_log` (MCP module). Production implementation queries ANALYTICS_SQL
 * (`events.analyticsEngine."<dataset>"`); tests inject a fake (the binding has no local implementation).
 */
export type OpensQuery = {
  /** One link or member. */
  id?: string;
  /** Epoch ms, inclusive. */
  since?: number;
  /** Epoch ms, exclusive; whole seconds (the log's resolution). */
  before?: number;
  /** Rows to skip at the top of the order (a page boundary inside one second). */
  offset?: number;
  /** Default 100. */
  limit?: number;
};

/** The opens of one subject through one via from one country: one row of the link_log summary query (7.1). */
export type OpenGroup = Omit<OpenEvent, "at"> & {
  /** SUM(_sample_interval): a sampled row counts as the opens it stands for. */
  opens: number;
  /** Epoch ms of the first and the last open. */
  first: number;
  last: number;
};

export interface OpensReader {
  /** Newest first, ties in a fixed order over every column, so `before` + `offset` pages deterministically. */
  list(artifactId: ArtifactId, opts?: OpensQuery): Promise<OpenEvent[]>;
  /** One group per (subject, id, person, via, country), newest `last` first, at most OPENS_GROUPS_MAX of them. */
  summary(artifactId: ArtifactId, opts?: Pick<OpensQuery, "id" | "since">): Promise<OpenGroup[]>;
}
