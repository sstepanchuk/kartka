// rt's half of outside images (ARCHITECTURE 9.9 step 6) under happy-dom: the map on rt's tag, and the hooks that
// point page code's image URLs at the proxy. happy-dom is not Chrome: where each setter lives differs by engine,
// which is why rt patches the descriptor wherever it finds it.
import { IMAGE_MAP_ATTR, imageProxyUrl, type ImageMap } from "@kartka/proto/images";
import { chatSrcdoc } from "@kartka/proto/html";
import { ORIGIN } from "@kartka/site/hosts";
import { afterEach, describe, expect, it } from "vitest";
import { installImageProxy, readImageMap } from "../../src/rt/images.ts";

const A = "https://pics.test/a.png";
const B = "https://pics.test/b.png?x=1&y=2";
const MAC_A = "A".repeat(22);
const MAC_B = "B".repeat(22);
// The proxy lives on the content host under /img/ (Q92); the map names that origin.
const MAP: ImageMap = {
  o: ORIGIN.content,
  u: [
    [A, MAC_A],
    [B, MAC_B],
  ],
};
const PA = imageProxyUrl(ORIGIN.content, MAC_A, A);
const PB = imageProxyUrl(ORIGIN.content, MAC_B, B);
const OTHER = "https://pics.test/other.png";

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

let teardown: (() => void) | null = null;
function install(map: ImageMap = MAP): void {
  teardown = installImageProxy(map);
}
afterEach(() => {
  teardown?.();
  teardown = null;
  document.body.innerHTML = "";
});

describe("readImageMap", () => {
  it("reads the map from rt's tag and removes the attribute", () => {
    const s = document.createElement("script");
    s.setAttribute(IMAGE_MAP_ATTR, JSON.stringify(MAP));
    expect(readImageMap(s)).toEqual(MAP);
    expect(s.hasAttribute(IMAGE_MAP_ATTR)).toBe(false);
  });

  it("gives null with no tag, no attribute or a malformed map, and still removes it", () => {
    expect(readImageMap(null)).toBeNull();
    expect(readImageMap(document.createElement("script"))).toBeNull();
    for (const bad of [
      "{",
      "[]",
      '{"o":"http://x.test","u":[]}',
      `{"o":"${ORIGIN.content}","u":[["${A}","short"]]}`,
      `{"o":"${ORIGIN.content}/img","u":[]}`,
    ]) {
      const s = document.createElement("script");
      s.setAttribute(IMAGE_MAP_ATTR, bad);
      expect(readImageMap(s), bad).toBeNull();
      expect(s.hasAttribute(IMAGE_MAP_ATTR)).toBe(false);
    }
  });
});

describe("installImageProxy: property setters", () => {
  it("img.src and img.srcset, and new Image()", () => {
    install();
    const img = new Image();
    img.src = A;
    expect(img.getAttribute("src")).toBe(PA);
    expect(img.src).toBe(PA);
    img.srcset = `${A} 1x, ${OTHER} 2x, //pics.test/b.png?x=1&y=2 3x`;
    expect(img.getAttribute("srcset")).toBe(`${PA} 1x, ${OTHER} 2x, ${PB} 3x`);
    const made = document.createElement("img");
    made.src = OTHER;
    expect(made.getAttribute("src")).toBe(OTHER);
  });

  it("source.srcset, video.poster and input.src only for type=image", () => {
    install();
    const source = document.createElement("source");
    source.srcset = A;
    expect(source.getAttribute("srcset")).toBe(PA);
    const video = document.createElement("video");
    video.setAttribute("poster", A);
    expect(video.getAttribute("poster")).toBe(PA);
    // happy-dom has no `poster` property (Chrome reflects it); where it exists, its setter is hooked too.
    if (Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "poster")?.set) {
      video.poster = B;
      expect(video.getAttribute("poster")).toBe(PB);
    }
    const input = document.createElement("input");
    input.type = "image";
    input.src = A;
    expect(input.getAttribute("src")).toBe(PA);
    const text = document.createElement("input");
    text.src = A;
    expect(text.getAttribute("src")).toBe(A);
  });
});

describe("installImageProxy: setAttribute", () => {
  it("rewrites image sinks only, never links or scripts", () => {
    install();
    const img = document.createElement("img");
    img.setAttribute("SRC", A);
    expect(img.getAttribute("src")).toBe(PA);
    const a = document.createElement("a");
    a.setAttribute("href", A);
    expect(a.getAttribute("href")).toBe(A);
    const script = document.createElement("script");
    script.setAttribute("src", A);
    expect(script.getAttribute("src")).toBe(A);
    const div = document.createElement("div");
    div.setAttribute("style", `background-image: url("${A}")`);
    expect(div.getAttribute("style")).toContain(PA);
    div.setAttribute("background", B);
    expect(div.getAttribute("background")).toBe(PB);
  });

  it("setAttributeNS for an SVG <image>", () => {
    install();
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "image");
    svg.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", A);
    expect(svg.getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBe(PA);
    svg.setAttribute("href", A);
    expect(svg.getAttribute("href")).toBe(PA);
    const link = document.createElementNS("http://www.w3.org/2000/svg", "a");
    link.setAttribute("href", A);
    expect(link.getAttribute("href")).toBe(A);
  });
});

