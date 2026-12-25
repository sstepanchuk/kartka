// Images from other sites, the page's half (ARCHITECTURE 9.9 step 6). The server already pointed the static markup
// and CSS at the proxy, but it never rewrites scripts. So rt gets the version's signed URLs on its own tag and
// rewrites what page code sets at run time: the same exact URLs, through the same functions as the server
// (proto images.ts). A URL not in the map passes untouched, and the CSP still blocks it.

import {
  IMAGE_MAP_ATTR,
  imageProxyUrl,
  imageUrlKey,
  parseImageMap,
  rewriteCssUrls,
  rewriteSrcset,
  type ImageMap,
} from "@kartka/proto/images";

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

/** The map on rt's own `<script>`, which is then removed, so page code cannot read the list from the DOM. */
export function readImageMap(script: Element | null): ImageMap | null {
  if (script === null) return null;
  const map = parseImageMap(script.getAttribute(IMAGE_MAP_ATTR));
  script.removeAttribute(IMAGE_MAP_ATTR);
  return map;
}

type Rewrite = (value: string) => string;

// CSS properties that take an image, as camelCase setters on CSSStyleDeclaration.
const STYLE_PROPS = [
  "background",
  "backgroundImage",
  "borderImage",
  "borderImageSource",
  "listStyle",
  "listStyleImage",
  "content",
  "cursor",
  "mask",
  "maskImage",
  "webkitMaskImage",
];

/**
 * Hooks the image sinks of page code. Returns the teardown (for tests; in a page it lives as long as the document).
 * Reading a hooked property back gives the proxy URL, as the element really holds it.
 */
