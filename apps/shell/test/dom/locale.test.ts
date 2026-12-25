// The chrome's words (ARCHITECTURE 9.15, decision 121): the English table and the choice of language
// (src/shell/strings.ts), the words of each state's line (src/client/card-state.ts statusKeys), and the runtime table
// (src/shell/locale.ts) with a fake fetch and fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { START, statusKeys, type CardState } from "../../src/client/card-state.ts";
import { CARD_ENDS } from "../../src/client/faults.ts";
import { LOCALE_HASH, LOCALE_VERSION } from "../../src/generated/locale.gen.ts";
import {
  decodeLocale,
  ENGLISH,
  languagesOf,
  LOCALE_WAIT_MS,
  localePath,
  startLocale,
  type LocaleDeps,
} from "../../src/shell/locale.ts";
import { EN, fill, localeTag, LOCALES, NEVER, NOTE_TEXT, pickLocale, type TextKey } from "../../src/shell/strings.ts";

describe("pickLocale", () => {
  it("takes the first offered language of the list, by its primary subtag", () => {
    expect(pickLocale(["uk-UA", "en"])).toBe("uk");
    expect(pickLocale(["de-AT"])).toBe("de");
    expect(pickLocale(["pt-BR"])).toBe("pt");
    expect(pickLocale(["pt-PT"])).toBe("pt");
    expect(pickLocale(["EN-us", "uk"])).toBe("en");
    expect(pickLocale(["kk", "sk_SK"])).toBe("sk");
    expect(pickLocale(["es-419"])).toBe("es");
  });

  it("English when nothing is offered: no list, an unknown language, or Russian or Belarusian alone", () => {
    expect(pickLocale([])).toBe("en");
    expect(pickLocale(["kk"])).toBe("en");
    expect(pickLocale(["ru-RU"])).toBe("en");
    expect(pickLocale(["ru", "ru-RU"])).toBe("en");
    expect(pickLocale(["be"])).toBe("en");
    expect(pickLocale(["be-BY", "ru"])).toBe("en");
  });

  it("never Russian: ru then uk is uk, ru then de is de", () => {
    expect(pickLocale(["ru", "uk"])).toBe("uk");
    expect(pickLocale(["ru-RU", "de-DE", "en"])).toBe("de");
  });

  it("Chinese only in Simplified script: zh-Hans, zh-CN, zh-SG and zh alone; Traditional goes on to the next", () => {
    for (const t of ["zh", "zh-CN", "zh-SG", "zh-Hans", "zh-Hans-CN", "zh_CN"]) expect(pickLocale([t]), t).toBe("zh");
    for (const t of ["zh-TW", "zh-HK", "zh-MO", "zh-Hant", "zh-Hant-TW"]) expect(pickLocale([t]), t).toBe("en");
    expect(pickLocale(["zh-TW", "de"])).toBe("de");
    expect(pickLocale(["zh-Hant", "zh-CN"])).toBe("zh");
  });

  it("offers the 16 languages, English first, and never ru or be", () => {
    expect(LOCALES).toEqual([
      "en",
      "uk",
      "sk",
      "cs",
      "pl",
      "de",
      "fr",
      "es",
      "it",
      "pt",
      "nl",
      "ro",
      "hu",
      "tr",
      "ja",
      "zh",
    ]);
    expect(NEVER).toEqual(["ru", "be"]);
    for (const n of NEVER) expect(LOCALES).not.toContain(n);
  });

  it("gives Intl a full tag: Simplified script for zh, Brazil for pt, Latin America for es", () => {
    expect(localeTag("zh")).toBe("zh-Hans");
    expect(localeTag("pt")).toBe("pt-BR");
    expect(localeTag("es")).toBe("es-419");
    expect(localeTag("uk")).toBe("uk");
    expect(new Intl.DateTimeFormat(localeTag("zh")).resolvedOptions().locale).toMatch(/^zh/);
  });

  it("fill puts each {name} in once, as text, and leaves the rest", () => {
    expect(fill("Back to {title}", { title: "<b>$&</b>" })).toBe("Back to <b>$&</b>");
    expect(fill("{a} {b}", { a: "1" })).toBe("1 {b}");
    expect(fill("plain")).toBe("plain");
  });
});

