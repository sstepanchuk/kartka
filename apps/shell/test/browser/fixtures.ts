// Fixtures of the navigation browser probe (nav-probe.ts): the script that the probe puts into the shell page before
// shell.js runs (a fake socket and a record of the top history and the frames), the lab card's pages, and small
// images. Nothing here names a real host, person or token.

import { crc32, deflateSync } from "node:zlib";

/** A document as the fake socket seeds it. */
export type SeedDoc = { path: string; data: Record<string, unknown> };

/**
 * The owner's token in a card's `token` or in `secrets`: the token that the Worker gave this page (the shell asks
 * `/open/<id>` for it, decision 118; the fake socket sees the answer). `${A}~${OWNER_TOKEN}`: the follow token that
 * the Worker gave for `/open/<B>?via=<A>`.
 */
export const OWNER_TOKEN = "@owner";

/**
 * One card that the fake socket serves. `mode`: "refuse" answers `bye revoked` and closes with 4000 (every refusal of
 * ARCHITECTURE 4.11 item 7 looks so); "silent" opens and never answers. `token`: the only token it takes (else
 * `bye revoked`, as the server refuses a token that is not for this address), OWNER_TOKEN for one the Worker minted;
 * absent: any token.
 */
export type CardConfig = {
  rev: string;
  level: "view" | "data" | "owner";
  docs: SeedDoc[];
  mode?: "refuse" | "silent";
  token?: string;
};

/**
 * `cards`: by card id. `strict`: a socket for an id that is not there is refused; without it every socket gets the
 * first card (cases 1 to 17: any id, any token, as before). `secrets`: strings that no message to a page and no
 * top entry may hold (the root and follow tokens); the recorder lists each one it sees in `__probe.leaks`.
 */
type TopConfig = { cards: Record<string, CardConfig>; strict?: boolean; secrets?: string[] };

/**
 * Runs in the shell page before its own scripts (Page.addScriptToEvaluateOnNewDocument), only in the top document of
 * a card address (`/<id>/<token>/`, or an owner address `/open/<id>`, decision 118). It replaces WebSocket with a fake server that keeps each card's data in sessionStorage (so a
 * reload of the top page finds it again). It reads the card id from `/ws/<id>` and the token from the subprotocol
 * list. It records into `window.__probe`:
 * - `hist`: the top document's history calls, as [name, ms, state.i, url, state, active] (`active`:
 *   navigator.userActivation.isActive at the call), and its popstate events, as ["popstate", ms, state.i, hash,
 *   state, pathname, search];
 * - `frames`: card frames added, shown (the class `wait` removed), removed, any change of a frame's `src`, and the
 *   card boxes of 9.13 added, removed and their class changes ("box+", "box-", "box");
 * - `writes`: the ops of each write; `sockets`: each fake socket (`card`, `token`, `t0`, `readyState`);
 * - `posted`: the number of messages the top posted on a MessagePort; `leaks`: each secret seen in one of them or in a
 *   state given to pushState or replaceState;
 * - `minted`: each token the Worker's answers to the owner's token requests held (a fetch with `Kartka-Request:
 *   owner-token`), in order.
 * `__probe.reload(rev, id?)` sends a new version; `__probe.drop(rev, id?)` drops the sockets, and the next connect
 * gets `rev`; `__probe.delay[id] = ms` holds that card's `welcome` back.
 */
