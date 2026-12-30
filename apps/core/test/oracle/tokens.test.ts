/// <reference types="vite/client" />
// Oracles of the token and address grammar (CODEMAP 8, the oracles): the frozen copies (./frozen, vendor.ts) against
// the live code, on thousands of seeded hostile strings. A rewrite (U1, U5) must keep every answer. Each family also
// checks a floor of cases per outcome class, so the generators keep reaching every branch. Then the MACs: a token
// minted by either side verifies on both and has the same bytes (the MAC messages are frozen), and a MAC of one kind
// never verifies as another kind under one shared secret.

import { describe, expect, it } from "vitest";
import * as live from "./live-tokens.ts";
import * as liveSiteAddress from "@kartka/site/address";
import * as liveHosts from "@kartka/site/hosts";
import { cardPath as protoCardPath, pagePath as protoPagePath } from "@kartka/proto/address";
import { guardConsole } from "../support/console-guard.ts";
import * as old from "./frozen/apps/core/src/tokens.ts";
import * as oldHosts from "./frozen/apps/core/src/hosts.ts";
import { importAllowed, specifiers } from "./imports.ts";
import {
  artifactId,
  BASE_SEED,
  cases,
  Floor,
  hostileExp,
  linkId,
  memberId,
  mutate,
  outcome,
  refInput,
  Rng,
  show,
  tokenish,
} from "./gen.ts";

guardConsole();

