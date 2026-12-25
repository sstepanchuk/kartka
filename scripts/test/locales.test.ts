// The chrome's languages as files (ARCHITECTURE 9.15, decision 121): the checks of scripts/build/build-lib.ts, the
// real apps/shell/i18n files, the served files the build wrote, the bundles' words, and two facts of the sources. The
// sizes are in sizes.test.ts.
// `pnpm test` builds first, so static/ and src/generated hold this build.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  encodeLocale,
  LOCALE_FILE_RE,
  localeProblems,
  localeSetProblems,
  MANGLED_PROPS,
  shareLocaleProblems,
} from "../build/build-lib.ts";
import VIEWER_HTML from "../../apps/core/src/generated/viewer.gen.ts";
import { LOCALE_HASH, LOCALE_VERSION } from "../../apps/shell/src/generated/locale.gen.ts";
import { SHARE_EN } from "../../apps/shell/src/share/words.ts";
import {
  EN,
  LINES,
  type Locale,
  LOCALES,
  localeTag,
  NEVER,
  NOTE_TEXT,
  PILL_TEXT,
  STATUS_TEXT,
  VIEWER_TEXT,
} from "../../apps/shell/src/shell/strings.ts";

const at = (p: string): URL => new URL(`../../apps/shell/${p}`, import.meta.url);
const read = (p: string): string => readFileSync(at(p), "utf8");
const I18N = readdirSync(at("i18n")).filter((f) => f.endsWith(".json"));
const tables = (code: string): { shell: Record<string, string> } => JSON.parse(read(`i18n/${code}.json`));

describe("localeProblems and localeSetProblems", () => {
  const good = { shell: { ...EN } };

  it("a file with every key of the shell's table passes", () => {
    expect(localeProblems("xx", good, EN)).toEqual([]);
  });

  it("names a missing, empty, extra or odd text, a lost placeholder, and a text that is far too long", () => {
    const { backTo: _, ...noBackTo } = good.shell;
    expect(localeProblems("xx", { ...good, shell: noBackTo }, EN)).toEqual(["xx.shell.backTo: missing or empty"]);
    expect(localeProblems("xx", { ...good, shell: { ...good.shell, back: "" } }, EN)).toEqual([
      "xx.shell.back: missing or empty",
    ]);
    expect(localeProblems("xx", { ...good, shell: { ...good.shell, more: "x" } }, EN)).toEqual([
      "xx.shell.more: not an English key",
    ]);
    expect(localeProblems("xx", { ...good, shell: { ...good.shell, back: " Back" } }, EN)).toHaveLength(1);
    expect(localeProblems("xx", { ...good, shell: { ...good.shell, back: "Ba\nck" } }, EN)).toHaveLength(1);
    expect(localeProblems("xx", { ...good, shell: { ...good.shell, backTo: "Back to it" } }, EN)).toEqual([
      "xx.shell.backTo: placeholders none, English has title",
    ]);
    expect(localeProblems("xx", { ...good, shell: { ...good.shell, back: "x".repeat(29) } }, EN)[0]).toMatch(
      /too long/,
    );
    expect(localeProblems("xx", { ...good, shell: { ...good.shell, back: "x".repeat(28) } }, EN)).toEqual([]);
    expect(localeProblems("xx", {}, EN)).toEqual(["xx.shell: missing"]);
    expect(localeProblems("xx", { ...good, more: {} }, EN)).toEqual(["xx: unknown part more"]);
    // Item B15: the chat viewer stays English (decision 121): a table of its words is kept for nothing, so refused.
    expect(localeProblems("xx", { ...good, viewer: { ...LINES, ...VIEWER_TEXT } }, EN)).toEqual([
      "xx: unknown part viewer",
    ]);
    expect(localeProblems("xx", [], EN)).toEqual(["xx: not a JSON object"]);
  });

  it("refuses a Russian or Belarusian file, an English one, a stray one, and a missing language", () => {
    const all = LOCALES.filter((l) => l !== "en");
    expect(localeSetProblems(all, LOCALES, NEVER)).toEqual([]);
    expect(localeSetProblems([...all, "ru"], LOCALES, NEVER)).toEqual([
      "ru.json: never a language of the chrome (decision 121)",
    ]);
    expect(localeSetProblems([...all, "be"], LOCALES, NEVER)).toEqual([
      "be.json: never a language of the chrome (decision 121)",
    ]);
    expect(localeSetProblems([...all, "en"], LOCALES, NEVER)).toEqual(["en.json: English is src/shell/strings.ts"]);
    expect(localeSetProblems([...all, "kk"], LOCALES, NEVER)).toEqual(["kk.json: not in LOCALES"]);
    expect(
      localeSetProblems(
        all.filter((l) => l !== "uk"),
        LOCALES,
        NEVER,
      ),
    ).toEqual(["uk.json: missing"]);
    expect(localeSetProblems(all, [...LOCALES, "ru"], NEVER)).toContain(
      "LOCALES has ru: never a language of the chrome (decision 121)",
    );
  });

  it("encodeLocale writes the texts in the order of the keys, with the version", () => {
    expect(encodeLocale({ b: "2", a: "1" }, ["a", "b"], "0123abcd")).toBe('{"v":"0123abcd","shell":["1","2"]}');
  });
});

