// The access strategy (U6, client/access.ts) against what shell/app.ts does with `token` and `chat` today:
// the start refusals, the expiry after a drop, the subprotocols, the upload bearer and the holder of the end screens.
import { describe, expect, it, vi } from "vitest";
import { chatAccess, holderOf, linkAccess } from "../../src/client/access.ts";
import { isOwnerRoot, socketProtocols } from "../../src/paths.ts";
import { tokenShape } from "@kartka/proto/address";

const B = "z9y8x7w6v5u4";
const MAC = "A".repeat(21) + "Q";
const LINK = `Ab_d-fGh.${MAC}`;
const OWNER = (exp: number): string => `oMbr_1234.${exp}.${MAC}`;

describe("client/access.ts", () => {
  it("a link: its token's subprotocols and bearer; invalid for a token that cannot be one, expired past exp", async () => {
    const now = 1_800_000_000_000;
    const a = linkAccess(LINK);
    expect(a.mode).toBe("link");
    expect(a.protocols).toEqual(socketProtocols(LINK));
    expect(await a.uploadToken()).toBe(LINK);
    expect(a.refusal(now)).toBeNull();
    expect(linkAccess(OWNER(now / 1000 - 1)).refusal(now)).toBe("expired");
    expect(linkAccess(OWNER(now / 1000)).refusal(now)).toBe("expired");
    expect(linkAccess(OWNER(now / 1000 + 1)).refusal(now)).toBeNull();
    // A view session, a content token or garbage in an address ends at once.
    for (const bad of ["", "vlAb_d-fGh.1800000000.x", `1800000000.${MAC}`, "x"])
      expect(linkAccess(bad).refusal(now), bad).toBe("invalid");
  });

  it("the holder: own owner token, the owner through another card, else a link holder", () => {
    for (const t of [LINK, OWNER(9999999999), `${B}~${LINK}`, `${B}~${OWNER(9999999999)}`]) {
      const h = holderOf(t);
      expect(h === "link", t).toBe(!isOwnerRoot(t));
      expect(h === "owner", t).toBe(tokenShape(t) === "owner");
    }
  });

  it("chat: a session per connect and upload, never a refusal; refused and resize go to the viewer", async () => {
    let n = 0;
    const chat = { session: vi.fn(async () => `s${++n}`), resize: vi.fn(), refused: vi.fn() };
    const a = chatAccess(chat);
    expect(a.holder).toBe("link");
    expect(typeof a.protocols).toBe("function");
    expect(await (a.protocols as () => Promise<string[]>)()).toEqual(socketProtocols("s1"));
    expect(await a.uploadToken()).toBe("s2");
    expect(a.refusal(Number.MAX_SAFE_INTEGER)).toBeNull();
    a.refused();
    a.resize(120);
    expect(chat.refused).toHaveBeenCalledOnce();
    expect(chat.resize).toHaveBeenCalledWith(120);
  });
});
