// What the whole share panel keeps, in every state it draws (the frame, the state holder's screens, the views, the
// form, the notices): data only as text (no markup from a name or a link), no style attribute (CSP style-src 'self'),
// typed buttons, hidden icons, unique ids with every aria reference resolved. Its stylesheet (share.css, after
// ui/ui.css) styles exactly the classes they draw, with the tokens of shell.css or its own, and moves only by opacity
// and transform. Its words: the 15 translations with exactly the English keys and slots, never Russian. Its view
// sources stay pure (no clock, no fetch, no timer, no panel state).
import { describe, expect, it, vi } from "vitest";
import cs from "../../src/share/i18n/cs.json" with { type: "json" };
import de from "../../src/share/i18n/de.json" with { type: "json" };
import es from "../../src/share/i18n/es.json" with { type: "json" };
import fr from "../../src/share/i18n/fr.json" with { type: "json" };
import hu from "../../src/share/i18n/hu.json" with { type: "json" };
import it_ from "../../src/share/i18n/it.json" with { type: "json" };
import ja from "../../src/share/i18n/ja.json" with { type: "json" };
import nl from "../../src/share/i18n/nl.json" with { type: "json" };
import pl from "../../src/share/i18n/pl.json" with { type: "json" };
import pt from "../../src/share/i18n/pt.json" with { type: "json" };
import ro from "../../src/share/i18n/ro.json" with { type: "json" };
import sk from "../../src/share/i18n/sk.json" with { type: "json" };
import tr from "../../src/share/i18n/tr.json" with { type: "json" };
import uk from "../../src/share/i18n/uk.json" with { type: "json" };
import zh from "../../src/share/i18n/zh.json" with { type: "json" };
import type { ShareHost } from "../../src/share/host.ts";
import type { LinksApi } from "../../src/share/links.ts";
import { mount } from "../../src/share/panel.ts";
import type { ShareCtx } from "../../src/share/types.ts";
import { DAYS_KEY, glyph, levelWords } from "../../src/share/view/bits.ts";
import { form } from "../../src/share/view/form.ts";
import { linkScreen, type LinkScreenData } from "../../src/share/view/link-screen.ts";
import { notice } from "../../src/share/view/notice.ts";
import { linkRows } from "../../src/share/view/rows.ts";
import { panelState } from "../../src/share/view/state.ts";
import { type Plural, SHARE_EN, SHARE_ENGLISH, shareText, slotsOf, type ShareTable } from "../../src/share/words.ts";
import { ENGLISH } from "../../src/shell/locale.ts";
import { type Locale, LOCALES, localeTag } from "../../src/shell/strings.ts";
import { intents, NO_END, screen, shellDir, shellFile, SOON, term, ui } from "./share-view-support.ts";

const FILES: Readonly<Record<string, ShareTable>> = { uk, sk, cs, pl, de, fr, es, it: it_, pt, nl, ro, hu, tr, ja, zh };
const EVIL = `<img src=x onerror="alert(1)">Ann</b>`;
const NOW = Date.UTC(2026, 11, 24, 9, 41);

/** Every state the link screen draws, on the phone and on PC. */
const SCREENS: readonly LinkScreenData[] = [false, true].flatMap((pc) => [
  screen({ pc }),
  screen({ pc, fresh: true, enter: "fresh", opens: "Opened 3 times" }),
  screen({ pc, copied: true, enter: "copied" }),
  screen({ pc, qr: true, enter: "qr" }),
  screen({ pc, term: SOON, level: "data", notice: "session" }),
  screen({ pc, term: NO_END, extend: { open: true } }),
  screen({ pc, extend: { open: true, busy: 7 }, enter: "steps" }),
  screen({ pc, extend: { ok: 7, note: "A note." }, enter: "ok" }),
  screen({ pc, extend: { ok: "set" } }),
  screen({ pc, revoke: "ask", fresh: true, enter: "ask" }),
  screen({ pc, revoke: "armed" }),
  screen({ pc, revoke: "busy" }),
  screen({ pc, url: "" }),
]);

