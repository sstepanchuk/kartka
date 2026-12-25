// The card state model (U6, client/card-state.ts) against what the link shell showed before it: seeded
// event scripts go once through the old path (app.ts's statuses, endScreen, state.ts, the deck's toast rule, the
// share trigger's gate, copied below as they were at a4a6136, since the model replaced them) and once through `step`
// and the selectors; every reader's output must be equal after each event.
import { tokenShape } from "@kartka/proto/address";
import type { Level } from "@kartka/proto/ws";
import { describe, expect, it } from "vitest";
import {
  canShare,
  dataState,
  endScreen,
  endScreenOf,
  FAILING_AFTER,
  isEnd,
  levelOf,
  netToast,
  START,
  statusKeys,
  step,
  type CardEvent,
  type CardState,
} from "../../src/client/card-state.ts";
import { holderOf } from "../../src/client/access.ts";
import { CARD_ENDS, type CardEnd } from "../../src/client/faults.ts";
import { isOwnerRoot } from "../../src/paths.ts";
import { Rng, cases } from "../../../core/test/oracle/gen.ts";

// ---------------------------------------------------------------------------------------------------------
// The old path, frozen at a4a6136: shell/app.ts StatusKey, FAILING_AFTER and endScreen, shell/state.ts stateOf and
// statusLine, share/trigger.ts shareAllowed.

type StatusKey = "loading" | "offline" | "failing" | "unloadable" | CardEnd;
const OLD_FAILING_AFTER = 5;
const ENDS: ReadonlySet<StatusKey> = new Set(["revoked", "expired", "deleted", "closed", "invalid"]);

function oldEndScreen(key: CardEnd, token: string, expired: boolean): "gone" | "session" | "member" {
  if (!isOwnerRoot(token)) return "gone";
  if (expired) return "session";
  if (key === "deleted") return "gone";
  return tokenShape(token) === "follow" && (key === "revoked" || key === "closed") ? "member" : "session";
}

function stateOf(key: StatusKey | null, signIn: boolean): string {
  if (key === null) return "live";
  if (ENDS.has(key)) return signIn ? "session" : "link";
  if (key === "loading" || key === "offline") return key;
  return "net";
}

function statusLine(key: StatusKey | null, signIn: boolean, owner: boolean, member = false): readonly string[] | null {
  if (key === null) return null;
  if (ENDS.has(key))
    return signIn ? ["session", "sessionLine"] : member ? ["notShared"] : owner ? ["gone"] : ["gone", "goneAsk"];
  return key === "failing" ? ["failing", "netLine"] : [key];
}

function shareAllowed(card: { token: string; who: { level: string } | null }, key: string | null): boolean {
  return card.who?.level === "owner" && tokenShape(card.token) === "owner" && !ENDS.has(key as StatusKey);
}

const B = "z9y8x7w6v5u4";
const MAC = "A".repeat(21) + "Q";
const TOKENS = {
  link: `Ab_d-fGh.${MAC}`,
  owner: `oMbr_1234.9999999999.${MAC}`,
  "follow link": `${B}~Ab_d-fGh.${MAC}`,
  "follow owner": `${B}~oMbr_1234.9999999999.${MAC}`,
} as const;

/** What the old Shell and deck emit for an event: app.ts #say, #onDown and #end, with the deck's `welcomed`. */
type Old = { key: StatusKey | null; signIn: boolean; member: boolean; who: { level: Level } | null; welcomed: boolean };

function oldStep(o: Old, e: CardEvent, token: string): Old {
  if (o.key !== null && (CARD_ENDS as readonly string[]).includes(o.key)) return o;
  switch (e.kind) {
    case "connect":
      return { ...o, key: "loading" };
    case "welcome":
      return { ...o, key: null, who: { level: e.level }, welcomed: true };
    case "down":
      return { ...o, key: !o.welcomed && e.failures >= OLD_FAILING_AFTER ? "failing" : "offline" };
    case "unloadable":
      return { ...o, key: "unloadable" };
    case "end": {
      const screen = oldEndScreen(e.end, token, e.expired);
      return { ...o, key: e.end, signIn: screen === "session", member: screen === "member" };
    }
  }
}

function event(r: Rng): CardEvent {
  return r.weighted<() => CardEvent>([
    [2, () => ({ kind: "connect" })],
    [3, () => ({ kind: "welcome", level: r.pick(["view", "data", "owner"] as const) })],
    [4, () => ({ kind: "down", failures: r.range(1, 9) })],
    [1, () => ({ kind: "unloadable" })],
    [1, () => ({ kind: "end", end: r.pick(CARD_ENDS), expired: r.bool(0.3) })],
  ])();
}

