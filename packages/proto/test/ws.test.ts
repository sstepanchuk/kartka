// proto ws.ts: the client write ids (`write.wid`) and AnswerPacer, which paces each client of a socket (the shell, the
// chat viewer) within the Artifact DO's per-socket limits.
import { OPS_PER_SECOND_MAX, OPS_PER_WRITE_MAX, SUBS_PER_SECOND_MAX, WRITES_PER_SECOND_MAX } from "@kartka/proto/data";
import { AnswerPacer, newWriteClient, parseWriteId, WRITE_ID_MAX, WRITE_ID_RE } from "@kartka/proto/ws";
import { RATE_WINDOW_MS, SOCKET_RATE, type RateLimit } from "../src/pacing.ts";
import { describe, expect, it } from "vitest";

describe("socket write ids (proto ws.ts grammar)", () => {
  it("accept exactly what the shell sends, <tab id>.<rid>, up to WRITE_ID_MAX characters", () => {
    // The shell's tab client, as the shell makes it.
    const tab = newWriteClient();
    expect(tab).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(parseWriteId(`${tab}.1`)).toEqual({ client: tab, n: 1 });
    expect(parseWriteId(`${tab}.${Number.MAX_SAFE_INTEGER}`)).toEqual({ client: tab, n: Number.MAX_SAFE_INTEGER });
    const max = `${"c".repeat(WRITE_ID_MAX - 2)}.1`;
    expect(parseWriteId(max)).not.toBeNull();
    for (const bad of [
      `c${max}`,
      `${tab}.01`,
      `${tab}.-1`,
      `${tab}.1.2`,
      `${tab}=.1`,
      `${tab}.9007199254740992`,
      `.1`,
      `${tab}.`,
    ]) {
      expect(parseWriteId(bad), bad).toBeNull();
    }
    // The length bound is separate from the pattern.
    expect(WRITE_ID_RE.test(`c${max}`)).toBe(true);
  });
});

describe("AnswerPacer against the DO's window (artifact.ts rateOf)", () => {
  /** Mulberry32, so a failure reproduces. */
  function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** The most messages and units the DO counts in one window: fixed, opened by the first arrival RATE_WINDOW_MS or more after the last opened. */
  function doWindowMax(arrivals: { at: number; units: number }[]): { messages: number; units: number } {
    let start = Number.NEGATIVE_INFINITY;
    let n = 0;
    let u = 0;
    const max = { messages: 0, units: 0 };
    for (const a of arrivals) {
      if (a.at - start >= RATE_WINDOW_MS) {
        start = a.at;
        n = 0;
        u = 0;
      }
      n++;
      u += a.units;
      max.messages = Math.max(max.messages, n);
      max.units = Math.max(max.units, u);
    }
    return max;
  }

  /**
   * Sends `units.length` messages as fast as the pacer allows over one socket: in order both ways, each way with its
   * own delay (stalls included); the DO answers each message as it arrives. Returns the arrivals at the DO.
   */
  function run(
    limit: RateLimit,
    units: number[],
    there: () => number,
    back: () => number,
  ): { at: number; units: number }[] {
    const pacer = new AnswerPacer(limit);
    const arrivals: { at: number; units: number }[] = [];
    const answers: number[] = [];
    let now = 0;
    let sent = 0;
    let answered = 0;
    let lastArrival = 0;
    let lastAnswer = 0;
    while (sent < units.length) {
      for (; answered < sent && answers[answered]! <= now; answered++) pacer.answered(answered, answers[answered]!);
      const wait = pacer.wait(now, units[sent]);
      if (wait === 0) {
        pacer.sent(sent, units[sent]);
        lastArrival = Math.max(lastArrival, now + there());
        lastAnswer = Math.max(lastAnswer, lastArrival + back());
        arrivals.push({ at: lastArrival, units: units[sent]! });
        answers.push(lastAnswer);
        sent++;
        continue;
      }
      expect(wait).toBeGreaterThan(0);
      now = Math.min(now + wait, answered < sent ? answers[answered]! : Number.POSITIVE_INFINITY);
    }
    return arrivals;
  }

  /** Mostly 10-200 ms, sometimes a stall of up to 5 s (a phone between cells), which bunches everything behind it. */
  const delays = (r: () => number) => (): number => (r() < 0.04 ? 1000 + r() * 4000 : 10 + r() * 190);

  it("never lets one DO window count more than the DO's limits, whatever the delays", () => {
    expect(OPS_PER_WRITE_MAX).toBeLessThanOrEqual(OPS_PER_SECOND_MAX); // one full write always fits an empty window
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed);
      const writes = Array.from({ length: 300 }, () => 1 + Math.floor(r() * OPS_PER_WRITE_MAX * (r() < 0.5 ? 0.1 : 1)));
      const w = doWindowMax(run(SOCKET_RATE.write, writes, delays(r), delays(r)));
      expect(w.messages, `seed ${seed}`).toBeLessThanOrEqual(WRITES_PER_SECOND_MAX);
      expect(w.units, `seed ${seed}`).toBeLessThanOrEqual(OPS_PER_SECOND_MAX);
      const subs = doWindowMax(
        run(
          SOCKET_RATE.sub,
          Array.from({ length: 300 }, () => 0),
          delays(r),
          delays(r),
        ),
      );
      expect(subs.messages, `seed ${seed}`).toBeLessThanOrEqual(SUBS_PER_SECOND_MAX);
    }
  });

  it("uses the whole limit when the network is fast", () => {
    const fast = (): number => 1;
    expect(
      doWindowMax(
        run(
          SOCKET_RATE.write,
          Array.from({ length: 100 }, () => 1),
          fast,
          fast,
        ),
      ).messages,
    ).toBe(WRITES_PER_SECOND_MAX);
    expect(
      doWindowMax(
        run(
          SOCKET_RATE.write,
          Array.from({ length: 10 }, () => OPS_PER_WRITE_MAX),
          fast,
          fast,
        ),
      ).units,
    ).toBe(OPS_PER_SECOND_MAX);
  });

  it("waits for an answer, then RATE_WINDOW_MS after it; reset forgets the old socket", () => {
    const p = new AnswerPacer({ messages: 2, units: 10 });
    expect(p.wait(0, 6)).toBe(0);
    p.sent(1, 6);
    expect(p.wait(0, 5)).toBe(Number.POSITIVE_INFINITY); // units
    expect(p.wait(0, 4)).toBe(0);
    p.sent(2, 4);
    expect(p.wait(10, 0)).toBe(Number.POSITIVE_INFINITY); // messages
    p.answered(2, 300);
    p.answered(2, 900); // only the first answer counts
    expect(p.wait(400, 0)).toBe(RATE_WINDOW_MS - 100);
    expect(p.wait(300 + RATE_WINDOW_MS, 4)).toBe(0);
    p.reset();
    expect(p.wait(301, 10)).toBe(0);
  });
});