/** The links the state holder draws: working, with no end, ended. */
const iso = (t: number): string => new Date(t).toISOString();
const LINKS: LinksApi = {
  list: async () => ({
    ok: true,
    links: [
      {
        link_id: "a",
        person: EVIL,
        level: "view",
        created_at: iso(NOW - 86_400_000),
        expires_at: iso(NOW + 6 * 86_400_000),
        url: `https://krt.example/l/a#${EVIL}`,
      },
      { link_id: "b", person: EVIL, level: "data", created_at: iso(NOW), url: "https://krt.example/l/b" },
      {
        link_id: "c",
        person: EVIL,
        level: "view",
        created_at: iso(NOW - 9 * 86_400_000),
        revoked_at: iso(NOW - 86_400_000),
      },
    ],
    ended_more: true,
    working_max: 100,
  }),
  opens: async () => ({ ok: true, opens: { a: 3 } }),
  create: () => new Promise(() => {}),
  revoke: () => new Promise(() => {}),
  extend: () => new Promise(() => {}),
};

/** The frame (mounted and open), the state holder on its list, every view in every state, the form, the notices. */
async function everything(name = EVIL): Promise<HTMLElement[]> {
  vi.useFakeTimers({ now: NOW });
  const trig = document.createElement("button");
  const link = document.createElement("link");
  document.head.append(link);
  const host: ShareHost = {
    doc: document,
    trigger: trig,
    strings: ENGLISH,
    sheet: link,
    card: () => ({ id: "list00000001" as never, path: "/open/list00000001" }),
    signIn: () => {},
    fetch: async () => new Response("{}"),
  };
  const panel = mount(host, (el) => (el.append("x"), { focus: () => null, back: () => false, unmount: () => {} }));
  link.dispatchEvent(new Event("load"));
  await vi.advanceTimersByTimeAsync(0);
  panel.open();
  const frame = document.querySelector("dialog")!;
  const holder = document.createElement("div");
  const ctx: ShareCtx = {
    ui: ui(),
    pc: false,
    card: host.card()!,
    links: LINKS,
    copy: async () => "copied",
    send: null,
    say: () => {},
    signIn: () => {},
    close: () => {},
    head: () => {},
  };
  panelState(holder, ctx);
  const form0 = holder.cloneNode(true) as HTMLElement;
  await vi.advanceTimersByTimeAsync(0);
  holder.querySelector<HTMLButtonElement>('[data-k="nav"]')!.click();
  vi.useRealTimers();
  const { send: _send, ...noSend } = intents();
  const els = SCREENS.map((d, i) =>
    linkScreen(
      ui(),
      { ...d, name, url: d.url === "" ? "" : `https://krt.example/l/x#${name}` },
      i === 0 ? noSend : intents(),
    ),
  );
  const rows = [
    { id: "a", name, level: "view" as const, term: term() },
    { id: "b", name, level: "data" as const, term: SOON },
    { id: "c", name, level: "view" as const, term: NO_END },
  ];
  const ended = [{ id: "d", name, level: "view" as const, state: "revoked" as const }];
  const on = { open: () => {}, ended: () => {}, signIn: () => {} };
  const base = { ended: [], endedMore: false, endedOpen: false, notice: null };
  els.push(
    linkRows(ui(), { ...base, pc: false, rows, ended, endedMore: true, endedOpen: true }, on),
    linkRows(ui(), { ...base, pc: true, rows }, on),
    linkRows(ui(), { ...base, pc: false, rows: [], notice: "offline" }, on),
    linkRows(ui(), { ...base, pc: false, rows: null }, on),
  );
  const f = form({ doc: document, text: SHARE_ENGLISH, onSubmit: () => new Promise(() => {}) });
  f.setNames([name, "Mom"]);
  f.el.querySelector<HTMLInputElement>(".sp-field")!.value = name;
  f.el.dispatchEvent(new Event("submit", { cancelable: true }));
  f.setError("refused");
  f.setWait("Try again in 0:46");
  els.push(
    f.el,
    ...(["offline", "session", "rate", "cap", "unavailable"] as const).map((k) =>
      notice(k, { doc: document, text: SHARE_ENGLISH, onSignIn: () => {} }),
    ),
  );
  // The holder's form screen (cloned before it went to the list) last, so the live form above is the one queried.
  document.body.replaceChildren(frame, holder, ...els, form0);
  return [frame, holder, ...els];
}