describe("card-state: the model shows what the link shell shows today", () => {
  it("on seeded event scripts, for every holder: data-state, #status, the toast, the end screen, the share gate", () => {
    const r = Rng.for("card-state");
    const seen = new Set<string>();
    for (let i = 0; i < cases(3000); i++) {
      const [name, token] = r.pick(Object.entries(TOKENS));
      const holder = holderOf(token);
      let o: Old = { key: "loading", signIn: false, member: false, who: null, welcomed: false };
      let s: CardState = START;
      let was: CardState | null = null;
      let oldWas: StatusKey | null | undefined;
      for (let n = r.range(1, 10); n > 0; n--) {
        const e = event(r);
        oldWas = o.key;
        // The Shell says its status before the welcome hook, so the deck's `welcomed` is still the old one then.
        const told = o.welcomed;
        o = oldStep(o, e, token);
        was = s;
        s = step(s, e, holder);
        const at = `case ${i} (${name}) after ${e.kind}`;
        expect(dataState(s), at).toBe(stateOf(o.key, o.signIn));
        // deck.ts #tell: a card that once had `welcome` says "Offline" in the toast, not in #status.
        const toast = o.welcomed && o.key === "offline";
        expect(statusKeys(s, holder), at).toEqual(
          toast ? null : statusLine(o.key, o.signIn, isOwnerRoot(token), o.member),
        );
        expect(netToast(was, s), at).toBe(
          toast ? "offline" : told && oldWas === "offline" && o.key === null ? "online" : null,
        );
        const ended = o.key !== null && (CARD_ENDS as readonly string[]).includes(o.key);
        expect(isEnd(s), at).toBe(ended);
        expect(endScreen(s) === "session", at).toBe(ended && o.signIn);
        expect(endScreen(s) === "member", at).toBe(ended && o.member);
        expect(canShare(s, holder), at).toBe(shareAllowed({ token, who: o.who }, o.key));
        seen.add(`${name} ${s.kind}${s.kind === "ended" ? ` ${s.screen}` : ""}`);
      }
    }
    for (const want of [
      "link ended gone",
      "owner ended session",
      "owner ended gone",
      "follow owner ended member",
      "owner failing",
      "owner offline",
      "link unloadable",
    ]) {
      expect([...seen], want).toContain(want);
    }
  });

  it("the end screen is app.ts endScreen of the token, for every end", () => {
    for (const token of Object.values(TOKENS)) {
      for (const end of CARD_ENDS) {
        for (const expired of [false, true])
          expect(endScreenOf(end, holderOf(token), expired)).toBe(oldEndScreen(end, token, expired));
      }
    }
  });

  it("an end is for good; the level survives a drop; canShare holds across live and offline", () => {
    const owner = "owner" as const;
    let s = step(START, { kind: "welcome", level: "owner" }, owner);
    expect(canShare(s, owner)).toBe(true);
    s = step(s, { kind: "down", failures: 9 }, owner);
    expect(s).toEqual({ kind: "offline", level: "owner" });
    expect(canShare(s, owner)).toBe(true);
    expect(canShare(s, "via")).toBe(false);
    s = step(s, { kind: "end", end: "revoked", expired: false }, owner);
    for (const e of [{ kind: "connect" }, { kind: "welcome", level: "owner" }] as const)
      expect(step(s, e, owner)).toBe(s);
    expect(levelOf(s)).toBeNull();
    expect(FAILING_AFTER).toBe(OLD_FAILING_AFTER);
  });

  it("CARD_ENDS is the one end set: a `bye` reason, close 4000 and a bad token", () => {
    const ends: readonly CardEnd[] = CARD_ENDS;
    expect(new Set(ends).size).toBe(5);
    for (const k of ends) expect(stateOf(k, false)).toBe("link");
  });
});

describe("endScreenOf by token", () => {
  it("the end screen of a token (decisions 118, 119): one screen for a link holder; the owner: Session ended but the trash, and member through A", () => {
    const endScreen = (key: CardEnd, token: string, expired: boolean) => endScreenOf(key, holderOf(token), expired);
    const owner = "oAbCdEfGh.1900000000.AAAAAAAAAAAAAAAAAAAAAA";
    const link = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";
    const A = "aaaaaaaaaaaa";
    const keys = ["revoked", "expired", "deleted", "closed", "invalid"] as const;
    for (const token of [link, `${A}~${link}`, "", "garbage"]) {
      for (const key of keys) {
        for (const expired of [false, true]) expect(endScreen(key, token, expired), `${token} ${key}`).toBe("gone");
      }
    }
    for (const token of [owner, `${A}~${owner}`]) {
      // Through A, a cut path (revoked, a close 4000) is `member`: Sign in again would mint the same token (decision 119).
      const through = token !== owner;
      for (const key of keys) {
        const want =
          key === "deleted" ? "gone" : through && (key === "revoked" || key === "closed") ? "member" : "session";
        expect(endScreen(key, token, false), `${token} ${key}`).toBe(want);
        expect(endScreen(key, token, true), `${token} ${key} past exp`).toBe("session");
      }
    }
  });
});