const FROZEN = import.meta.glob("./frozen/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;
const SOURCE = JSON.parse(
  (
    import.meta.glob("./frozen/SOURCE.json", { query: "?raw", import: "default", eager: true }) as Record<
      string,
      string
    >
  )["./frozen/SOURCE.json"]!,
) as { sha: string; files: Record<string, string> };

async function sha256(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const at = (name: string, i: number): string => `${name} case ${i} (seed ${BASE_SEED})`;

describe("the frozen copies", () => {
  it("are the files vendor.ts wrote, unedited, from one commit", async () => {
    const paths = Object.keys(FROZEN)
      .map((k) => k.slice("./frozen/".length))
      .sort();
    expect(paths).toEqual(Object.keys(SOURCE.files));
    for (const p of paths) {
      const text = FROZEN[`./frozen/${p}`]!;
      expect(await sha256(text), p).toBe(SOURCE.files[p]);
      expect(text.startsWith(`// FROZEN: ${p} at ${SOURCE.sha},`), p).toBe(true);
    }
  });

  it("import nothing live but the generated config", () => {
    for (const [key, text] of Object.entries(FROZEN)) {
      const path = key.slice("./frozen/".length);
      for (const spec of specifiers(text))
        expect(importAllowed("apps/core/test/oracle/frozen", path, spec, SOURCE.files), `${path} imports ${spec}`).toBe(
          true,
        );
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Shapes

describe("tokenShape, splitFollowToken, isPathTokenShape", () => {
  it("answer alike on hostile token strings", () => {
    const r = Rng.for("shape");
    const floor = new Floor();
    const n = cases(20_000);
    for (let i = 0; i < n; i++) {
      const t = tokenish(r);
      const a = old.tokenShape(t);
      expect(live.tokenShape(t), at("tokenShape", i)).toBe(a);
      expect(show(live.splitFollowToken(t)), at("splitFollowToken", i)).toBe(show(old.splitFollowToken(t)));
      expect(live.isPathTokenShape(a), at("isPathTokenShape", i)).toBe(old.isPathTokenShape(a));
      floor.add(String(a));
      const f = old.splitFollowToken(t);
      if (f !== null) floor.add(`follow:${f.rootKind}`);
    }
    expect(
      floor.missing(["link", "owner", "content", "view", "follow", "null", "follow:link", "follow:owner"], cases(200)),
    ).toEqual([]);
  });

  it("a link id that starts with o or v, or is all digits, keeps its kind", () => {
    const r = Rng.for("shape-edges");
    for (let i = 0; i < cases(2000); i++) {
      for (const id of [
        `o${r.chars("abc", 7)}`,
        `vm${r.chars("abc", 6)}`,
        `vl${r.chars("abc", 6)}`,
        r.chars("123456789", 8),
      ]) {
        const t = `${id}.${r.chars("ABCDEFGHIJKLMNOPQRSTUVWXYZ", 22)}`;
        expect(live.tokenShape(t), at("edge", i)).toBe(old.tokenShape(t));
        const e = hostileExp(r);
        const three = `${id}.${e}.${r.chars("ABCDEFGHIJKLMNOPQRSTUVWXYZ", 22)}`;
        expect(live.tokenShape(three), at("edge3", i)).toBe(old.tokenShape(three));
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// References

/**
 * Item B2 (decision 118: an owner token never stands in an address), the one approved difference of parseRef: an old
 * ref with an owner token (`/<id>/o…/`, or `/<B>/<A>~o…/` through another card) is the bare id of its path's card,
 * and a link or follow ref no longer says `tokenKind` (it is always a link token now).
 */
/**
 * Decision 128: the shell host's addresses grow forms that the frozen code has no answer for. A signed-in address
 * `/<slug>-<id>` or `/<id>`, with `/<place>` after either (proto cardPath), is the card's own ref (`open`); so a second
 * segment that is not near a token is a place, and such a path is no link any more. A link or follow path may have a
 * place after its token. On those URLs the site tests (packages/site/test/address.test.ts) pin the live answer; on
 * every other input it is the frozen one.
 */
function d128New(input: string): boolean {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.hostname !== liveHosts.HOST.shell || u.port !== "" || u.username !== "")
    return false;
  const segs = u.pathname.split("/").slice(1);
  if (protoCardPath(segs) !== null) return true;
  const n = segs.length;
  return protoPagePath(segs) !== null && !(n === 2 || (n === 3 && ["", "data.json", "index.md"].includes(segs[2]!)));
}

function b2Ref(ref: ReturnType<typeof old.parseRef>): unknown {
  if (ref === null || (ref.kind !== "link" && ref.kind !== "follow")) return ref;
  if (ref.tokenKind === "owner") return { kind: "id", id: ref.id };
  const { tokenKind: _, ...rest } = ref;
  return rest;
}

describe("parseRef", () => {
  it("answers alike on ids and URLs near the shell host, with item B2's owner refs mapped", () => {
    const r = Rng.for("ref");
    const floor = new Floor();
    const n = cases(20_000);
    for (let i = 0; i < n; i++) {
      const input = refInput(r, liveHosts.HOST.shell);
      if (d128New(input)) {
        floor.add("d128 new form");
        continue;
      }
      const a = outcome(() => old.parseRef(input));
      const want = "ok" in a ? { ok: b2Ref(a.ok) } : a;
      expect(show(outcome(() => live.parseRef(input))), at("parseRef", i)).toBe(show(want));
      const ref = "ok" in a ? a.ok : null;
      floor.add(
        ref === null
          ? "null"
          : ref.kind === "link" || ref.kind === "follow"
            ? `${ref.kind}:${ref.tokenKind}`
            : ref.kind,
      );
    }
    expect(
      floor.missing(
        ["null", "id", "open", "link:link", "link:owner", "follow:link", "follow:owner", "d128 new form"],
        cases(100),
      ),
    ).toEqual([]);
  });

  // Item B1 (decision 124 Q3; decision 58: there are no aliases): the old code with an alias table against the live
  // code, which has none. The one approved difference: where the old code took `/open/<id>` on an mcp alias, the live
  // code answers null, as for any host that is not the domain; every other input answers alike.
  it("answers alike with the old code's alias table, except item B1's alias /open (now null)", () => {
    const table = { "mcp.alias.test": "mcp", "img.alias.test": "images" } as const;
    const onAlias = (input: string): boolean => {
      try {
        return Object.hasOwn(table, new URL(input).hostname);
      } catch {
        return false;
      }
    };
    oldHosts.setAliasesForTests(table);
    try {
      const r = Rng.for("ref-alias");
      const floor = new Floor();
      for (let i = 0; i < cases(5000); i++) {
        const input = refInput(r, liveHosts.HOST.shell, Object.keys(table));
        if (d128New(input)) continue;
        const a = old.parseRef(input);
        const b1 = a?.kind === "open" && onAlias(input);
        expect(show(live.parseRef(input)), at("parseRef alias", i)).toBe(show(b1 ? null : b2Ref(a)));
        const id = a?.kind === "open" ? a.id : artifactId(r);
        expect(liveSiteAddress.isOpenUrl(input, id as never), at("isOpenUrl alias", i)).toBe(
          b1 ? false : oldHosts.isOpenUrl(input, id as never),
        );
        if (b1) floor.add("item B1: alias open");
        else if (a?.kind === "open") floor.add("open");
      }
      expect(floor.missing(["item B1: alias open", "open"], cases(20))).toEqual([]);
    } finally {
      oldHosts.setAliasesForTests(null);
    }
  });
});

describe("the owner address and the URL builders of hosts.ts", () => {
  it("parseOwnerAddress, ownerAddress, openUrl, shellUrl, isOpenUrl answer alike", () => {
    const r = Rng.for("hosts");
    const floor = new Floor();
    for (let i = 0; i < cases(10_000); i++) {
      const id = artifactId(r);
      const path = r.bool(0.7)
        ? `/open/${r.bool(0.9) ? id : mutate(r, id)}${r.pick(["", "", "", "/", "/x"])}`
        : mutate(r, `/open/${id}`);
      const q = r.pick([
        "",
        `?via=${artifactId(r)}`,
        `?via=${id}`,
        `?via=${artifactId(r)}&via=${artifactId(r)}`,
        "?via=",
        `?x=1&via=${artifactId(r)}`,
        `?via=${mutate(r, artifactId(r))}`,
      ]);
      const a = oldHosts.parseOwnerAddress(path, q);
      expect(show(liveSiteAddress.parseOwnerAddress(path, q)), at("parseOwnerAddress", i)).toBe(show(a));
      floor.add(a === null ? "null" : a.via === undefined ? "id" : "via");
      const via = r.bool() ? artifactId(r) : undefined;
      expect(liveSiteAddress.ownerAddress(id as never, via as never), at("ownerAddress", i)).toBe(
        oldHosts.ownerAddress(id as never, via as never),
      );
      expect(liveSiteAddress.openUrl(id as never, via as never), at("openUrl", i)).toBe(
        oldHosts.openUrl(id as never, via as never),
      );
      const t = tokenish(r);
      expect(liveSiteAddress.shellUrl(id as never, t), at("shellUrl", i)).toBe(oldHosts.shellUrl(id as never, t));
      const url = refInput(r, liveHosts.HOST.shell);
      expect(liveSiteAddress.isOpenUrl(url, id as never), at("isOpenUrl", i)).toBe(
        oldHosts.isOpenUrl(url, id as never),
      );
      expect(liveSiteAddress.isOpenUrl(oldHosts.openUrl(id as never), id as never), at("isOpenUrl own", i)).toBe(true);
    }
    expect(floor.missing(["null", "id", "via"], cases(200))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// MACs

/** One secret for every kind: separate keys would hide a missing kind tag in a MAC message. */
const SECRET = "oracle-one-secret-for-every-kind-0123456789";
const K_OTHER = "oracle-another-secret-0123456789abcdefghij";

type Side = typeof live;
/** The frozen module as a Side: its branded id types are its own copies, so only the shape is the same. */
const oldSide = old as unknown as Side;
/**
 * Item B2 renames verifyPathToken to verifyRootToken: the same check (a link or an owner token), now only for a
 * socket and a follow's root, as an address takes a link token only. The frozen copy keeps the old name.
 */
const rootCheck = (side: Side): Side["verifyRootToken"] =>
  side === live
    ? live.verifyRootToken
    : (old as unknown as { verifyPathToken: Side["verifyRootToken"] }).verifyPathToken;

async function mintAll(side: Side, r: Rng, a: string, now: number) {
  const lid = r.chars("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_", 8);
  const mid = r.chars("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_", 8);
  const rev = `v${r.range(1, 999_999_999)}-${r.chars("abcdefghijklmnopqrstuvwxyz0123456789", 8)}`;
  const ttl = r.range(1, 100_000);
  return {
    lid,
    mid,
    rev,
    link: await side.mintLinkToken(SECRET, a as never, lid as never),
    owner: await side.mintOwnerToken(SECRET, a as never, mid as never, now, ttl),
    content: await side.mintContentToken(SECRET, a as never, rev as never, now, ttl),
    viewm: await side.mintViewToken(SECRET, a as never, { kind: "member", mid: mid as never }, now, ttl),
    viewl: await side.mintViewToken(SECRET, a as never, { kind: "link", linkId: lid as never }, now, ttl),
  };
}

async function verifyAll(side: Side, a: string, rev: string, t: string, now: number) {
  const keys = { link: SECRET, view: SECRET };
  return show([
    side.tokenShape(t),
    await side.verifyLinkToken(SECRET, a, t),
    await side.verifyOwnerToken(SECRET, a, t, now),
    await side.verifyContentToken(SECRET, a, rev, t, now),
    await side.verifyViewToken(SECRET, a, t, now),
    await rootCheck(side)(SECRET, a, t, now),
    await side.verifySocketToken(keys, a, t, now),
  ]);
}

describe("mint then verify", () => {
  it("each kind: both sides mint the same bytes, and each side verifies the other's token", async () => {
    const r = Rng.for("mint");
    for (let i = 0; i < cases(300); i++) {
      const a = artifactId(r);
      const now = r.range(1_700_000_000, 1_900_000_000);
      const seed = r.fork();
      const L = await mintAll(live, new Rng(seed), a, now);
      const O = await mintAll(oldSide, new Rng(seed), a, now);
      expect(show(L), at("mint", i)).toBe(show(O));
      // Each token verifies as its own kind on both sides, with the same claims.
      const own = [
        [L.link, live.verifyLinkToken(SECRET, a, L.link), old.verifyLinkToken(SECRET, a, L.link)],
        [
          L.owner.token,
          live.verifyOwnerToken(SECRET, a, L.owner.token, now),
          old.verifyOwnerToken(SECRET, a, L.owner.token, now),
        ],
        [
          L.content.token,
          live.verifyContentToken(SECRET, a, L.rev, L.content.token, now),
          old.verifyContentToken(SECRET, a, L.rev, L.content.token, now),
        ],
        [
          L.viewm.token,
          live.verifyViewToken(SECRET, a, L.viewm.token, now),
          old.verifyViewToken(SECRET, a, L.viewm.token, now),
        ],
        [
          L.viewl.token,
          live.verifyViewToken(SECRET, a, L.viewl.token, now),
          old.verifyViewToken(SECRET, a, L.viewl.token, now),
        ],
      ] as const;
      for (const [t, l, o] of own) {
        const [lv, ov] = [await l, await o];
        expect(lv, at(`own kind of ${live.tokenShape(t)}`, i)).not.toBeNull();
        expect(show(lv), at("own claims", i)).toBe(show(ov));
      }
      // Every verifier on every token, now and around each exp: both sides alike.
      for (const t of [L.link, L.owner.token, L.content.token, L.viewm.token, L.viewl.token]) {
        for (const when of [now, L.owner.exp - 1, L.owner.exp, L.owner.exp + 1, 0]) {
          expect(await verifyAll(live, a, L.rev, t, when), at("verifiers", i)).toBe(
            await verifyAll(oldSide, a, L.rev, t, when),
          );
        }
        // The same token on another card, with another key, or with one edit: both sides alike (and mostly null).
        const b = artifactId(r);
        expect(await verifyAll(live, b, L.rev, t, now), at("other card", i)).toBe(
          await verifyAll(oldSide, b, L.rev, t, now),
        );
        const m = mutate(r, t);
        expect(await verifyAll(live, a, L.rev, m, now), at("mutated", i)).toBe(
          await verifyAll(oldSide, a, L.rev, m, now),
        );
        expect(await live.verifyLinkToken(K_OTHER, a, L.link), at("other key", i)).toBeNull();
      }
    }
  });

  it("a follow token verifies through A's root on both sides, never on A itself", async () => {
    const r = Rng.for("follow");
    const floor = new Floor();
    for (let i = 0; i < cases(400); i++) {
      const a = artifactId(r);
      const b = r.bool(0.1) ? a : artifactId(r);
      const now = r.range(1_700_000_000, 1_900_000_000);
      const M = await mintAll(live, r, a, now);
      const root = r.pick([
        M.link,
        M.link,
        M.owner.token,
        M.owner.token,
        M.owner.token,
        M.content.token,
        M.viewm.token,
        M.viewl.token,
      ]);
      let t = `${a}~${root}`;
      if (r.bool(0.3)) t = mutate(r, t);
      const when = r.pick([now, M.owner.exp, M.owner.exp - 1, 0]);
      const l = await live.verifyFollowToken(SECRET, b, t, when);
      expect(show(l), at("verifyFollowToken", i)).toBe(show(await old.verifyFollowToken(SECRET, b, t, when)));
      floor.add(l === null ? "null" : l.root.kind);
    }
    expect(floor.missing(["null", "link", "owner"], cases(40))).toEqual([]);
  });

  it("a MAC of one kind never verifies as another kind, nor for another card, under one secret", async () => {
    const r = Rng.for("cross");
    let tried = 0;
    for (let i = 0; i < cases(300); i++) {
      const a = artifactId(r);
      const now = r.range(1_700_000_000, 1_800_000_000);
      const M = await mintAll(live, r, a, now);
      const e = String(M.owner.exp);
      const macOf = (t: string): string => t.slice(t.lastIndexOf(".") + 1);
      // The same id and exp in every shape, so only the kind tag (and the field layout) tells the messages apart.
      const id = M.lid;
      const shapes = (m: string): string[] => [
        `${id}.${m}`,
        `o${id}.${e}.${m}`,
        `${e}.${m}`,
        `vm${id}.${e}.${m}`,
        `vl${id}.${e}.${m}`,
      ];
      const sources = [M.link, M.owner.token, M.content.token, M.viewm.token, M.viewl.token];
      for (let s = 0; s < sources.length; s++) {
        const m = macOf(sources[s]!);
        const forged = shapes(m);
        for (let k = 0; k < forged.length; k++) {
          if (k === s) continue;
          const t = forged[k]!;
          for (const side of [live, oldSide]) {
            const keys = { link: SECRET, view: SECRET };
            const got = [
              await side.verifyLinkToken(SECRET, a, t),
              await side.verifyOwnerToken(SECRET, a, t, now),
              await side.verifyContentToken(SECRET, a, M.rev, t, now),
              await side.verifyViewToken(SECRET, a, t, now),
              await side.verifySocketToken(keys, a, t, now),
            ];
            expect(show(got), at(`kind ${s} as ${k}`, i)).toBe(show([null, null, null, null, null]));
            tried++;
          }
        }
        // The own shape on another card: refused.
        const b = artifactId(r);
        expect(await live.verifyRootToken(SECRET, b, M.link, now), at("link on another card", i)).toBeNull();
        expect(await live.verifyLinkToken(SECRET, b, M.link), at("link on another card", i)).toBeNull();
        expect(await live.verifyOwnerToken(SECRET, b, M.owner.token, now), at("owner on another card", i)).toBeNull();
        expect(
          await live.verifyContentToken(SECRET, b, M.rev, M.content.token, now),
          at("content on another card", i),
        ).toBeNull();
        expect(await live.verifyViewToken(SECRET, b, M.viewm.token, now), at("view on another card", i)).toBeNull();
      }
      // A content token of one rev never opens another rev of the same card.
      const rev2 = `v${r.range(1, 9)}-${r.chars("abcdefghijklmnopqrstuvwxyz0123456789", 8)}`;
      if (rev2 !== M.rev)
        expect(await live.verifyContentToken(SECRET, a, rev2, M.content.token, now), at("content rev", i)).toBeNull();
    }
    expect(tried).toBeGreaterThanOrEqual(cases(300) * 5 * 4 * 2);
  });

  it("mint refuses what no verifier would accept, on both sides alike", async () => {
    const r = Rng.for("mint-refuse");
    for (let i = 0; i < cases(300); i++) {
      const a = artifactId(r);
      const now = r.pick([
        0,
        -1,
        1.5,
        Date.now(),
        99_999_999_999,
        99_999_999_998,
        r.range(1, 2_000_000_000),
        Number.NaN,
      ]);
      const ttl = r.pick([0, 1, -5, 43_200, 2]);
      const id = r.bool(0.7) ? linkId(r) : mutate(r, memberId(r));
      const rev = r.bool(0.7) ? `v${r.range(1, 9)}-abcdefgh` : mutate(r, "v1-abcdefgh");
      const subject = (r.bool() ? { kind: "member", mid: id } : { kind: "link", linkId: id }) as never;
      const runs = async (side: Side) =>
        show([
          await side.mintOwnerToken(SECRET, a as never, id as never, now, ttl).then(
            (m) => m,
            (e: unknown) => `throws ${(e as Error).message}`,
          ),
          await side.mintContentToken(SECRET, a as never, rev as never, now, ttl).then(
            (m) => m,
            (e: unknown) => `throws ${(e as Error).message}`,
          ),
          await side.mintViewToken(SECRET, a as never, subject, now, ttl).then(
            (m) => m,
            (e: unknown) => `throws ${(e as Error).message}`,
          ),
        ]);
      expect(await runs(live), at("mint refuse", i)).toBe(await runs(oldSide));
    }
    await expect(live.mintLinkToken("short", "aaaaaaaaaaaa" as never, "AAAAAAAA" as never)).rejects.toThrow();
    await expect(old.mintLinkToken("short", "aaaaaaaaaaaa" as never, "AAAAAAAA" as never)).rejects.toThrow();
  });
});

describe("the token constants", () => {
  it("are equal on both sides", () => {
    const names = [
      "OWNER_TTL_S",
      "CONTENT_TTL_S",
      "VIEW_TTL_S",
      "MAC_BYTES",
      "MAC_LENGTH",
      "MIN_SECRET_LENGTH",
      "EXP_MAX",
      "FOLLOW_SEP",
    ] as const;
    for (const n of names) expect(live[n], n).toBe(old[n]);
    expect(live.base64url(new Uint8Array([251, 255, 0, 1]))).toBe(old.base64url(new Uint8Array([251, 255, 0, 1])));
    const r = Rng.for("tse");
    for (let i = 0; i < cases(2000); i++) {
      const x = r.chars("ab", r.range(0, 4));
      const y = r.bool() ? x : r.chars("ab", r.range(0, 4));
      expect(live.timingSafeEqual(x, y), at("timingSafeEqual", i)).toBe(old.timingSafeEqual(x, y));
    }
  });
});