describe("the panel's DOM", () => {
  it("a name or a link is only ever text: no element comes from it", async () => {
    await everything();
    expect(document.body.querySelectorAll("img, script, [onerror]")).toHaveLength(0);
    const names = [...document.body.querySelectorAll(".su-name, .su-row__name, .sp-name")].map((n) => n.textContent);
    expect(names.length).toBeGreaterThan(30);
    expect(new Set(names)).toEqual(new Set([EVIL, "Mom", "Active links"]));
    expect(document.body.querySelector<HTMLInputElement>(".su-url")?.value).toBe(`krt.example/l/x#${EVIL}`);
    expect(document.body.querySelector<HTMLInputElement>(".sp-field")?.value).toBe(EVIL);
    expect(document.body.querySelector(".su-ls")?.getAttribute("aria-label")).toBe(`Link for ${EVIL}`);
    expect(document.body.querySelector("button.su-row")?.getAttribute("aria-label")).toBe(`Open link for ${EVIL}`);
  });

  it("no style attribute anywhere; the frame is never translated (one translate=no for all of it)", async () => {
    const [frame] = await everything();
    expect(document.body.querySelectorAll("[style]")).toHaveLength(0);
    expect(frame!.getAttribute("translate")).toBe("no");
  });

  it("every button is a type=button but Create (the form's submit), every icon hidden from screen readers", async () => {
    await everything();
    for (const b of document.body.querySelectorAll("button"))
      expect(b.getAttribute("type"), b.className).toBe(b.classList.contains("sp-go") ? "submit" : "button");
    for (const s of document.body.querySelectorAll("svg:not([role=img])"))
      expect(s.getAttribute("aria-hidden")).toBe("true");
  });

  it("every id is unique, and every aria reference points at an element", async () => {
    await everything();
    const ids = [...document.body.querySelectorAll("[id]")].map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of document.body.querySelectorAll("[aria-labelledby], [aria-describedby], [aria-controls]")) {
      for (const a of ["aria-labelledby", "aria-describedby", "aria-controls"]) {
        const ref = e.getAttribute(a);
        if (ref !== null) expect(document.getElementById(ref), `${a}=${ref}`).not.toBeNull();
      }
    }
  });

  it("the small pieces: a level's words, the day keys, a glyph on its own", () => {
    expect([levelWords(ui(), "view"), levelWords(ui(), "data")]).toEqual(["View", "Edit data"]);
    expect(Object.values(DAYS_KEY).map((k) => SHARE_EN[k])).toEqual(["1 day", "7 days", "30 days"]);
    expect(glyph(ui(), NO_END).getAttribute("class")).toBe("su-g su-g--inf");
  });
});