describe("installImageProxy: style", () => {
  it("style properties, setProperty and cssText", () => {
    install();
    const div = document.createElement("div");
    div.style.backgroundImage = `url("${A}")`;
    expect(div.style.backgroundImage).toContain(PA);
    div.style.setProperty("list-style-image", `url(${B})`);
    expect(div.style.getPropertyValue("list-style-image")).toContain(PB);
    div.style.cssText = `background: url('${A}') no-repeat; color: red`;
    expect(div.style.cssText).toContain(PA);
    expect(div.style.color).toBe("red");
    div.style.backgroundImage = `url("${OTHER}")`;
    expect(div.style.backgroundImage).toContain(OTHER);
  });
});

describe("installImageProxy: markup added another way", () => {
  it("rewrites innerHTML and insertAdjacentHTML sinks and <style> text after they land", async () => {
    install();
    const host = document.createElement("div");
    document.body.append(host);
    host.innerHTML =
      `<img src="${A}" srcset="${B} 2x"><a href="${A}">a</a><div style="background:url(${A})"></div>` +
      `<style>.x{background:url(${B})}</style><picture><source srcset="${A}"></picture>`;
    host.insertAdjacentHTML("beforeend", `<video poster="${B}"></video><img src="${OTHER}">`);
    await settle();
    expect(host.querySelector("img")!.getAttribute("src")).toBe(PA);
    expect(host.querySelector("img")!.getAttribute("srcset")).toBe(`${PB} 2x`);
    expect(host.querySelector("a")!.getAttribute("href")).toBe(A);
    expect(host.querySelector("div")!.getAttribute("style")).toBe(`background:url(${PA})`);
    expect(host.querySelector("style")!.textContent).toBe(`.x{background:url(${PB})}`);
    expect(host.querySelector("source")!.getAttribute("srcset")).toBe(PA);
    expect(host.querySelector("video")!.getAttribute("poster")).toBe(PB);
    expect(host.querySelectorAll("img")[1]!.getAttribute("src")).toBe(OTHER);
  });

  it("catches <style> text set later and attribute nodes changed directly", async () => {
    install();
    const style = document.createElement("style");
    document.body.append(style);
    style.textContent = `.y{background:url(${A})}`;
    const img = document.createElement("img");
    document.body.append(img);
    const attr = document.createAttribute("src");
    attr.value = B;
    img.setAttributeNode(attr);
    await settle();
    expect(style.textContent).toBe(`.y{background:url(${PA})}`);
    expect(img.getAttribute("src")).toBe(PB);
  });
});

describe("installImageProxy: the observer is the backstop", () => {
  it("fixes a style set where no setter sees it, once the element is in the document", async () => {
    install();
    const div = document.createElement("div");
    // An attribute node bypasses setAttribute and every style setter; Chrome may also keep some style properties
    // off the prototype, which leaves this path alone.
    const attr = document.createAttribute("style");
    attr.value = `background-image: url("${A}")`;
    div.setAttributeNode(attr);
    expect(div.getAttribute("style")).toContain(A);
    document.body.append(div);
    await settle();
    expect(div.getAttribute("style")).toBe(`background-image: url("${PA}")`);
  });
});

describe("installImageProxy: nothing else", () => {
  it("an empty map installs nothing, and the teardown restores every hook", async () => {
    const none = installImageProxy({ o: ORIGIN.content, u: [] });
    const img = document.createElement("img");
    img.src = A;
    expect(img.getAttribute("src")).toBe(A);
    none();

    install();
    teardown!();
    teardown = null;
    const after = document.createElement("img");
    after.src = A;
    after.setAttribute("srcset", A);
    document.body.innerHTML = `<img src="${A}">`;
    await settle();
    expect(after.getAttribute("src")).toBe(A);
    expect(after.getAttribute("srcset")).toBe(A);
    expect(document.body.querySelector("img")!.getAttribute("src")).toBe(A);
  });
});

describe("chatSrcdoc", () => {
  it("lets images load only from the content host, where the proxy is; no other image host and no wildcard", () => {
    const origins = { content: ORIGIN.content, shell: ORIGIN.shell };
    const doc = chatSrcdoc("<p>x</p>", `${ORIGIN.content}/a/b/c/`, origins);
    expect(doc).toContain(`img-src ${ORIGIN.content} data: blob:;`);
    expect(PA.startsWith(`${ORIGIN.content}/img/`)).toBe(true);
    expect(doc).not.toContain("*");
  });
});
