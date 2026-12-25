// @vitest-environment-options {"url": "https://localhost/srcdoc"}
// rt's link router in the chat viewer's frame, as a table (rt-links.test.ts has the frame by link).
// happy-dom cannot be about:srcdoc, so the test window stands in for it at a path that is not the card's, with the
// base's origin, as rt-nav-chat.test.ts does: a srcdoc page's links share the base's origin, so links into the card
// are the card's own and only other origins go out. Recorded from the code before the rewrite
// (./rt-golden/links-chat.txt).
import { NAV_VERSION } from "@kartka/proto/nav";
import { afterEach, describe, expect, it } from "vitest";
import { connect, stopAll, stopEvents, task, type Req } from "./rt-fakes.ts";

const DOC = "https://localhost/srcdoc";
const BASE = "https://localhost/abcdefghijkl/1767225600.AAAAAAAAAAAAAAAAAAAAAA/v3-abcdefgh/";
const NAV = { v: NAV_VERSION, at: { i: 0, h: "" } };

const KINDS: readonly [string, string][] = [
  ["out", "https://example.com/x"],
  ["origin", "/other.html"],
  ["hash", "#sec"],
  ["doc-hash", "index.html#sec"],
  ["base-hash", `${BASE}index.html#sec`],
  ["file", "other.html"],
  ["card", "kartka:bbbbbbbbbbbb"],
  ["card-row", "kartka:bbbbbbbbbbbb#row-1"],
  ["self-row", "kartka:abcdefghijkl#row-2"],
];
const CLICKS: readonly [string, string, MouseEventInit, boolean][] = [
  ["person", "click", {}, true],
  ["script", "click", {}, false],
  ["meta", "click", { metaKey: true }, true],
  ["middle", "auxclick", { button: 1 }, true],
];
const SENT = new Set(["link.open", "nav.go", "nav.push", "nav.step", "nav.replace"]);
const show = (r: Req): string =>
  `${r.method}${JSON.stringify(Object.fromEntries(Object.entries((r.params ?? {}) as Record<string, unknown>).filter(([k]) => k !== "e")))}`;

afterEach(async () => {
  stopAll();
  stopEvents();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  history.replaceState(null, "", DOC);
  await task();
});

describe("the link router in chat", () => {
  it("routes each link as the recorded table says", async () => {
    const lines: string[] = [];
    for (const mode of ["nonav", "nav", "go"] as const) {
      for (const [kind, href] of KINDS) {
        for (const [label, type, init, trusted] of CLICKS) {
          history.replaceState(null, "", DOC);
          const b = document.createElement("base");
          b.href = BASE;
          document.head.append(b);
          const nav = mode === "nonav" ? null : mode === "nav" ? NAV : { ...NAV, go: true };
          const s = connect({ base: BASE, nav });
          await task();
          const before = s.reqs.length;
          const a = document.createElement("a");
          a.setAttribute("href", href);
          document.body.append(a);
          // No native action (rt-links.test.ts): the link dispatches as a plain EventTarget.
          Object.defineProperty(a, "dispatchEvent", { value: EventTarget.prototype.dispatchEvent });
          const e = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, button: 0, ...init });
          if (trusted) Object.defineProperty(e, "isTrusted", { value: true });
          const cancelled = !a.dispatchEvent(e);
          await task();
          const sent = s.reqs
            .slice(before)
            .filter((r) => SENT.has(r.method))
            .map(show);
          lines.push(
            `${mode} ${kind} ${label} => ${cancelled ? "cancelled" : "native"} ${location.hash || "-"} ${sent.join(" ") || "-"}`,
          );
          stopAll();
          stopEvents();
          document.head.innerHTML = "";
          document.body.innerHTML = "";
        }
      }
    }
    await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("./rt-golden/links-chat.txt");
  });
});