describe("the panel's stylesheet (src/share/share.css, after src/ui/ui.css)", () => {
  /** The CSS without its comments. */
  const bare = async (rel: string) => (await shellFile(rel)).replace(/\/\*[\s\S]*?\*\//g, "");

  it("styles exactly the classes the panel draws: none missing, none dead", async () => {
    await everything("Ann");
    const own = /^(su|sp|sheet)-/;
    const drawn = new Set(
      [...document.body.querySelectorAll("[class]")].flatMap((e) => [...e.classList]).filter((c) => own.test(c)),
    );
    const styled = new Set(
      [...(await bare("src/share/share.css")).matchAll(/\.((?:su|sp|sheet)-[\w-]+)/g)].map((m) => m[1]!),
    );
    expect([...drawn].filter((c) => !styled.has(c)).sort(), "drawn, not styled").toEqual([]);
    expect([...styled].filter((c) => !drawn.has(c)).sort(), "styled, never drawn").toEqual([]);
  });

  it("every token it reads is shell.css's or its own", async () => {
    const text = `${await bare("src/ui/ui.css")}\n${await bare("src/share/share.css")}`;
    const defined = new Set(
      [...`${await bare("src/shell.css")}\n${text}`.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!),
    );
    const read = new Set([...text.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]!));
    expect([...read].filter((v) => !defined.has(v)).sort()).toEqual([]);
    // And each token it defines is read (by it, or by ui.css).
    const own = [...(await bare("src/share/share.css")).matchAll(/[{;\s](--[\w-]+)\s*:/g)].map((m) => m[1]!);
    expect(own.filter((v) => !read.has(v))).toEqual([]);
  });

  it("item B21: shell.css defines only the tokens the shell reads; the panel's own are a :root of share.css, light and dark", async () => {
    const shell = await bare("src/shell.css");
    const defs = (css: string): string[] => [...new Set([...css.matchAll(/[{;\s](--[\w-]+)\s*:/g)].map((m) => m[1]!))];
    const reads = (css: string): Set<string> => new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]!));
    const shellReads = reads(shell);
    expect(
      defs(shell).filter((v) => !shellReads.has(v)),
      "defined in shell.css, read only by the panel or by none",
    ).toEqual([]);
    const share = await bare("src/share/share.css");
    const root = (css: string): string => /(?:^|\})\s*:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const light = defs(root(share));
    const dark = defs(root(/@media \(prefers-color-scheme: dark\)\s*\{\s*(:root\s*\{[^}]*\})/.exec(share)?.[1] ?? ""));
    expect([light.length > 0, dark.filter((v) => !light.includes(v))]).toEqual([true, []]);
    // Each is read by the panel (share.css or ui.css), and none is the shell's too.
    const panelReads = reads(`${await bare("src/ui/ui.css")}\n${share}`);
    expect([light.filter((v) => !panelReads.has(v)), light.filter((v) => shellReads.has(v))]).toEqual([[], []]);
  });

  it("the system's switches, not the mockups': prefers-color-scheme and prefers-reduced-motion", async () => {
    const text = await bare("src/share/share.css");
    expect(text).not.toMatch(/data-theme|data-reduced|--k-slow|--d-[a-z]|reshare-|term-|rows-|k-i\b|!important/);
    expect(text).toMatch(/@media \(prefers-color-scheme: dark\)/);
    expect(text).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(text).not.toMatch(/@import|url\(https?:/);
  });

  it("its keyframes move only by opacity and transform", async () => {
    const text = await bare("src/share/share.css");
    const props = new Set<string>();
    for (const m of text.matchAll(/@keyframes [\w-]+ \{([\s\S]*?\})\s*\}/g)) {
      for (const p of m[1]!.matchAll(/([\w-]+)\s*:/g)) props.add(p[1]!);
    }
    expect(props.size).toBeGreaterThan(0);
    expect([...props].sort()).toEqual(["opacity", "transform"]);
  });
});