export function topScript(cfg: TopConfig): string {
  return `(() => {
  if (window !== window.top || !/^\\/(?:[a-z0-9]{12}\\/[^/]+\\/.*|open\\/[a-z0-9]{12}|(?:[a-z0-9-]*-)?[a-z0-9]{12}(?:\\/.*)?)$/.test(location.pathname)) return;
  const cfg = ${JSON.stringify(cfg)};
  const ids = Object.keys(cfg.cards);
  const KEY = "kartka-probe";
  const fp = ids.join(",") + (cfg.strict ? "!" : "");
  let st = null;
  try { st = JSON.parse(sessionStorage.getItem(KEY) || "null"); } catch {}
  if (!st || st.fp !== fp) {
    st = { fp, cards: {} };
    for (const id of ids) {
      const c = { rev: cfg.cards[id].rev, version: 1, seq: 0, docs: {} };
      for (const d of cfg.cards[id].docs) {
        c.seq++;
        c.docs[d.path] = { path: d.path, id: d.path.split("/").pop(), data: d.data, v: 1, seq: c.seq };
      }
      st.cards[id] = c;
    }
  }
  const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(st)); } catch {} };
  save();
  const now = () => Math.round(performance.now());
  const P = (window.__probe = { loadId: Math.random().toString(36).slice(2), hist: [], frames: [], writes: [], sockets: [], posted: 0, leaks: [], delay: {}, minted: [] });
  const OWNER = ${JSON.stringify(OWNER_TOKEN)};
  // The owner's token as the Worker gave it: the answer of each token request, read from a copy of the response.
  const pageFetch = window.fetch;
  window.fetch = function (input, init) {
    const r = pageFetch.apply(this, arguments);
    let asks = false;
    try { asks = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined)).get("Kartka-Request") === "owner-token"; } catch {}
    if (asks) r.then((res) => res.clone().json()).then((j) => { if (j && typeof j.token === "string") P.minted.push(j.token); }, () => {});
    return r;
  };
  /** The minted owner tokens (each without its "<A>~"), for OWNER in a card's token or in the secrets. */
  const owners = () => P.minted.map((t) => t.slice(t.lastIndexOf("~") + 1));
  const tokenOk = (want, got) => (want.includes(OWNER) ? owners().some((o) => want.replace(OWNER, o) === got) : want === got);
  const secretsNow = () => (cfg.secrets || []).flatMap((x) => (x.includes(OWNER) ? owners().map((o) => x.replace(OWNER, o)) : [x]));
  const leak = (where, v) => {
    const secrets = secretsNow();
    if (secrets.length === 0) return;
    let text = "";
    try { text = JSON.stringify(v) || ""; } catch { return; }
    for (const x of secrets) if (text.includes(x)) P.leaks.push([where, x, text.slice(0, 300)]);
  };

  const H = History.prototype;
  for (const name of ["pushState", "replaceState", "go", "back", "forward"]) {
    const f = H[name];
    H[name] = function (...a) {
      const state = name.endsWith("State") ? a[0] : null;
      if (state !== null) leak(name, state);
      let active = null;
      try { active = navigator.userActivation.isActive; } catch {}
      let copy = null;
      try { copy = state === null ? null : JSON.parse(JSON.stringify(state)); } catch {}
      P.hist.push([name, now(), state && typeof state === "object" ? state.i : a[0], name.endsWith("State") ? String(a[2] ?? "") : "", copy, active]);
      const r = f.apply(this, a);
      // A slow device: the top stays busy for P.slowGo ms after a traversal starts, so its popstate comes late.
      if (name === "go" && P.slowGo > 0) for (const t = performance.now(); performance.now() - t < P.slowGo; );
      return r;
    };
  }
  addEventListener("popstate", (e) => P.hist.push(["popstate", now(), e.state && e.state.i, location.hash, e.state, location.pathname, location.search]), true);
  const portPost = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (m, ...rest) {
    P.posted++;
    leak("port", m);
    return portPost.call(this, m, ...rest);
  };

  const framesIn = (n) => (n.localName === "iframe" ? [n] : n.querySelectorAll ? [...n.querySelectorAll("iframe")] : []);
  const isBox = (n) => n.localName === "div" && n.classList.contains("card");
  new MutationObserver((recs) => {
    for (const r of recs) {
      if (r.type === "childList") {
        for (const n of r.addedNodes) {
          if (isBox(n)) P.frames.push(["box+", now(), n.className]);
          for (const f of framesIn(n)) P.frames.push(["add", now(), f.getAttribute("src"), f.className]);
        }
        for (const n of r.removedNodes) {
          if (isBox(n)) P.frames.push(["box-", now(), n.className]);
          for (const f of framesIn(n)) P.frames.push(["remove", now(), f.getAttribute("src")]);
        }
      } else if (r.target.localName === "iframe") {
        if (r.attributeName === "src") P.frames.push(["src", now(), r.oldValue, r.target.getAttribute("src")]);
        else if (/\\bwait\\b/.test(r.oldValue || "") && !r.target.classList.contains("wait")) P.frames.push(["reveal", now(), r.target.getAttribute("src")]);
      } else if (isBox(r.target)) {
        P.frames.push(["box", now(), r.oldValue, r.target.className, r.target.querySelector("iframe")?.getAttribute("src") ?? null]);
      }
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "src"], attributeOldValue: true });

  const ct = (rev) => "1999999999." + (rev.replace(/[^a-z0-9]/g, "") + "aaaaaaaaaaaaaaaaaaaaaa").slice(0, 22);
  const ctExp = () => Date.now() + 24 * 3600 * 1000;
  const live = (c) => Object.values(c.docs).filter((d) => !d.deleted);
  const cardOf = (id) => (cfg.strict ? (cfg.cards[id] ? id : null) : cfg.cards[id] ? id : ids[0]);
  class FakeSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocol = "";
      this.readyState = 0;
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      const m = /\\/ws\\/([a-z0-9]{12})$/.exec(String(url));
      this.card = m ? m[1] : "";
      this.token = Array.isArray(protocols) ? String(protocols[1] ?? "") : "";
      this.t0 = now();
      P.sockets.push(this);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        // P.offline: the tab has no network; each new socket fails as a real one does (1006, no open).
        if (P.offline) {
          this.readyState = 3;
          if (this.onclose) this.onclose({ code: 1006 });
          return;
        }
        this.readyState = 1;
        if (this.onopen) this.onopen({});
      }, 10);
    }
    out(m, ms = 1) {
      setTimeout(() => { if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify(m) }); }, ms);
    }
    send(data) {
      if (this.readyState !== 1) return;
      const m = JSON.parse(data);
      const id = cardOf(this.card);
      const cc = id === null ? null : cfg.cards[id];
      if (cc && cc.mode === "silent") return;
      if (cc === null || cc.mode === "refuse" || (cc.token !== undefined && !tokenOk(cc.token, this.token))) {
        if (m.t !== "hello") return;
        this.out({ t: "bye", reason: "revoked" });
        setTimeout(() => this.drop(4000), 5);
        return;
      }
      const c = st.cards[id];
      if (m.t === "hello") {
        this.out({ t: "welcome", level: cc.level, person: "", version: c.version, rev: c.rev, ct: ct(c.rev), ctExp: ctExp(), seq: c.seq, docs: live(c), reset: true }, 1 + (P.delay[id] || 0));
      } else if (m.t === "write") {
        const results = [];
        for (const op of m.ops) {
          c.seq++;
          const prev = c.docs[op.path];
          const v = (prev ? prev.v : 0) + 1;
          const did = op.path.split("/").pop();
          if (op.op === "delete") c.docs[op.path] = { path: op.path, id: did, data: null, v, seq: c.seq, deleted: true };
          else c.docs[op.path] = { path: op.path, id: did, data: op.op === "update" && prev && prev.data ? Object.assign({}, prev.data, op.data) : op.data, v, seq: c.seq };
          results.push({ path: op.path, v, seq: c.seq });
        }
        P.writes.push(m.ops);
        save();
        this.out({ t: "ack", rid: m.rid, results });
      } else if (m.t === "sub") {
        const depth = m.collection.split("/").length + 1;
        const docs = live(c).filter((d) => d.path.startsWith(m.collection + "/") && d.path.split("/").length === depth);
        this.out({ t: "docs", rid: m.rid, collection: m.collection, seq: c.seq, docs });
      } else if (m.t === "ct_req") {
        this.out({ t: "ct", ct: ct(c.rev), exp: ctExp(), rev: c.rev });
      }
    }
    /** The server side ends the socket with this close code. */
    drop(code) {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      setTimeout(() => { if (this.onclose) this.onclose({ code }); }, 0);
    }
    close(code) {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.closedAt = now();
      setTimeout(() => { if (this.onclose) this.onclose({ code: code ?? 1000 }); }, 0);
    }
  }
  FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
  window.WebSocket = FakeSocket;
  const mine = (id) => P.sockets.filter((s) => s.readyState === 1 && (id === undefined || cardOf(s.card) === id));
  P.reload = (rev, id = ids[0]) => {
    const c = st.cards[id];
    c.rev = rev;
    c.version++;
    save();
    for (const s of mine(id)) s.out({ t: "reload", version: c.version, rev, ct: ct(rev), ctExp: ctExp() });
  };
  P.drop = (rev, id = ids[0]) => {
    if (rev) { const c = st.cards[id]; c.rev = rev; c.version++; save(); }
    for (const s of mine(id)) {
      s.readyState = 3;
      setTimeout(() => { if (s.onclose) s.onclose({ code: 1006 }); }, 0);
    }
  };
})();`;
}

