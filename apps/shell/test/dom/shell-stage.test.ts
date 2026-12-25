// A card in the stage (shell/stage.ts): its frame host, the content origin its frames load from, its socket URL.
import { describe, expect, it } from "vitest";
import { domFrameHost, readContentBase, socketUrl } from "../../src/shell/stage.ts";
import { HOST, ORIGIN } from "@kartka/site/hosts";

const ID = "abc123def456";

describe("the stage", () => {
  it("domFrameHost: the frame gets its name, then its src, then goes into the card's box", () => {
    const box = document.createElement("div");
    document.body.append(box);
    domFrameHost(document, box)(
      `${ORIGIN.content}/x/1.y/v1-aaaaaaaa/index.html`,
      'kartka-storage:x:{"local":{},"session":{}}',
    );
    const f = box.querySelector("iframe")!;
    expect([f.getAttribute("src"), f.name, f.getAttribute("sandbox")]).toEqual([
      `${ORIGIN.content}/x/1.y/v1-aaaaaaaa/index.html`,
      'kartka-storage:x:{"local":{},"session":{}}',
      "allow-scripts allow-forms",
    ]);
    const names = f.getAttributeNames();
    expect(names.indexOf("sandbox")).toBeLessThan(names.indexOf("src"));
    expect(names.indexOf("name")).toBeLessThan(names.indexOf("src"));
    domFrameHost(document, box)(`${ORIGIN.content}/x`, "");
    expect(box.querySelectorAll("iframe")[1]!.hasAttribute("name")).toBe(false);
    box.remove();
  });

  it("readContentBase: production by default, a bare http(s) origin from the meta tag", () => {
    document.head.innerHTML = "";
    expect(readContentBase(document)).toBe(ORIGIN.content);
    const meta = document.createElement("meta");
    meta.name = "kartka-content-origin";
    document.head.append(meta);
    for (const [value, want] of [
      ["http://localhost:8788", "http://localhost:8788"],
      ["http://localhost:8788/", "http://localhost:8788"],
      ["http://localhost:8788/x", ORIGIN.content],
      ["javascript:alert(1)", ORIGIN.content],
      ["nonsense", ORIGIN.content],
    ] as const) {
      meta.content = value;
      expect(readContentBase(document), value).toBe(want);
    }
    document.head.innerHTML = "";
  });

  it("socketUrl follows the page's scheme and host", () => {
    expect(socketUrl({ protocol: "https:", host: `${HOST.shell}` }, ID as never)).toBe(`wss://${HOST.shell}/ws/${ID}`);
    expect(socketUrl({ protocol: "http:", host: "localhost:8787" }, ID as never)).toBe(`ws://localhost:8787/ws/${ID}`);
  });
});