describe("the panel's words (src/share/words.ts, src/share/i18n)", () => {
  it("one file for each language of the chrome but English; never Russian or Belarusian", () => {
    expect(Object.keys(FILES).sort()).toEqual(LOCALES.filter((l) => l !== "en").sort());
    expect(Object.keys(FILES).some((c) => c === "ru" || c === "be")).toBe(false);
  });

  it("exactly the English keys, in its order, each a trimmed one-line text with the English slots, short enough", () => {
    const keys = Object.keys(SHARE_EN);
    // A text, or each form of a count's words: a form has the slots of its English form, or none (Opened once).
    const texts = (v: string | Plural, en: string | Plural): [string, string, boolean][] =>
      typeof v === "string" && typeof en === "string"
        ? [[v, en, false]]
        : Object.entries(v).map(([c, f]) => [f, (en as Plural)[c] ?? (en as Plural).other, true]);
    for (const [code, table] of Object.entries(FILES)) {
      expect(Object.keys(table), code).toEqual(keys);
      for (const [k, v] of Object.entries(table)) {
        const en = SHARE_EN[k as keyof typeof SHARE_EN];
        expect(typeof v, `${code}.${k}`).toBe(typeof en);
        for (const [w, english, form] of texts(v, en)) {
          expect(w.trim() === w && w !== "" && !w.includes("\n"), `${code}.${k}`).toBe(true);
          expect(w, `${code}.${k}`).not.toMatch(/'/);
          if (form)
            expect(
              slotsOf(w).every((s) => slotsOf((en as Plural).other).includes(s)),
              `${code}.${k}: ${w}`,
            ).toBe(true);
          else expect(slotsOf(w), `${code}.${k}`).toEqual(slotsOf(english));
          // Short enough for a row or a button: no text runs past twice its English (and at least 24 characters).
          expect(w.length, `${code}.${k}`).toBeLessThanOrEqual(Math.max(24, english.length * 2.2));
        }
      }
    }
  });

  // The open count (decision 124, «Відкрито N разів»): Intl.PluralRules of the language picks the form.
  const COUNTS = [...Array.from({ length: 201 }, (_, i) => i), 1000, 1001, 1_000_000, 1_000_001];
  const LANGS: [string, ShareTable | null][] = [["en", null], ...Object.entries(FILES)];

  it("a count's words: every plural category of the language's PluralRules, the exact 0, and nothing else", () => {
    for (const [code, table] of LANGS) {
      const tag = localeTag(code as Locale);
      const forms = (table ?? SHARE_EN).shareOpens as Plural;
      const want = ["0", ...new Intl.PluralRules(tag).resolvedOptions().pluralCategories];
      expect(Object.keys(forms).sort(), code).toEqual(want.sort());
      const rules = new Intl.PluralRules(tag);
      for (const n of COUNTS) expect(Object.keys(forms), `${code} ${n}`).toContain(rules.select(n));
    }
  });

  it("each count in each language: a whole text, with the count worded as Intl words it (but 0 and 1 may say it)", () => {
    for (const [code, table] of LANGS) {
      const t = shareText(localeTag(code as Locale), table);
      const num = new Intl.NumberFormat(t.tag);
      for (const n of COUNTS) {
        const w = t.n("shareOpens", n);
        expect(w, `${code} ${n}`).not.toMatch(/[{}]|undefined/);
        if (n > 1) expect(w, `${code} ${n}`).toContain(num.format(n));
      }
      // 0 has its own words in every language (never "Opened 0 times", never French's "one" form).
      expect(t.n("shareOpens", 0), code).toBe(((table ?? SHARE_EN).shareOpens as Plural)["0"]);
      expect(t.n("shareOpens", 0), code).not.toMatch(/0/);
    }
  });

  it("Ukrainian: Відкрито 1 раз, 2 рази, 5 разів, 21 раз; English: Opened once, Opened 5 times", () => {
    const u = shareText(localeTag("uk"), uk);
    expect([1, 2, 5, 21, 22, 25, 111, 1000].map((n) => u.n("shareOpens", n))).toEqual([
      "Відкрито 1 раз",
      "Відкрито 2 рази",
      "Відкрито 5 разів",
      "Відкрито 21 раз",
      "Відкрито 22 рази",
      "Відкрито 25 разів",
      "Відкрито 111 разів",
      "Відкрито 1\u00a0000 разів",
    ]);
    expect(u.n("shareOpens", 0)).toBe("Ще не відкривали");
    expect([0, 1, 2, 5, 1234].map((n) => SHARE_ENGLISH.n("shareOpens", n))).toEqual([
      "Not opened yet",
      "Opened once",
      "Opened 2 times",
      "Opened 5 times",
      "Opened 1,234 times",
    ]);
  });

  it("a category the file lacks (the phone's Intl knows one more) reads as the other form", () => {
    const t = shareText("uk", { shareOpens: { 0: "Ще не відкривали", other: "Відкрито {n} р." } });
    expect([t.n("shareOpens", 0), t.n("shareOpens", 5)]).toEqual(["Ще не відкривали", "Відкрито 5 р."]);
  });

  it("item B15: every key is read by a source of the panel; none is kept for nothing", async () => {
    const files = async (dir: string): Promise<string[]> =>
      (await shellDir(dir)).filter((f) => f.endsWith(".ts")).map((f) => `${dir}/${f}`);
    const sources = [
      ...(await files("src/share")).filter((f) => !f.endsWith("/words.ts")),
      ...(await files("src/share/view")),
    ];
    const text = (await Promise.all(sources.map((f) => shellFile(f)))).join("\n");
    expect(Object.keys(SHARE_EN).filter((k) => !new RegExp(`["'\`]${k}["'\`]`).test(text))).toEqual([]);
  });

  it("each language words a screen with its own Intl tag", () => {
    const t = shareText(localeTag("zh"), zh as ShareTable);
    const el = linkRows(
      { ...t, doc: document },
      {
        pc: false,
        rows: [{ id: "a", name: "Ann", level: "data", term: term() }],
        ended: [],
        endedMore: false,
        endedOpen: false,
        notice: null,
      },
      { open: () => {}, ended: () => {}, signIn: () => {} },
    );
    expect(t.tag).toBe("zh-Hans");
    expect(el.querySelector("button")?.getAttribute("aria-label")).toBe("打开Ann的链接");
  });
});
