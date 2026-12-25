// contracts/quotas.ts (U4): the quota table is the one home of every quota's number (CODEMAP rule 7), so no
// enforcer holds a copy to check. What still quotes it is checked here: the client pacers' copies in proto pacing.ts
// (kept apart for the browser's bytes), and the words of the guide's limits topic and of the rate_limited hint.
import { OPS_PER_SECOND_MAX, SUBS_PER_SECOND_MAX, WRITES_PER_SECOND_MAX } from "@kartka/proto/data";
import { RATE_WINDOW_MS, SOCKET_RATE } from "@kartka/proto/pacing";
import { CT_REQ_INTERVAL_MS } from "@kartka/proto/ws";
import { describe, expect, it } from "vitest";
import { LINK_RATE_LIMIT, LINK_RATE_PERIOD_S, QUOTAS, RETRY_AFTER_S } from "../../src/contracts/quotas.ts";
import { UPLOAD_KEEP_MS } from "../../src/contracts/space-rpc.ts";
import { guideText } from "../../src/mcp/guide.ts";
import { ERROR_HINTS } from "../../src/mcp/errors.ts";

const GB = 1024 ** 3;

describe("the quota table", () => {
  it("the four link budgets: LINK_RATE_LIMIT per LINK_RATE_PERIOD_S, Retry-After RETRY_AFTER_S; the panel's in the binding only", () => {
    expect([LINK_RATE_LIMIT, LINK_RATE_PERIOD_S, RETRY_AFTER_S]).toEqual([60, 60, 60]);
    for (const q of [QUOTAS.link_read, QUOTAS.link_follow, QUOTAS.link_preview, QUOTAS.link_links]) {
      expect([q.window, q.max, q.refusal, q.retryAfterS]).toEqual([60_000, 60, "rate_limited", 60]);
    }
    expect(QUOTAS.link_links.enforcers).toEqual(["binding"]);
    for (const q of [QUOTAS.link_read, QUOTAS.link_follow, QUOTAS.link_preview])
      expect(q.enforcers).toEqual(["binding", "do_memory"]);
  });

  it("the numbers of today: hold, the MCP caps, the Space caps in the staging window", () => {
    expect([QUOTAS.hold.max, QUOTAS.mcp_result.max, QUOTAS.mcp_error.max]).toEqual([
      2 * 25 * 1024 * 1024 + 8 * 1024 * 1024,
      24 * 1024,
      10_000,
    ]);
    // A spent hold budget is `busy` (503 unavailable), retried after seconds, not the minute of a rate limit.
    expect([QUOTAS.hold.refusal, QUOTAS.hold.retryAfterS]).toEqual(["busy", 5]);
    expect([QUOTAS.space_uploads.max, QUOTAS.space_upload_bytes.max]).toEqual([500, 2 * GB]);
    expect([QUOTAS.space_uploads.window, QUOTAS.space_upload_bytes.window]).toEqual([UPLOAD_KEEP_MS, UPLOAD_KEEP_MS]);
  });

  it("the socket rows: one window for the three counters (the DO counts them together), and the client pacers' copies", () => {
    expect([QUOTAS.socket_ops.window, QUOTAS.socket_subs.window]).toEqual([
      QUOTAS.socket_writes.window,
      QUOTAS.socket_writes.window,
    ]);
    expect(QUOTAS.socket_ct.window).toBe(CT_REQ_INTERVAL_MS);
    // The client pacers' copies (AnswerPacer, the shell): the same window and caps as the DO's rows.
    expect(QUOTAS.socket_writes).toMatchObject({ window: RATE_WINDOW_MS, max: SOCKET_RATE.write.messages });
    expect(QUOTAS.socket_ops).toMatchObject({ window: RATE_WINDOW_MS, max: SOCKET_RATE.write.units });
    expect(QUOTAS.socket_subs).toMatchObject({ window: RATE_WINDOW_MS, max: SOCKET_RATE.sub.messages });
    expect([QUOTAS.socket_writes.max, QUOTAS.socket_ops.max, QUOTAS.socket_subs.max]).toEqual([
      WRITES_PER_SECOND_MAX,
      OPS_PER_SECOND_MAX,
      SUBS_PER_SECOND_MAX,
    ]);
  });

  it("the guide's limits topic and the rate_limited hint quote the table, word for word", () => {
    const n = (v: number) => v.toLocaleString("en-US");
    const limits = guideText("limits");
    expect(limits).toContain(`One tool answer is at most ${QUOTAS.mcp_result.max / 1024} KB`);
    expect(limits).toContain(
      `${QUOTAS.upload_bytes.max / GB} GB and ${n(QUOTAS.upload_files.max)} files; documents that pages change, ${n(QUOTAS.page_rows.max)}`,
    );
    expect(limits).toContain(
      `Per person: ${QUOTAS.space_uploads.max} uploads and ${QUOTAS.space_upload_bytes.max / GB} GB declared with kartka_upload in 24 hours`,
    );
    expect(ERROR_HINTS["rate_limited"]).toBe(
      `An upload ceiling is reached: ${QUOTAS.upload_bytes.max / GB} GB or ${n(QUOTAS.upload_files.max)} files per artifact per UTC day, or ` +
        `${QUOTAS.space_uploads.max} uploads or ${QUOTAS.space_upload_bytes.max / GB} GB per person in 24 hours.`,
    );
  });
});