/**
 * The lab card: 120 rows from the data, three zoomable photos (and one in a fixed bar), tabs by pushState, a page
 * dialog, links, a view by `location.hash =`, and an overlay with its own Esc.
 */
export const LAB_ROWS = 120;

export function labSeed(): SeedDoc[] {
  const docs: SeedDoc[] = [];
  for (let k = 1; k <= LAB_ROWS; k++) {
    const id = `r${String(k).padStart(3, "0")}`;
    docs.push({ path: `rows/${id}`, data: { label: `Row ${k}`, done: false } });
  }
  return docs;
}

/**
 * index.html of the lab card. `later` (a new version): a 200 px block above the gallery, so the same row sits lower
 * in the page, and the rows render 300 ms after the data, as a slow page would. Restore must then follow the row, not
 * the old scrollY.
 */
export function labPage(later: boolean): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lab</title>
<style>
body{margin:0;font:16px/1.4 sans-serif}
#top{height:300px;margin:0;padding:12px;box-sizing:border-box;background:#c00;color:#fff}
#news{height:200px;background:#ffd}
.g img{width:110px;height:80px;object-fit:cover;margin:4px}
.row{height:40px;margin:0;padding:0 12px;box-sizing:border-box;border-bottom:1px solid #ccc;display:flex;align-items:center;gap:8px}
#tab2{display:none;padding:12px;background:#eef}
body.t2 #tab2{display:block}
#end{height:600px}
#bar{position:fixed;left:0;right:0;bottom:0;height:44px;background:#222;display:flex;gap:6px;align-items:center;padding:0 6px}
#bar a,#bar button,#bar2 button{color:#fff;background:#444;border:0;padding:6px 8px;font:14px sans-serif;text-decoration:none}
#bar2{position:fixed;left:0;right:0;bottom:44px;height:44px;background:#333;display:flex;gap:6px;align-items:center;padding:0 6px}
#bar2 img{width:40px;height:30px}
.ov{position:fixed;left:20%;right:20%;top:20%;bottom:30%;background:#fff;border:2px solid #000}
</style></head><body>
<header id="top"><h1>Lab${later ? ", new version" : ""}</h1></header>
${later ? '<div id="news">New in this version</div>' : ""}
<div class="g"><img id="p0" src="p0.png" alt="Red photo" data-k-zoom="g"><img id="p1" src="p1.png" alt="Green photo" data-k-zoom="g"><img id="p2" src="p2.png" alt="Blue photo" data-k-zoom="g"></div>
<section id="tab2">Tab two</section>
<dialog id="dlg"><p>A page dialog</p><button id="dlg-close" type="button">Close</button></dialog>
<div id="list"></div>
<h2 id="sec">Section</h2>
<div id="end"></div>
<nav id="bar2"><button id="hash-open" type="button">Hash</button><button id="hash-close" type="button">Hash back</button><button id="ov-open" type="button">Overlay</button><img id="pbar" src="p0.png" alt="Bar photo" data-k-zoom="bar"></nav>
<nav id="bar"><button id="tab" type="button">Tab 2</button><button id="push1" type="button">Push</button><a id="sec-link" href="#sec">Section</a><a id="other" href="other.html#o2">Other</a><button id="dlg-open" type="button">Dialog</button></nav>
<script>
window.__frameId = Math.random().toString(36).slice(2);
window.__log = [];
window.__rows = 0;
// The scroll at the moment rt sends nav.ready: the shell shows this frame on it, so the first paint the person sees
// has this place (rt restores in a ResizeObserver callback, before the paint of that frame).
window.__ready = null;
// Pointer, click, key and dialog events with their targets, for a failure report.
window.__ev = [];
for (const t of ["pointerdown", "pointerup", "click", "keydown", "close", "cancel"]) {
  addEventListener(t, (e) => {
    const el = e.target;
    const name = el.id || el.getAttribute?.("aria-label") || (el.localName ? el.localName + (el.className ? "." + el.className : "") + (el.closest?.("dialog") ? " in dialog" : "") : "window");
    window.__ev.push([Math.round(performance.now()), t, name, Math.round(e.clientX ?? -1), Math.round(e.clientY ?? -1)]);
    if (window.__ev.length > 200) window.__ev.splice(0, 100);
  }, true);
}
// One scroll sample a frame, in a task after the frame's paint: a sample in the animation-frame callback comes before
// the layout and the ResizeObserver callbacks of that frame, so it may show a place that was never painted.
window.__samples = [];
(function tick() {
  requestAnimationFrame(() => {
    setTimeout(() => {
      const s = window.__samples;
      s.push([performance.timeOrigin + performance.now(), Math.round(scrollY)]);
      if (s.length > 1200) s.splice(0, 600);
    });
    tick();
  });
})();
const post = MessagePort.prototype.postMessage;
MessagePort.prototype.postMessage = function (m, ...rest) {
  if (window.__ready === null && m && m.method === "nav.ready") window.__ready = Math.round(scrollY);
  return post.call(this, m, ...rest);
};
addEventListener("popstate", (e) => {
  __log.push(["popstate", location.hash, e.state]);
  document.body.classList.toggle("t2", !!(e.state && e.state.tab === 2));
});
addEventListener("hashchange", () => __log.push(["hashchange", location.hash]));
document.getElementById("tab").onclick = () => {
  history.pushState({ tab: 2 }, "", "#tab2");
  document.body.classList.add("t2");
};
let c = 0;
document.getElementById("push1").onclick = () => history.pushState({ c: ++c }, "", "#c" + c);
document.getElementById("dlg-open").onclick = () => document.getElementById("dlg").showModal();
document.getElementById("dlg-close").onclick = () => document.getElementById("dlg").close();
// A view of the page's own through the native fragment (location.hash =), closed with history.back().
document.getElementById("hash-open").onclick = () => { location.hash = "#h2"; };
document.getElementById("hash-close").onclick = () => history.back();
// An overlay of the page's own with its own Esc: no history call, no preventDefault.
document.getElementById("ov-open").onclick = () => {
  const o = document.createElement("div");
  o.id = "ov";
  o.className = "ov";
  o.textContent = "Overlay";
  document.body.append(o);
};
addEventListener("keydown", (e) => { if (e.key === "Escape") document.getElementById("ov")?.remove(); });
const list = document.getElementById("list");
(async () => {
  const db = await kartka.use("db");
  if (!db) return;
  db.collection("rows").onSnapshot((snap) => {
    const paint = () => {
      // Rows update in place by id (the guide's rule), so scroll anchoring keeps the visible row still.
      for (const d of snap.docs) {
        let row = document.getElementById(d.id);
        if (!row) {
          row = document.createElement("p");
          row.id = d.id;
          row.className = "row";
          const box = document.createElement("input");
          box.type = "checkbox";
          box.onchange = () => db.doc("rows/" + d.id).set({ label: row.lastChild.textContent, done: box.checked });
          row.append(box, document.createElement("span"));
          list.append(row);
        }
        row.lastChild.textContent = d.data().label;
        row.firstChild.checked = !!d.data().done;
      }
      window.__rows = snap.docs.length;
    };
    if (${later ? "true" : "false"} && window.__rows === 0) setTimeout(paint, 300);
    else paint();
  });
})();
</script></body></html>
`;
}

/** other.html of the lab card: another file of the same card. */
export function otherPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Other</title>
<style>body{margin:0;font:16px sans-serif}#o1{height:1500px;margin:0}#o2{margin:0}#tail{height:1500px}</style></head><body>
<h1 id="o1">Other file</h1><h2 id="o2">Part two</h2><div id="tail"></div><a id="home" href="index.html">Home</a>
<script>
window.__frameId = Math.random().toString(36).slice(2);
window.__log = [];
addEventListener("popstate", (e) => __log.push(["popstate", location.hash, e.state]));
</script></body></html>
`;
}

// -------------------------------------------------------------------------------------------------------------
// Cards for moving between cards (ARCHITECTURE 9.13; DEV 2, cases 18 to 25)

/** The rows of the list card A, and of the recipes card B. */
const LIST_ROWS = 120;
const RECIPE_ROWS = 80;
/** The recipes card adds the row `borscht` this long after it loads, as a page that renders after its data would. */
export const BORSCHT_MS = 1500;

/**
 * What every card of the deck cases records, in its own frame: `__frameId` (a new frame gets a new one), the port
 * message (`__portMsgs`, as JSON) and the port itself (`__port`), so a page script can post on it as rt does
 * (case 25), the page's popstate and hashchange log, and rt's row marks (`__hits`).
 */
const DECK_SPY = `<script>
window.__frameId = Math.random().toString(36).slice(2);
window.__log = [];
window.__portMsgs = [];
window.__port = null;
addEventListener("message", (e) => {
  if (e.data && e.data.kartka === "port") { __portMsgs.push(JSON.stringify(e.data)); window.__port = e.ports[0] || null; }
});
addEventListener("popstate", (e) => __log.push(["popstate", location.hash, e.state]));
addEventListener("hashchange", () => __log.push(["hashchange", location.hash]));
// Each mark of rt's row hit (data-k-hit on and off), with the row's middle against the viewport's middle.
window.__hits = [];
new MutationObserver((recs) => {
  for (const r of recs) {
    const b = r.target.getBoundingClientRect();
    __hits.push({ t: Math.round(performance.now()), id: r.target.id, hit: r.target.hasAttribute("data-k-hit"), mid: Math.round(b.top + b.height / 2 - innerHeight / 2) });
  }
}).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["data-k-hit"] });
</script>`;

const DECK_STYLE = `<style>
body{margin:0;font:16px/1.4 sans-serif}
header{height:200px;margin:0;padding:12px;box-sizing:border-box;background:#06c;color:#fff}
.row{height:40px;margin:0;padding:0 12px;box-sizing:border-box;border-bottom:1px solid #ccc;display:flex;align-items:center}
#end{height:400px}
#top{position:fixed;left:0;right:0;top:0;height:40px;background:#eee;display:flex;align-items:center;padding:0 6px}
#bar{position:fixed;left:0;right:0;bottom:0;height:44px;background:#222;display:flex;gap:6px;align-items:center;padding:0 6px}
#bar a,#bar button{color:#fff;background:#444;border:0;padding:6px 8px;font:14px sans-serif;text-decoration:none}
</style>`;

const rows = (prefix: string, n: number): string => {
  let out = "";
  for (let k = 1; k <= n; k++)
    out += `<p class="row" id="${prefix}${String(k).padStart(3, "0")}">${prefix.toUpperCase()} row ${k}</p>`;
  return out;
};

/**
 * The list card A: a long list, a text field, and links to the recipes card B at the row `borscht`, to C, to a
 * refusing card R, to a silent card S, to B with target="_blank", and to its own row a050. The field and the links
 * sit in fixed bars, so a tap on them does not scroll the page. In the top bar four more links to B (case 26): one
 * whose own handler stops the click's propagation, one whose parent sets `cancelBubble`, one in an open shadow root,
 * and one whose `onclick` returns false (rt does not see that cancel). The first two handlers record the event's
 * `defaultPrevented` in `__seen`.
 */
export function listPage(ids: { b: string; c: string; r: string; s: string; self: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shopping   list</title>${DECK_STYLE}${DECK_SPY}</head><body>
<div id="top"><input id="word" type="text" aria-label="Word"> <a id="to-b-stop" href="kartka:${ids.b}#borscht">Bs</a> <span id="row-stop"><a id="to-b-anc" href="kartka:${ids.b}">Ba</a></span> <span id="host"></span> <a id="to-b-false" href="kartka:${ids.b}#beets">Bf</a></div>
<header><h1>Shopping list</h1></header>
${rows("a", LIST_ROWS)}
<div id="end"></div>
<nav id="bar"><a id="to-b" href="kartka:${ids.b}#borscht">B</a><a id="to-c" href=" kartka:${ids.c} ">C</a><a id="to-r" href="kartka:${ids.r}">R</a><a id="to-s" href="kartka:${ids.s}">S</a><a id="to-b-blank" href="kartka:${ids.b}" target="_blank">B+</a><a id="to-self" href="kartka:${ids.self}#a050">Me</a><button id="view" type="button">V</button></nav>
<script>
let v = 0;
document.getElementById("view").onclick = () => history.pushState({ v: ++v }, "", "#v" + v);
window.__seen = [];
document.getElementById("to-b-stop").addEventListener("click", (e) => { __seen.push(e.defaultPrevented); e.stopPropagation(); });
document.getElementById("row-stop").addEventListener("click", (e) => { __seen.push(e.defaultPrevented); e.cancelBubble = true; });
document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<a href="kartka:${ids.b}#borscht">Bsh</a>';
document.getElementById("to-b-false").onclick = () => false;
</script></body></html>
`;
}

/**
 * The recipes card B: rows, the row `borscht` that a script adds BORSCHT_MS after load (after row b040), a button
 * that opens a view by pushState, and links to C and back to A at row a030. The page records when the row came,
 * when it got and lost `data-k-hit`, where it was in the viewport then, and how many animations ran.
 */
export function recipesPage(ids: { a: string; c: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Recipes</title>${DECK_STYLE}${DECK_SPY}</head><body>
<header><h1>Recipes</h1></header>
${rows("b", RECIPE_ROWS)}
<div id="end"></div>
<nav id="bar"><a id="to-c" href="kartka:${ids.c}">C</a><a id="to-a" href="kartka:${ids.a}#a030">A</a><button id="view" type="button">V</button></nav>
<script>
let v = 0;
document.getElementById("view").onclick = () => history.pushState({ v: ++v }, "", "#v" + v);
window.__row = { at: null, marks: [] };
setTimeout(() => {
  const row = document.createElement("p");
  row.id = "borscht";
  row.className = "row";
  row.textContent = "Borscht";
  document.getElementById("b040").after(row);
  window.__row.at = performance.now();
  new MutationObserver(() => {
    const r = row.getBoundingClientRect();
    window.__row.marks.push({
      t: performance.now(),
      hit: row.hasAttribute("data-k-hit"),
      outline: row.style.getPropertyValue("outline"),
      mid: Math.round(r.top + r.height / 2 - innerHeight / 2),
      anims: document.getAnimations().length,
      reduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
    });
  }).observe(row, { attributes: true, attributeFilter: ["data-k-hit"] });
}, ${BORSCHT_MS});
</script></body></html>
`;
}

/** Card C: a short card with a link back to A. */
export function plainPage(ids: { a: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Card C</title>${DECK_STYLE}${DECK_SPY}</head><body>
<header><h1>Card C</h1></header>
${rows("c", 30)}
<nav id="bar"><a id="to-a" href="kartka:${ids.a}">A</a></nav>
</body></html>
`;
}

/**
 * Case 39 (item B7): outside links, each with what a page's handler does with its click. `__mark` names this document,
 * so a frame that left it (a native navigation) shows. The document handler stops only the click of `#o-doc`; it runs
 * after rt's capture listener, as a page's own handler does.
 */
export function outsidePage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Outside links</title>
<style>body{margin:0;font:18px system-ui}a,#o-host{display:block;margin:6px 16px;padding:8px}</style>
<script>
window.__mark = Math.random().toString(36).slice(2);
document.addEventListener("click", (e) => { if (e.target.id === "o-doc") e.stopPropagation(); });
addEventListener("DOMContentLoaded", () => {
  const $ = (id) => document.getElementById(id);
  $("o-cancel").addEventListener("click", (e) => e.preventDefault());
  $("o-stop").addEventListener("click", (e) => e.stopPropagation());
  $("o-false").onclick = (e) => { e.stopPropagation(); return false; };
  $("o-imm").addEventListener("click", (e) => e.stopImmediatePropagation());
  $("o-imm-cancel").addEventListener("click", (e) => { e.stopImmediatePropagation(); e.preventDefault(); });
  $("o-host").attachShadow({ mode: "open" }).innerHTML = '<style>a{display:block;padding:8px}</style><a href="https://example.com/shadow">In a shadow root</a>';
});
</script></head><body>
<a id="o-plain" href="https://example.com/plain">Plain</a>
<a id="o-blank" href="https://example.com/blank" target="_blank">target=_blank</a>
<a id="o-cancel" href="https://example.com/cancel">Cancelled</a>
<a id="o-stop" href="https://example.com/stop">Stopped on the link</a>
<a id="o-doc" href="https://example.com/doc">Stopped on document</a>
<a id="o-false" href="https://example.com/false">Stopped, and its onclick returns false</a>
<a id="o-imm" href="https://example.com/imm">stopImmediatePropagation</a>
<a id="o-imm-cancel" href="https://example.com/imm-cancel">stopImmediatePropagation, then preventDefault</a>
<div id="o-host"></div>
<a id="o-dl" href="https://example.com/dl.zip" download>A download</a>
</body></html>
`;
}

/**
 * Case 40 (item B24): a page that keeps state in its Web Storage. `__at` is what it read at parse time (rt fills both
 * areas from the frame's name before the page runs); `__se` the storage events it got.
 */
export function storagePage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Storage</title>
<script>
window.__at = { n: localStorage.getItem("n"), s: sessionStorage.getItem("s"), keys: Object.keys(localStorage).sort() };
window.__se = [];
addEventListener("storage", (e) => __se.push([e.key, e.oldValue, e.newValue, e.storageArea === localStorage]));
</script></head><body><p>Storage</p></body></html>
`;
}

/** A solid-colour PNG, `w` by `h`. */
export function png(w: number, h: number, rgb: [number, number, number]): Buffer {
  const line = w * 3 + 1;
  const raw = Buffer.alloc(line * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * line + 1 + x * 3);
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * The owner's edit of the car page's photo overlay (ARCHITECTURE 9.12; DEV 2, case 3): a push when it opens,
 * a close on popstate, and the close button calls history.back(). Its own Esc still calls close() directly. Throws
 * if the page changed so that the edit no longer applies.
 */
export function carNavEdit(html: string): string {
  const edits: [string, string][] = [
    [
      "function close(){removeEventListener('keydown',key);",
      "function close(){removeEventListener('popstate',close);removeEventListener('keydown',key);",
    ],
    ["x.onclick=close;", "x.onclick=()=>history.back();"],
    [
      "show(i);x.focus({preventScroll:true})}",
      "show(i);x.focus({preventScroll:true});history.pushState({view:1},'');addEventListener('popstate',close)}",
    ],
  ];
  let out = html;
  for (const [from, to] of edits) {
    if (out.split(from).length !== 2)
      throw new Error(`car page: the edit anchor ${JSON.stringify(from)} is not there once`);
    out = out.replace(from, to);
  }
  return out;
}