describe("shareLocaleProblems: the share panel's flat table, with a count's words by plural category", () => {
  const EN_ = { shareBack: "Back", shareOpens: { 0: "Not opened yet", one: "Opened once", other: "Opened {n} times" } };
  const uk = {
    shareBack: "Назад",
    shareOpens: { 0: "Ще ні", one: "{n} раз", few: "{n} рази", many: "{n} разів", other: "{n} разу" },
  };

  it("a file with the categories of its language's PluralRules and the English exact counts passes", () => {
    expect(shareLocaleProblems("uk", uk, EN_, "uk")).toEqual([]);
    expect(shareLocaleProblems("ja", { ...uk, shareOpens: { 0: "まだ", other: "{n}回" } }, EN_, "ja")).toEqual([]);
  });

  it("names a missing or extra category, a lost exact 0, a stray slot, a bad form and a text in place of the forms", () => {
    const { few: _, ...noFew } = uk.shareOpens;
    expect(shareLocaleProblems("uk", { ...uk, shareOpens: noFew }, EN_, "uk")).toEqual([
      "uk.shareOpens: forms 0,many,one,other, uk has 0,few,many,one,other",
    ]);
    expect(shareLocaleProblems("ja", uk, EN_, "ja")).toEqual([
      "ja.shareOpens: forms 0,few,many,one,other, ja has 0,other",
    ]);
    const { 0: _z, ...noZero } = uk.shareOpens;
    expect(shareLocaleProblems("uk", { ...uk, shareOpens: noZero }, EN_, "uk")).toEqual([
      "uk.shareOpens: forms few,many,one,other, uk has 0,few,many,one,other",
    ]);
    expect(shareLocaleProblems("uk", { ...uk, shareOpens: { ...uk.shareOpens, few: "{m} рази" } }, EN_, "uk")).toEqual([
      "uk.shareOpens.few: placeholders m, English has n or none",
    ]);
    expect(
      shareLocaleProblems("uk", { ...uk, shareOpens: { ...uk.shareOpens, few: " рази" } }, EN_, "uk"),
    ).toHaveLength(1);
    expect(shareLocaleProblems("uk", { ...uk, shareOpens: { ...uk.shareOpens, few: "" } }, EN_, "uk")).toEqual([
      "uk.shareOpens.few: missing or empty",
    ]);
    expect(
      shareLocaleProblems("uk", { ...uk, shareOpens: { ...uk.shareOpens, few: "x".repeat(41) } }, EN_, "uk")[0],
    ).toMatch(/too long/);
    expect(shareLocaleProblems("uk", { ...uk, shareOpens: "{n} разів" }, EN_, "uk")).toEqual([
      "uk.shareOpens: not the forms of a count",
    ]);
    expect(shareLocaleProblems("uk", { ...uk, shareBack: { other: "Назад" } }, EN_, "uk")).toEqual([
      "uk.shareBack: missing or empty",
    ]);
  });

  it("the real files pass with their own tags (pt-BR, es-419, zh-Hans)", () => {
    for (const f of readdirSync(at("src/share/i18n"))) {
      const code = f.slice(0, -5);
      expect(
        shareLocaleProblems(code, JSON.parse(read(`src/share/i18n/${f}`)), SHARE_EN, localeTag(code as Locale)),
        code,
      ).toEqual([]);
    }
  });
});