describe("the status line's words", () => {
  it("every key of every state's line is in the English table (client/card-state.ts statusKeys)", () => {
    const states: CardState[] = [
      START,
      { kind: "live", level: "data" },
      { kind: "offline", level: null },
      { kind: "failing" },
      { kind: "unloadable", level: null },
      ...CARD_ENDS.flatMap((end) =>
        (["gone", "session", "member"] as const).map((screen) => ({ kind: "ended", end, screen }) as const),
      ),
    ];
    const seen = new Set<string>();
    for (const s of states) {
      for (const holder of ["link", "owner", "via"] as const) {
        for (const k of statusKeys(s, holder) ?? []) {
          expect(EN[k as TextKey], `${JSON.stringify(s)} ${holder}`).toMatch(/\S/);
          seen.add(k);
        }
      }
    }
    expect([...seen].sort()).toEqual([
      "failing",
      "gone",
      "goneAsk",
      "loading",
      "netLine",
      "notShared",
      "offline",
      "session",
      "sessionLine",
      "unloadable",
    ]);
    expect(EN.notShared).toBe(NOTE_TEXT.notShared);
  });
});

describe("the runtime table", () => {
  const keys = Object.keys(EN) as TextKey[];
  const body = (words: Partial<Record<TextKey, string>> = {}, v = LOCALE_VERSION): unknown => ({
    v,
    shell: keys.map((k) => words[k] ?? `${EN[k]}*`),
  });
  let fetched: { url: string; init: RequestInit }[];
  let answer: () => Promise<Response>;
  const deps = (languages: string[], root?: { lang: string }): LocaleDeps => ({
    languages,
    fetch: (url, init) => {
      fetched.push({ url, init });
      return answer();
    },
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    root: root ?? null,
  });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    fetched = [];
  });
  afterEach(() => vi.useRealTimers());

  it("decodeLocale reads the current version's array in the key order of EN, and nothing else", () => {
    const t = decodeLocale(body({ backTo: "Назад до «{title}»" }));
    expect(t?.backTo).toBe("Назад до «{title}»");
    expect(t?.loading).toBe("Loading…*");
    expect(decodeLocale(body({}, "00000000"))).toBeNull();
    expect(decodeLocale({ v: LOCALE_VERSION, shell: keys.slice(1) })).toBeNull();
    expect(decodeLocale({ v: LOCALE_VERSION, shell: [...keys.map(() => "x"), "y"] })).toBeNull();
    expect(decodeLocale({ v: LOCALE_VERSION, shell: keys.map((_, i) => (i === 3 ? "" : "x")) })).toBeNull();
    expect(decodeLocale({ v: LOCALE_VERSION, shell: keys.map((_, i) => (i === 3 ? 1 : "x")) })).toBeNull();
    expect(decodeLocale(null)).toBeNull();
    expect(decodeLocale("x")).toBeNull();
  });

  it("the file's name holds the build's hash", () => {
    expect(LOCALE_HASH).toMatch(/^[0-9a-f]{8}$/);
    expect(localePath("uk")).toBe(`/l-uk.${LOCALE_HASH}.json`);
  });

  it("English: the default table, settled, with no fetch", () => {
    for (const l of [["en-GB"], ["ru"], [], ["zh-TW"]]) {
      const s = startLocale(deps(l));
      expect(s).toBe(ENGLISH);
      expect([s.settled, s.tag, s.t("loading")]).toEqual([true, "en", "Loading…"]);
    }
    expect(fetched).toEqual([]);
  });

  it("Ukrainian: one fetch without credentials; English until the table is in, then its words, its tag and lang", async () => {
    answer = async () => new Response(JSON.stringify(body({ loading: "Завантаження…" })), { status: 200 });
    const root = { lang: "en" };
    const s = startLocale(deps(["uk-UA"], root));
    const seen = vi.fn();
    s.on(seen);
    expect([s.settled, s.t("loading"), s.tag]).toEqual([false, "Loading…", "en"]);
    await flush();
    expect(fetched).toEqual([{ url: `/l-uk.${LOCALE_HASH}.json`, init: { credentials: "omit" } }]);
    expect([s.settled, s.t("loading"), s.tag, root.lang]).toEqual([true, "Завантаження…", "uk", "uk"]);
    expect(seen).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LOCALE_WAIT_MS);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(s.t("backTo", { title: "Меню" })).toBe("Back to {title}*".replace("{title}", "Меню"));
  });

  it("an old hash (404), a bad file or a network error: English, settled, lang unchanged", async () => {
    for (const a of [
      async () => new Response("Not found", { status: 404 }),
      async () => new Response(JSON.stringify(body({}, "ffffffff")), { status: 200 }),
      async () => new Response("{", { status: 200 }),
      () => Promise.reject(new TypeError("offline")),
    ]) {
      answer = a;
      const root = { lang: "en" };
      const s = startLocale(deps(["de"], root));
      await flush();
      expect([s.settled, s.t("loading"), s.tag, root.lang]).toEqual([true, "Loading…", "en", "en"]);
    }
  });

  it("a network error asks once more when the browser comes online, and only once; a 404 never asks again", async () => {
    const onlines: (() => void)[] = [];
    const withOnline = (l: string[], root?: { lang: string }): LocaleDeps => ({
      ...deps(l, root),
      online: (f) => void onlines.push(f),
    });
    answer = () => Promise.reject(new TypeError("offline"));
    const root = { lang: "en" };
    const s = startLocale(withOnline(["uk"], root));
    const seen = vi.fn();
    s.on(seen);
    await flush();
    expect([fetched.length, onlines.length, s.settled, s.t("loading")]).toEqual([1, 1, true, "Loading…"]);
    // Still offline at the first "online": that fetch fails too, and nothing waits for another one.
    onlines.shift()!();
    await flush();
    expect([fetched.length, onlines.length, s.t("loading")]).toEqual([2, 0, "Loading…"]);

    fetched.length = 0;
    const t = startLocale(withOnline(["uk"], root));
    t.on(seen);
    await flush();
    answer = async () => new Response(JSON.stringify(body({ loading: "Завантаження…" })), { status: 200 });
    onlines.shift()!();
    await flush();
    expect([fetched.length, t.t("loading"), t.tag, root.lang]).toEqual([2, "Завантаження…", "uk", "uk"]);

    fetched.length = 0;
    answer = async () => new Response("Not found", { status: 404 });
    startLocale(withOnline(["de"]));
    await flush();
    expect([fetched.length, onlines.length]).toEqual([1, 0]);
  });

  it("early text waits at most LOCALE_WAIT_MS; a table that comes later replaces the English once more", async () => {
    let arrive!: (r: Response) => void;
    answer = () => new Promise((r) => (arrive = r));
    const s = startLocale(deps(["ja"]));
    const seen = vi.fn();
    s.on(seen);
    vi.advanceTimersByTime(LOCALE_WAIT_MS - 1);
    expect(s.settled).toBe(false);
    vi.advanceTimersByTime(1);
    expect([s.settled, s.t("loading")]).toEqual([true, "Loading…"]);
    expect(seen).toHaveBeenCalledTimes(1);
    arrive(new Response(JSON.stringify(body({ loading: "読み込み中…" })), { status: 200 }));
    await flush();
    expect([s.t("loading"), s.tag]).toEqual(["読み込み中…", "ja"]);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("languagesOf: navigator.languages, else navigator.language, else none", () => {
    expect(languagesOf({ languages: ["uk", "en"], language: "uk" })).toEqual(["uk", "en"]);
    expect(languagesOf({ languages: [], language: "de" })).toEqual(["de"]);
    expect(languagesOf({ language: "" })).toEqual([]);
  });
});
