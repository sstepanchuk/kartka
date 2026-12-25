// Sockets on the link: two of them, a write from one seen on the other, and the end of a revoked or forged link.

import { defineCheck, forgedLink } from "../context.ts";
import { dataOf, docsOf, expect, findDoc, isObj, need, snippet } from "../expect.ts";
import { DOC_MCP, DOC_PAGE, MARKER, PERSON, RUN } from "../fixtures.ts";

export const open = defineCheck("ws: two sockets open with kartka.v1", async (c) => {
  const id = need(c.state.id, "artifact id");
  const token = need(c.state.linkToken, "link token");
  c.state.a = await c.openSocket(id, token);
  c.state.b = await c.openSocket(id, token);
  for (const s of [c.state.a, c.state.b])
    expect(s.ws.protocol === "kartka.v1", `subprotocol is ${JSON.stringify(s.ws.protocol)}`);
  return "2 sockets";
});

export const welcome = defineCheck("ws: hello -> welcome on both", async (c) => {
  const a = need(c.state.a, "socket A");
  const b = need(c.state.b, "socket B");
  a.send({ t: "hello" });
  b.send({ t: "hello" });
  const wa = await a.next("welcome");
  const wb = await b.next("welcome");
  const rev = wa["rev"];
  expect(typeof rev === "string" && /^v1-[a-z0-9]{8}$/.test(rev), `A: rev ${JSON.stringify(rev)} is not v1-<8>`);
  for (const [w, n] of [
    [wa, "A"],
    [wb, "B"],
  ] as const) {
    expect(w["level"] === "data", `${n}: level ${String(w["level"])}, want data`);
    expect(w["person"] === PERSON, `${n}: person ${JSON.stringify(w["person"])}`);
    expect(w["version"] === 1, `${n}: version ${String(w["version"])}`);
    expect(w["rev"] === rev, `${n}: rev ${String(w["rev"])}, A got ${rev}`);
    expect(typeof w["ct"] === "string" && w["ct"] !== "", `${n}: no content token`);
    c.secrets.add(String(w["ct"]));
    const exp = Number(w["ctExp"]);
    expect(exp > Date.now() + 23 * 3600_000, `${n}: ctExp ${String(w["ctExp"])} is under 23 h away`);
    expect(findDoc(docsOf(w), DOC_MCP) !== undefined, `${n}: snapshot lacks ${DOC_MCP} written over MCP`);
  }
  c.state.rev = rev;
  c.state.ct = String(wa["ct"]);
  return `level data, rev ${rev}, ${docsOf(wa).length} docs in snapshot, seq ${String(wa["seq"])}`;
});

export const write = defineCheck("ws: write on A -> ack on A, changes on B", async (c) => {
  const a = need(c.state.a, "socket A");
  const b = need(c.state.b, "socket B");
  need(c.state.ct, "welcome");
  a.send({
    t: "write",
    rid: 1,
    wid: `smoke-${RUN}.1`,
    ops: [{ op: "set", path: DOC_PAGE, data: { from: "socket", marker: MARKER } }],
  });
  const ack = await a.next("ack");
  expect(ack["rid"] === 1, `ack rid ${String(ack["rid"])}`);
  expect(ack["error"] === undefined, `ack error ${String(ack["error"])}`);
  const results = Array.isArray(ack["results"]) ? ack["results"].filter(isObj) : [];
  expect(
    results[0]?.["path"] === DOC_PAGE && results[0]["v"] === 1,
    `ack results ${snippet(JSON.stringify(ack["results"]))}`,
  );
  const changes = await b.next("changes");
  const doc = findDoc(docsOf(changes), DOC_PAGE);
  expect(doc !== undefined && dataOf(doc)["marker"] === MARKER, `B's changes lack ${DOC_PAGE}`);
  expect(!a.messages.some((m) => m["t"] === "changes"), "A got changes for its own write");
  return `ack v1 seq ${String(results[0]["seq"])}; B got changes`;
});

export const bye = defineCheck("ws: bye revoked and close 4000 on both", async (c) => {
  const a = need(c.state.a, "socket A");
  const b = need(c.state.b, "socket B");
  const out: string[] = [];
  for (const [s, n] of [
    [a, "A"],
    [b, "B"],
  ] as const) {
    const bye = await s.next("bye");
    expect(bye["reason"] === "revoked", `${n}: bye ${String(bye["reason"])}`);
    const { code } = await s.waitClosed();
    expect(code === 4000, `${n}: close ${code}, want 4000`);
    out.push(`${n} bye revoked, 4000`);
  }
  return out.join("; ");
});

export const forgedLinkToken = defineCheck(
  "ws: a forged link token ends at once: 101, bye revoked, 4000",
  async (c) => {
    const { id, token } = forgedLink(need(c.state.linkUrl, "link"));
    const s = await c.openSocket(id, token);
    const bye = await s.next("bye");
    expect(bye["reason"] === "revoked", `bye ${String(bye["reason"])}`);
    const { code } = await s.waitClosed();
    expect(code === 4000, `close ${code}, want 4000`);
    return "bye revoked, 4000 (the answer of a dead link, decision 119)";
  },
);
