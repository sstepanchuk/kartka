// The card's socket (client/conn.ts): the backoff and server message parsing.
import { describe, expect, it } from "vitest";
import { backoffDelay, parseServerMessage } from "../../src/client/conn.ts";

describe("client/conn.ts", () => {
  it("backoff doubles from 500 ms to 30 s with jitter in [50%, 100%]", () => {
    expect([0, 1, 2, 5, 6, 30].map((n) => backoffDelay(n, () => 1))).toEqual([500, 1000, 2000, 16000, 30000, 30000]);
    expect(backoffDelay(0, () => 0)).toBe(250);
  });

  it("parseServerMessage keeps known well-formed frames and drops the rest", () => {
    expect(parseServerMessage('{"t":"ct","ct":"x","exp":1,"rev":"v1-aaaaaaaa"}')).toEqual({
      t: "ct",
      ct: "x",
      exp: 1,
      rev: "v1-aaaaaaaa",
    });
    // A content token without the rev it is signed for, or a reload without a token for the new rev, is useless.
    expect(parseServerMessage('{"t":"ct","ct":"x","exp":1}')).toBeNull();
    expect(parseServerMessage('{"t":"reload","version":2,"rev":"v2-aaaaaaaa","ct":"x","ctExp":1}')).toMatchObject({
      t: "reload",
      ct: "x",
    });
    expect(parseServerMessage('{"t":"reload","version":2,"rev":"v2-aaaaaaaa"}')).toBeNull();
    expect(parseServerMessage('{"t":"bye","reason":"revoked"}')).toEqual({ t: "bye", reason: "revoked" });
    expect(parseServerMessage('{"t":"bye","reason":"other"}')).toBeNull();
    expect(parseServerMessage('{"t":"ack","rid":1}')).toBeNull();
    expect(parseServerMessage('{"t":"welcome","level":"root"}')).toBeNull();
    expect(parseServerMessage('{"t":"zzz"}')).toBeNull();
    expect(parseServerMessage("pong")).toBeNull();
    expect(parseServerMessage(new ArrayBuffer(1))).toBeNull();
  });
});