export function installImageProxy(map: ImageMap): () => void {
  const proxied = new Map(map.u.map(([url, mac]) => [url, imageProxyUrl(map.o, mac, url)]));
  if (proxied.size === 0) return () => {};
  const one = (raw: string): string | null => {
    const key = imageUrlKey(raw);
    return key === null ? null : (proxied.get(key) ?? null);
  };
  const url: Rewrite = (v) => one(v) ?? v;
  const srcset: Rewrite = (v) => rewriteSrcset(v, one);
  const css: Rewrite = (v) => rewriteCssUrls(v, one);

  /** The rewrite for one attribute of one element, or null when it is not an image sink (9.9 step 3). */
  const sink = (el: Element, qname: string): Rewrite | null => {
    const name = qname.toLowerCase();
    if (name === "style") return css;
    if (name === "background") return url;
    const tag = el.localName;
    if (el.namespaceURI === SVG_NS) return tag === "image" && (name === "href" || name === "xlink:href") ? url : null;
    if (name === "src") {
      const image = tag === "input" && (el.getAttribute("type") ?? "").trim().toLowerCase() === "image";
      return tag === "img" || image ? url : null;
    }
    if (name === "srcset") return tag === "img" || tag === "source" ? srcset : null;
    return name === "poster" && tag === "video" ? url : null;
  };

  const undo: (() => void)[] = [];
  const patch = (proto: object | undefined, prop: string, wrap: (original: Function) => Function): void => {
    if (proto === undefined) return;
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    if (d === undefined || !d.configurable) return;
    const next: PropertyDescriptor = { ...d };
    if (typeof d.value === "function") next.value = wrap(d.value as Function);
    else if (d.set) next.set = wrap(d.set) as (v: unknown) => void;
    else return;
    Object.defineProperty(proto, prop, next);
    undo.push(() => Object.defineProperty(proto, prop, d));
  };
  // The property setters of the image attributes: each property has the name of its attribute.
  for (const [el, prop] of [
    [HTMLImageElement, "src"],
    [HTMLImageElement, "srcset"],
    [HTMLSourceElement, "srcset"],
    [HTMLVideoElement, "poster"],
    [HTMLInputElement, "src"],
  ] as const) {
    patch(
      el.prototype,
      prop,
      (set) =>
        function (this: Element, v: unknown) {
          const r = sink(this, prop);
          set.call(this, r ? r(String(v)) : v);
        },
    );
  }

  // The observer writes through the original, so its own fixes are not rewritten twice.
  const setAttributeNS = Element.prototype.setAttributeNS;
  patch(
    Element.prototype,
    "setAttribute",
    (orig) =>
      function (this: Element, name: string, value: string) {
        const r = sink(this, String(name));
        return orig.call(this, name, r ? r(String(value)) : value);
      },
  );
  patch(
    Element.prototype,
    "setAttributeNS",
    (orig) =>
      function (this: Element, ns: string | null, name: string, value: string) {
        const r = sink(this, String(name));
        return orig.call(this, ns, name, r ? r(String(value)) : value);
      },
  );

  // Style setters live on CSSStyleDeclaration.prototype in Chrome and on a subclass elsewhere: patch where found.
  const styleProto: object | null = Object.getPrototypeOf(document.documentElement.style);
  const owner = (prop: string): object | undefined => {
    for (let p = styleProto; p; p = Object.getPrototypeOf(p)) if (Object.getOwnPropertyDescriptor(p, prop)) return p;
    return undefined;
  };
  const cssSetter = (proto: object | undefined, prop: string): void =>
    patch(
      proto,
      prop,
      (set) =>
        function (this: unknown, v: unknown) {
          set.call(this, typeof v === "string" ? css(v) : v);
        },
    );
  for (const prop of [...STYLE_PROPS, "cssText"]) cssSetter(owner(prop), prop);
  cssSetter(HTMLElement.prototype, "style");
  cssSetter(SVGElement.prototype, "style");
  patch(
    owner("setProperty"),
    "setProperty",
    (orig) =>
      function (this: CSSStyleDeclaration, name: string, value: unknown, priority?: string) {
        return orig.call(this, name, typeof value === "string" ? css(value) : value, priority);
      },
  );

  // Markup added another way (innerHTML, insertAdjacentHTML, attribute nodes): fixed right after it lands. Fixing
  // an attribute makes one more record, which finds the proxy URL and stops.
  const fixAttr = (el: Element, ns: string | null, local: string): void => {
    const qname = ns === XLINK_NS ? `xlink:${local}` : local;
    const r = sink(el, qname);
    const v = r ? el.getAttributeNS(ns, local) : null;
    if (r === null || v === null) return;
    const out = r(v);
    if (out !== v) setAttributeNS.call(el, ns, qname, out);
  };
  const fixStyle = (el: Element): void => {
    const text = el.textContent ?? "";
    const out = css(text);
    if (out !== text) el.textContent = out;
  };
  const fix = (el: Element): void => {
    for (const a of Array.from(el.attributes)) fixAttr(el, a.namespaceURI, a.localName);
    if (el.localName === "style") fixStyle(el);
  };
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      const t = r.target;
      if (r.type === "attributes") {
        if (!(t instanceof Element) || r.attributeName === null) continue;
        // A page that animates element.style changes this attribute every frame; the setters already rewrote
        // any url(), so a value without one needs no work.
        if (r.attributeName === "style" && !/url\(/i.test(t.getAttribute("style") ?? "")) continue;
        fixAttr(t, r.attributeNamespace, r.attributeName);
      } else if (r.type === "characterData") {
        if (t.parentElement?.localName === "style") fixStyle(t.parentElement);
      } else {
        if (t instanceof Element && t.localName === "style") fixStyle(t);
        for (const n of Array.from(r.addedNodes)) {
          if (!(n instanceof Element)) continue;
          fix(n);
          for (const el of Array.from(n.querySelectorAll("*"))) fix(el);
        }
      }
    }
  });
  observer.observe(document, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["src", "srcset", "poster", "href", "background", "style"],
  });

  return () => {
    observer.disconnect();
    for (const u of undo.reverse()) u();
  };
}
