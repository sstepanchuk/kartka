// The opens log reader of link_log (analytics/opens.ts; decision 21, ARCHITECTURE 7.1): the parameterized queries
// on the OPENS_LAYOUT columns, the row mapping, the summary's fold per link or member, and the share panel's count
// per link (item B26).
import { describe, expect, it } from "vitest";
import type { ArtifactId } from "@kartka/proto/ids";
import type { OpenGroup } from "../../src/contracts/opens.ts";
import {
  analyticsOpensReader,
  OPENS_DATASET,
  OPENS_GROUPS_MAX,
  OPENS_RETENTION_MS,
  opensQuery,
  opensSummaryQuery,
  rowToEvent,
  linkOpens,
  rowToGroup,
  summarize,
} from "../../src/analytics/opens.ts";

const ID = "abc123def456" as ArtifactId;

describe("opens reader", () => {
  it("builds a parameterized query on the OPENS_LAYOUT columns, always with a lower time bound", () => {
    const now = Date.UTC(2026, 11, 21, 12);
    const q = opensQuery(ID, { id: "AbCdEfGh", since: 1_767_225_600_500, limit: 5000 }, now);
    expect(q.query).toContain(`FROM events.analyticsEngine."${OPENS_DATASET}"`);
    expect(q.query).toContain(
      "blob1 AS via, blob2 AS subject, blob3 AS id, blob4 AS person, blob5 AS country, blob6 AS src",
    );
    expect(q.query).toContain("WHERE index1 = $artifact AND blob3 = $subject_id AND timestamp >= $since ORDER BY");
    // One row past OPENS_LIMIT_MAX: link_log reads a page plus one to learn whether more follow.
    expect(q.query).toMatch(/ORDER BY timestamp DESC, blob1, blob2, blob3, blob4, blob5, blob6 LIMIT 1001$/);
    // Analytics SQL takes bounds as ISO strings with a zone, not toDateTime().
    expect(q.params).toEqual({ artifact: ID, subject_id: "AbCdEfGh", since: "2026-01-01T00:00:00Z" });
    // The service refuses a query with no lower bound: without `since` it is the retention window.
    const plain = opensQuery(ID, {}, now);
    expect(plain.query).toMatch(
      /WHERE index1 = \$artifact AND timestamp >= \$since ORDER BY timestamp DESC, blob1, blob2, blob3, blob4, blob5, blob6 LIMIT 100$/,
    );
    expect(plain.params["since"]).toBe(new Date(now - OPENS_RETENTION_MS).toISOString().replace(/\.000Z$/, "Z"));
    const paged = opensQuery(ID, { before: 1_767_225_601_000, offset: 3, limit: 11 }, now);
    expect(paged.query).toContain("AND timestamp >= $since AND timestamp < $before ORDER BY");
    expect(paged.query).toMatch(/LIMIT 11 OFFSET 3$/);
    expect(paged.params["before"]).toBe("2026-01-01T00:00:01Z");
  });

  it("maps rows and drops ones that do not fit", async () => {
    const rows = [
      { timestamp: "2026-12-20 10:00:00", via: "ws", subject: "link", id: "AbCdEfGh", person: "Alice", country: "DE" },
      {
        timestamp: "2026-12-20T09:00:00Z",
        via: "data.json",
        subject: "member",
        id: "m1234567",
        person: "me",
        country: "",
      },
      { timestamp: "nope", via: "ws", subject: "link", id: "x", person: "y", country: "" },
      { timestamp: "2026-12-20 10:00:00", via: "other", subject: "link", id: "x", person: "y", country: "" },
      // A chat card's socket (4.7), and a via that only looks like one.
      { timestamp: "2026-12-20 08:00:00", via: "chat", subject: "link", id: "AbCdEfGh", person: "Alice", country: "" },
      { timestamp: "2026-12-20 08:00:00", via: "toString", subject: "link", id: "x", person: "y", country: "" },
    ];
    expect(rowToEvent(rows[1] as never)).toEqual({
      at: Date.UTC(2026, 11, 20, 9),
      via: "data.json",
      subject: "member",
      id: "m1234567",
      person: "me",
      country: null,
    });
    const seen: unknown[] = [];
    const binding = {
      async query(req: unknown) {
        seen.push(req);
        return { data: rows, rows: rows.length, statistics: { elapsed_ms: 1, rows_read: 4, bytes_read: 1 } };
      },
    } as unknown as AnalyticsSQLBinding;
    expect(rowToEvent(rows[4] as never)).toEqual({
      at: Date.UTC(2026, 11, 20, 8),
      via: "chat",
      subject: "link",
      id: "AbCdEfGh",
      person: "Alice",
      country: null,
    });
    const events = await analyticsOpensReader(binding).list(ID, { limit: 2 });
    expect(events.map((e) => [e.at, e.via])).toEqual([
      [Date.UTC(2026, 11, 20, 10), "ws"],
      [Date.UTC(2026, 11, 20, 9), "data.json"],
      [Date.UTC(2026, 11, 20, 8), "chat"],
    ]);
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0] as object).sort()).toEqual(["params", "query"]);
  });

  it("the summary query groups by every column, `from` too, and counts sampled rows by _sample_interval (7.1)", () => {
    const now = Date.UTC(2026, 11, 21, 12);
    const q = opensSummaryQuery(ID, { id: "AbCdEfGh", since: 1_767_225_600_500 }, now);
    expect(q.query).toContain("SUM(_sample_interval) AS opens, MIN(timestamp) AS first_at, MAX(timestamp) AS last_at");
    expect(q.query).toContain(
      `FROM events.analyticsEngine."${OPENS_DATASET}" WHERE index1 = $artifact AND blob3 = $subject_id AND timestamp >= $since`,
    );
    expect(q.query).toMatch(
      new RegExp(`GROUP BY blob1, blob2, blob3, blob4, blob5, blob6 ORDER BY last_at DESC LIMIT ${OPENS_GROUPS_MAX}$`),
    );
    expect(q.params).toEqual({ artifact: ID, subject_id: "AbCdEfGh", since: "2026-01-01T00:00:00Z" });
    // Without since: the retention window, as for the events.
    expect(opensSummaryQuery(ID, {}, now).params).toEqual({
      artifact: ID,
      since: new Date(now - OPENS_RETENTION_MS).toISOString().replace(/\.000Z$/, "Z"),
    });
  });

  it("maps summary rows: a count as a number or a 64-bit string; bad rows are dropped", () => {
    const row = {
      via: "ws",
      subject: "link",
      id: "AbCdEfGh",
      person: "Alice",
      country: "SK",
      first_at: "2026-12-01 09:00:00",
      last_at: "2026-12-20 10:00:00",
    };
    const want = {
      via: "ws",
      subject: "link",
      id: "AbCdEfGh",
      person: "Alice",
      country: "SK",
      opens: 10,
      first: Date.UTC(2026, 11, 1, 9),
      last: Date.UTC(2026, 11, 20, 10),
    };
    expect(rowToGroup({ ...row, opens: 10 })).toEqual(want);
    expect(rowToGroup({ ...row, opens: "10" })).toEqual(want);
    for (const bad of [
      { opens: 0 },
      { opens: "1e3" },
      { opens: -1 },
      { opens: 1, first_at: "nope" },
      { opens: 1, via: "other" },
      { opens: 1, subject: "x" },
    ]) {
      expect(rowToGroup({ ...row, ...bad }), JSON.stringify(bad)).toBeNull();
    }
    expect(rowToGroup({ ...row, opens: 1, country: "" })?.country).toBeNull();
  });

  it("folds the groups of one link or member: sums, bounds, distinct sorted vias and countries, newest first", () => {
    const t = (d: number) => Date.UTC(2026, 11, d);
    const g = (
      via: "ws" | "chat" | "data.json",
      country: string | null,
      opens: number,
      first: number,
      last: number,
      id = "AbCdEfGh",
    ) => ({ subject: "link" as const, id, person: "Alice", via, country, opens, first, last });
    const people = summarize([
      // A sampled row: it stands for 10 opens.
      g("ws", "SK", 10, t(5), t(20)),
      {
        subject: "member",
        id: "m1234567",
        person: "bob",
        via: "ws",
        country: null,
        opens: 3,
        first: t(18),
        last: t(21),
      },
      g("chat", "SK", 2, t(3), t(9)),
      g("ws", "DE", 1, t(1), t(2)),
      g("data.json", null, 4, t(4), t(6), "ZzYyXxWw"),
    ]);
    expect(people).toEqual([
      {
        subject: "member",
        id: "m1234567",
        person: "bob",
        opens: 3,
        first: t(18),
        last: t(21),
        via: ["ws"],
        countries: [],
      },
      {
        subject: "link",
        id: "AbCdEfGh",
        person: "Alice",
        opens: 13,
        first: t(1),
        last: t(20),
        via: ["chat", "ws"],
        countries: ["DE", "SK"],
      },
      {
        subject: "link",
        id: "ZzYyXxWw",
        person: "Alice",
        opens: 4,
        first: t(4),
        last: t(6),
        via: ["data.json"],
        countries: [],
      },
    ]);
  });

  it("the reader's summary maps the binding's rows", async () => {
    const rows = [
      {
        via: "ws",
        subject: "link",
        id: "AbCdEfGh",
        person: "Alice",
        country: "",
        opens: "7",
        first_at: "2026-12-01 09:00:00",
        last_at: "2026-12-02 09:00:00",
      },
      {
        via: "ws",
        subject: "nope",
        id: "x",
        person: "y",
        country: "",
        opens: 1,
        first_at: "2026-12-01 09:00:00",
        last_at: "2026-12-02 09:00:00",
      },
    ];
    const seen: { query: string }[] = [];
    const binding = {
      async query(req: { query: string }) {
        seen.push(req);
        return { data: rows };
      },
    } as unknown as AnalyticsSQLBinding;
    expect(await analyticsOpensReader(binding).summary(ID, {})).toEqual([
      {
        via: "ws",
        subject: "link",
        id: "AbCdEfGh",
        person: "Alice",
        country: null,
        opens: 7,
        first: Date.UTC(2026, 11, 1, 9),
        last: Date.UTC(2026, 11, 2, 9),
      },
    ]);
    expect(seen[0]?.query).toContain("GROUP BY");
  });

  it("reads the sixth blob as `from` only when it is an artifact id (4.11 item 10)", () => {
    const row = {
      timestamp: "2026-12-20 10:00:00",
      via: "ws",
      subject: "link",
      id: "AbCdEfGh",
      person: "Alice",
      country: "",
    };
    const from = "k3x9qv7m2p4a";
    expect(rowToEvent({ ...row, src: from } as never)).toMatchObject({ via: "ws", id: "AbCdEfGh", from });
    // A direct open (""), a row from before the sixth blob (absent), and anything that is not an id: no `from`.
    for (const src of ["", undefined, "NOT-AN-ID", 12, `${from}x`]) {
      expect(rowToEvent({ ...row, src } as never), String(src)).not.toHaveProperty("from");
    }
  });

  it("keeps a follow's opens apart from direct opens of the same id, in the rows and in the summary (4.11 item 10)", () => {
    const from = "k3x9qv7m2p4a" as ArtifactId;
    const row = {
      via: "agent",
      subject: "link",
      id: "AbCdEfGh",
      person: "Alice",
      country: "",
      opens: 5,
      first_at: "2026-12-03 00:00:00",
      last_at: "2026-12-04 00:00:00",
    };
    expect(rowToGroup({ ...row, src: from })).toMatchObject({ id: "AbCdEfGh", from, opens: 5 });
    expect(rowToGroup({ ...row, src: "" })).not.toHaveProperty("from");
    const t = (d: number) => Date.UTC(2026, 11, d);
    const base = { subject: "link" as const, id: "AbCdEfGh", person: "Alice", via: "agent" as const, country: null };
    expect(
      summarize([
        { ...base, opens: 2, first: t(1), last: t(2) },
        { ...base, from, opens: 5, first: t(3), last: t(4) },
      ]),
    ).toEqual([
      {
        subject: "link",
        id: "AbCdEfGh",
        person: "Alice",
        from,
        opens: 5,
        first: t(3),
        last: t(4),
        via: ["agent"],
        countries: [],
      },
      {
        subject: "link",
        id: "AbCdEfGh",
        person: "Alice",
        opens: 2,
        first: t(1),
        last: t(2),
        via: ["agent"],
        countries: [],
      },
    ]);
  });

  it("counts each share link's opens of this card (item B26): link_log's own row of the link, sampled rows by their weight", () => {
    const t = (d: number) => Date.UTC(2026, 11, d);
    const ann = "AbCdEfGh";
    const bob = "ZzYyXxWw";
    const g = (over: Partial<OpenGroup>): OpenGroup => ({
      subject: "link",
      id: ann,
      person: "Ann",
      via: "ws",
      country: "SK",
      opens: 1,
      first: t(1),
      last: t(2),
      ...over,
    });
    expect(
      linkOpens([
        // A sampled row stands for 10 opens; every via counts, a chat card's socket too (link_log's `opens`).
        g({ opens: 10 }),
        g({ country: "DE", opens: 2 }),
        g({ via: "chat", country: null }),
        g({ via: "data.json", country: null, opens: 3 }),
        g({ id: bob, person: "Bob", via: "agent", opens: 4 }),
        // Through card X (4.11 item 10): the id is a link of X, its open counts on X's link, not here.
        g({ id: bob, person: "Bob", from: "k3x9qv7m2p4a" as ArtifactId, opens: 5 }),
        // A member whose mid reads like Ann's link id (MID_RE is LINK_ID_RE): a member is no link.
        g({ subject: "member", person: "ann", opens: 7 }),
        // An id that is no link id.
        g({ id: "short", opens: 9 }),
      ]),
    ).toEqual({ [ann]: 16, [bob]: 4 });
    expect(linkOpens([])).toEqual({});
    // The summary's cut (OPENS_GROUPS_MAX groups, link_log's `cut`): the sums may be short, so there is no count.
    const many = Array.from({ length: OPENS_GROUPS_MAX }, (_, i) => g({ country: `C${i}` }));
    expect(linkOpens(many)).toBeNull();
    expect(linkOpens(many.slice(1))).toEqual({ [ann]: OPENS_GROUPS_MAX - 1 });
  });
});