describe("apps/shell/i18n", () => {
  it("holds exactly the 15 languages but English, never ru or be, each the shell's table only (item B15)", () => {
    const codes = I18N.map((f) => f.slice(0, -5)).sort();
    expect(codes).toEqual(LOCALES.filter((l) => l !== "en").sort());
    expect(codes).toHaveLength(15);
    for (const n of NEVER) expect(codes).not.toContain(n);
    for (const code of codes) {
      expect(localeProblems(code, tables(code), EN), code).toEqual([]);
      const t = tables(code);
      expect([Object.keys(t), Object.keys(t.shell)], code).toEqual([["shell"], Object.keys(EN)]);
    }
  });

  it("Ukrainian: the end screens and the bar, word for word", () => {
    const uk = tables("uk").shell;
    expect([uk.gone, uk.goneAsk, uk.session, uk.signIn, uk.failing]).toEqual([
      "Посилання не працює.",
      "Попросіть нове посилання в того, хто ним поділився.",
      "Сеанс завершився.",
      "Увійти знову",
      "Немає з’єднання.",
    ]);
    expect(uk.backTo).toBe("Назад до «{title}»");
  });
});

describe("the served files", () => {
  const files = readdirSync(at("static")).filter((f) => f.startsWith("l-"));

  it("one per language, named by the hash of this build, each the encoding of its i18n file", () => {
    expect(files.sort()).toEqual(
      LOCALES.filter((l) => l !== "en")
        .map((l) => `l-${l}.${LOCALE_HASH}.json`)
        .sort(),
    );
    for (const f of files) {
      expect(f).toMatch(LOCALE_FILE_RE);
      const code = f.slice(2, 4);
      expect(read(`static/${f}`)).toBe(encodeLocale(tables(code).shell, Object.keys(EN), LOCALE_VERSION));
    }
  });
});

describe("the bundles", () => {
  const shellJs = read("static/shell.js");
  const viewer = VIEWER_HTML;
  const only = (a: Record<string, string>, b: Record<string, string>): string[] => {
    const other = new Set(Object.values(b));
    return Object.values(a).filter((s) => !other.has(s));
  };
  /** `s` as a whole string literal of the minified code (esbuild writes … as \u2026). */
  const has = (code: string, s: string): boolean => {
    const body = JSON.stringify(s).slice(1, -1).replace(/…/g, "\\u2026");
    return [`"${body}"`, `'${body}'`, `\`${body}\``].some((q) => code.includes(q));
  };

  it("shell.js has none of the viewer's own words, and the viewer none of the shell's", () => {
    const shellWords = { ...STATUS_TEXT, ...NOTE_TEXT, ...PILL_TEXT, frame: EN.frame };
    const viewerWords = { ...LINES, ...VIEWER_TEXT, loading: STATUS_TEXT.loading };
    expect(has(shellJs, STATUS_TEXT.loading) && has(viewer, STATUS_TEXT.loading)).toBe(true);
    for (const s of only(viewerWords, shellWords)) expect(has(shellJs, s), s).toBe(false);
    for (const s of only(NOTE_TEXT, viewerWords)) expect(has(viewer, s), s).toBe(false);
    expect(has(viewer, PILL_TEXT.backTo)).toBe(false);
    expect(viewer.includes(LOCALE_HASH)).toBe(false);
  });

  it("no word of a string table is a shortened name (build-lib MANGLED_PROPS)", () => {
    const keys = new Set([...Object.keys(EN), ...Object.keys(LINES), ...Object.keys(VIEWER_TEXT)]);
    expect(MANGLED_PROPS.filter((n) => keys.has(n))).toEqual([]);
  });
});

// The rule that a locale call takes the chosen tag is apps/shell/test/dom/source-rules.test.ts's (one table of rules
// over all of src).
describe("the sources", () => {
  it("the back label refuses the characters that a person's name refuses: deck.ts LABEL_BAD_RE is contracts.ts PERSON_BAD_RE", () => {
    const label = /^const LABEL_BAD_RE = \/(.+)\/gu;/m.exec(read("src/shell/deck.ts"))?.[1];
    const person = /export const PERSON_BAD_RE = \/(.+)\/u;/.exec(read("../../packages/proto/src/share.ts"))?.[1];
    expect(label).toBeDefined();
    expect(label).toBe(person);
  });

  it("the chrome's own markup is never translated by the browser: translate=no on each piece", () => {
    const html = read("static/index.html");
    expect(html).toMatch(/<p id="status"[^>]* translate="no">Loading…<\/p>/);
    expect(html).toMatch(/<p class="agents" translate="no">/);
    expect(html).toContain('<html lang="en" data-state="loading">');
    expect(EN.loading).toBe("Loading…");
    const views = ["pill", "toast", "loader"].map((v) => read(`src/shell/views/${v}.ts`)).join("\n");
    // The pill, the line, the toast and the loader (its caption).
    expect(views.match(/setAttribute\("translate", "no"\)/g)).toHaveLength(4);
  });
});
