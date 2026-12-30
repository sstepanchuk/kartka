// The share panel's state holder (src/share/view/state.ts; «Ще раз» А, «Рядки» А, «Термін» А, «ПК» А): the form
// first with the recent names, Create to the link screen, Active links pushed with Back, a row to its link screen,
// Copy and Send in the tap, Extend with its steps, Revoke asked in place, the notices, and where the focus goes. The
// links client is a fake that answers as the route does (core routes/owner/links-api.ts, decision 122's extend); the
// client's own request shapes are checked at the end on linksApi and through the real route (core's
// routes/owner/links-api.test.ts).
import type { LinkWire, OpensWire } from "@kartka/proto/share";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linksApi, type LinksApi, type LinksResult } from "../../src/share/links.ts";
import { copyLink, sendLink } from "../../src/share/send.ts";
import type { ShareCtx, ShareView } from "../../src/share/types.ts";
import { DAY_MS } from "../../src/share/view/format.ts";
import { COPIED_MS, OK_MS, panelState, recentNames, REVOKE_ARM_MS } from "../../src/share/view/state.ts";
import { SHARE_ENGLISH } from "../../src/share/words.ts";

const NOW = Date.parse("2026-12-24T12:00:00Z");
/** A moment as the panel words it, in this machine's zone (the panel uses the phone's); the year if not this one. */
const dt = (ms: number): string =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    ...(new Date(ms).getFullYear() === new Date(NOW).getFullYear() ? {} : { year: "numeric" }),
  }).format(ms);
const iso = (ms: number): string => new Date(ms).toISOString();
const url = (id: string): string => `https://krt.example/s/${id}.AAAA`;
const mk = (
  id: string,
  person: string,
  o: Partial<LinkWire> & { age?: number; life?: number | null } = {},
): LinkWire => {
  const age = o.age ?? DAY_MS;
  const life = o.life === undefined ? 7 * DAY_MS : o.life;
  return {
    link_id: id,
    person,
    level: o.level ?? "view",
    created_at: iso(NOW - age),
    ...(life === null ? {} : { expires_at: iso(NOW - age + life) }),
    ...(o.revoked_at === undefined ? { url: url(id) } : { revoked_at: o.revoked_at }),
  };
};
const SEED: LinkWire[] = [
  mk("Lk1Mom00", "Mom"),
  mk("Lk2Dasha", "Dasha", { level: "data", life: null, age: 3 * DAY_MS }),
  mk("Lk4Dad00", "Dad", { life: 30 * DAY_MS }),
  mk("Lk6Olia0", "Olia", { age: 9 * DAY_MS, life: 30 * DAY_MS, revoked_at: iso(NOW - 2 * DAY_MS) }),
];

type Calls = { op: string; arg: unknown }[];
function fakeLinks(
  over: Partial<LinksApi> = {},
  seed: readonly LinkWire[] = SEED,
  max = 100,
): { api: LinksApi; calls: Calls } {
  const calls: Calls = [];
  const api: LinksApi = {
    list: async () => (
      calls.push({ op: "list", arg: null }), { ok: true, links: seed, ended_more: false, working_max: max }
    ),
    // As the route (item B26): by link_id, a link it does not name opened 0 times.
    opens: async () => (calls.push({ op: "opens", arg: null }), { ok: true, opens: { Lk4Dad00: 3 } }),
    create: async (input) => {
      calls.push({ op: "create", arg: input });
      const link = {
        link_id: "LkNew000",
        person: input.person,
        level: input.level,
        created_at: iso(NOW),
        ...(input.expires_in === undefined ? {} : { expires_at: iso(NOW + input.expires_in * 1000) }),
        url: url("LkNew000"),
      };
      return { ok: true, link };
    },
    revoke: async (id) => {
      calls.push({ op: "revoke", arg: id });
      const { url: _u, ...rest } = seed.find((x) => x.link_id === id)!;
      return { ok: true, link: { ...rest, revoked_at: iso(NOW) } };
    },
    // As the route: on the link's end, or from now for a link with none; null: no end. The row with its url.
    extend: async (input) => {
      calls.push({ op: "extend", arg: input });
      const l = seed.find((x) => x.link_id === input.link_id);
      if (l === undefined) return { ok: false, error: "unavailable", status: 404 };
      const { expires_at, ...rest } = l;
      if (input.expires_in === null) return { ok: true, link: rest };
      const base = input.from === "now" ? NOW : Date.parse(expires_at!);
      return { ok: true, link: { ...rest, expires_at: iso(base + input.expires_in * 1000) } };
    },
    ...over,
  };
  return { api, calls };
}

function rig(
  links: LinksApi,
  o: { pc?: boolean; send?: boolean | NonNullable<ShareCtx["send"]>; copy?: ShareCtx["copy"]; at?: string } = {},
) {
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  const log: string[] = [];
  const head = { title: "", back: null as (() => void) | null };
  const ctx: ShareCtx = {
    ui: { ...SHARE_ENGLISH, doc: document },
    pc: o.pc === true,
    card: {
      id: "list00000001" as ShareCtx["card"]["id"],
      path: "/open/list00000001",
      ...(o.at === undefined ? {} : { at: o.at }),
    },
    links,
    copy: o.copy ?? (async (u) => (log.push(`copy ${u}`), "copied")),
    send:
      o.send === false ? null : typeof o.send === "function" ? o.send : async (u) => (log.push(`send ${u}`), "sent"),
    say: (t) => void log.push(`say ${t}`),
    signIn: () => void log.push("sign in"),
    close: () => void log.push("close"),
    head: (title, back) => {
      head.title = title;
      head.back = back;
    },
  };
  const view: ShareView = panelState(root, ctx);
  const q = <E extends Element = HTMLElement>(s: string): E | null => root.querySelector<E>(s);
  const qq = (s: string): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(s)];
  const k = <E extends Element = HTMLButtonElement>(key: string): E => root.querySelector<E>(`[data-k="${key}"]`)!;
  const field = (): HTMLInputElement => q<HTMLInputElement>(".sp-field")!;
  const typeName = (v: string): void => {
    field().value = v;
    field().dispatchEvent(new Event("input"));
  };
  const submit = (): void =>
    void q<HTMLFormElement>(".sp-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  const create = async (name: string): Promise<void> => {
    typeName(name);
    submit();
    await settle();
  };
  return { ctx, view, root, head, log, q, qq, k, field, typeName, submit, create };
}

const settle = async (): Promise<void> => void (await vi.advanceTimersByTimeAsync(0));

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("the form first", () => {
  it("Share this card, no Back; the card's recent names as chips; Active links with the working count", async () => {
    const r = rig(fakeLinks().api);
    expect([r.head.title, r.head.back, r.k("nav").querySelector(".su-row__sub")?.textContent]).toEqual([
      "Share this card",
      null,
      "",
    ]);
    await settle();
    expect(r.qq(".sp-name").map((b) => b.textContent)).toEqual(["Mom", "Dad", "Dasha", "Olia"]);
    expect(r.k("nav").textContent).toBe("Active links3");
    expect(recentNames([mk("a", "Ann"), mk("b", " ann "), mk("c", "Bo", { age: 0 })])).toEqual(["Bo", "Ann"]);
  });

  it("the focus: on PC the name (Tab goes on from it), on the phone the frame's own (no keyboard pops up)", () => {
    expect(rig(fakeLinks().api, { pc: true }).view.focus()).toBe(document.querySelector(".sp-field"));
    expect(rig(fakeLinks().api).view.focus()).toBeNull();
  });

  it("Create: the link screen, New link with Back to the form, the focus on Copy; Never sends no expires_in", async () => {
    const f = fakeLinks();
    const r = rig(f.api);
    await settle();
    r.q<HTMLButtonElement>('.sp-seg__opt[data-value="data"]')!.click();
    r.q<HTMLButtonElement>('.sp-chips__opt[data-value="never"]')!.click();
    await r.create("Sasha");
    expect(f.calls.at(-1)).toEqual({ op: "create", arg: { person: "Sasha", level: "data" } });
    expect([r.head.title, r.head.back !== null, r.q(".su-ls")?.classList.contains("is-fresh")]).toEqual([
      "New link",
      true,
      true,
    ]);
    expect([r.q(".su-name")?.textContent, r.q(".su-line")?.textContent, r.q(".su-ready")?.textContent]).toEqual([
      "Sasha",
      "Edit data · No end",
      "Link ready",
    ]);
    expect(document.activeElement).toBe(r.k("copy"));
    expect(r.q(".su-ls")?.classList.contains("is-push")).toBe(true);
    // Back: the form again, its name kept, the focus on Active links, which counts the new link.
    r.head.back!();
    expect([
      r.head.title,
      r.field().value,
      document.activeElement,
      r.k("nav").querySelector(".su-row__sub")?.textContent,
    ]).toEqual(["Share this card", "Sasha", r.k("nav"), "4"]);
    r.typeName("");
    expect(r.qq(".sp-name")[0]?.textContent).toBe("Sasha");
  });

  it("Make another link: the form again, the name empty and focused; the access and the end stay", async () => {
    const f = fakeLinks();
    const r = rig(f.api);
    await settle();
    r.q<HTMLButtonElement>('.sp-seg__opt[data-value="data"]')!.click();
    await r.create("Sasha");
    r.k("another").click();
    expect([r.head.title, r.field().value, document.activeElement]).toEqual(["Share this card", "", r.field()]);
    await r.create("Ben");
    expect(f.calls.at(-1)).toEqual({ op: "create", arg: { person: "Ben", level: "data", expires_in: 7 * 86400 } });
  });

  it("errors: the name refused, offline, the cap, unavailable, the session ended (Sign in again, locked)", async () => {
    const answers: LinksResult<{ link: LinkWire & { url: string } }>[] = [
      { ok: false, error: "invalid", field: "person", reason: "x" },
      { ok: false, error: "offline" },
      { ok: false, error: "cap" },
      { ok: false, error: "unavailable", status: 502 },
      { ok: false, error: "session" },
    ];
    const r = rig(fakeLinks({ create: async () => answers.shift()! }).api);
    await settle();
    const kind = (): string | undefined => r.q(".sp-notes .sp-note")?.dataset["kind"];
    await r.create("Ann");
    expect([r.q(".sp-err")!.textContent, kind()]).toEqual(["This name can’t be used. Try another.", undefined]);
    for (const want of ["offline", "cap", "unavailable"]) {
      r.submit();
      await settle();
      expect(kind()).toBe(want);
    }
    r.submit();
    await settle();
    expect([kind(), r.q(".sp-go")!.getAttribute("aria-disabled")]).toEqual(["session", "true"]);
    r.q<HTMLButtonElement>(".sp-note__btn")!.click();
    expect(r.log).toContain("sign in");
  });

  it("item B13: the cap notice names the list's own working_max, not the constant", async () => {
    const three = [mk("Lk1Mom00", "Mom"), mk("Lk2Dasha", "Dasha"), mk("Lk4Dad00", "Dad")];
    const full = rig(fakeLinks({}, three, 3).api);
    await settle();
    const note = (r: ReturnType<typeof rig>): (string | undefined)[] => [
      r.q(".sp-note")?.dataset["kind"],
      r.q(".sp-note b")?.textContent,
    ];
    expect(note(full)).toEqual(["cap", "Link limit reached: 3."]);
    // Under it, no notice; a refusal of Create as "cap" names the same limit.
    const room = rig(fakeLinks({ create: async () => ({ ok: false, error: "cap" }) }, three.slice(0, 2), 3).api);
    await settle();
    expect(note(room)).toEqual([undefined, undefined]);
    await room.create("Ann");
    expect(note(room)).toEqual(["cap", "Link limit reached: 3."]);
  });

  it("too many actions: the notice and the countdown on Create, then Create again", async () => {
    const r = rig(fakeLinks({ create: async () => ({ ok: false, error: "rate", retry_after: 46 }) }).api);
    await settle();
    await r.create("Ann");
    const go = r.q(".sp-go")!;
    expect([r.q(".sp-note")!.dataset["kind"], r.q(".sp-go__l")!.textContent, go.getAttribute("aria-disabled")]).toEqual(
      ["rate", "Try again in 0:46", "true"],
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.q(".sp-go__l")!.textContent).toBe("Try again in 0:36");
    await vi.advanceTimersByTimeAsync(37_000);
    expect([r.q(".sp-go__l")!.textContent, go.hasAttribute("aria-disabled"), r.q(".sp-note")]).toEqual([
      "Create",
      false,
      null,
    ]);
  });

  it("the first list fails: its notice on the form, and on Active links", async () => {
    const r = rig(fakeLinks({ list: async () => ({ ok: false, error: "unavailable", status: 502 }) }).api);
    await settle();
    expect(r.q(".sp-notes .sp-note")?.dataset["kind"]).toBe("unavailable");
    r.k("nav").click();
    expect([r.q(".su-rows > .sp-note")?.getAttribute("data-kind"), r.q(".su-empty") !== null]).toEqual([
      "unavailable",
      true,
    ]);
  });
});

describe("Active links", () => {
  async function inList(o: Parameters<typeof rig>[1] = {}, f = fakeLinks()) {
    const r = rig(f.api, o);
    await settle();
    r.k("nav").click();
    return { ...r, f };
  }

  it("pushed with Back: the working links (newest end last as the route sends them), the ended group, the first row focused", async () => {
    const r = await inList();
    expect([r.head.title, r.head.back !== null]).toEqual(["Active links", true]);
    expect(r.qq("button.su-row").map((b) => b.dataset["k"])).toEqual(["row:Lk1Mom00", "row:Lk2Dasha", "row:Lk4Dad00"]);
    expect(document.activeElement).toBe(r.k("row:Lk1Mom00"));
    expect(r.q(".su-ended summary")?.textContent).toBe("Ended (1)");
    expect(r.q(".su-ended .su-row__sub")?.textContent).toBe("View · Revoked");
    r.head.back!();
    expect([r.head.title, document.activeElement]).toEqual(["Share this card", r.k("nav")]);
  });

  it("while it loads: the grey rows", async () => {
    const r = rig(fakeLinks({ list: () => new Promise(() => {}) }).api);
    r.k("nav").click();
    expect(r.q(".su-rows")?.getAttribute("aria-busy")).toBe("true");
  });

  it("the ended group keeps its state across renders", async () => {
    const r = await inList();
    const box = r.q<HTMLDetailsElement>(".su-ended")!;
    box.open = true;
    box.dispatchEvent(new Event("toggle"));
    r.k("row:Lk1Mom00").click();
    r.head.back!();
    expect(r.q<HTMLDetailsElement>(".su-ended")!.open).toBe(true);
  });

  it("a row: its link screen, titled Link, Back to the list on that row; the focus on Copy (phone) or the link (PC)", async () => {
    const r = await inList();
    r.k("row:Lk4Dad00").click();
    expect([
      r.head.title,
      r.q(".su-ls")?.classList.contains("is-fresh"),
      r.q(".su-ready"),
      document.activeElement,
    ]).toEqual(["Link", false, null, r.k("copy")]);
    expect(r.q(".su-term__big")?.textContent).toBe("29 days left");
    expect(r.q(".su-term__sub")?.textContent).toBe(`until ${dt(NOW + 29 * DAY_MS)}`);
    expect(r.q(".su-created")?.textContent).toBe(`Created ${dt(NOW - DAY_MS)} · Opened 3 times`);
    r.head.back!();
    expect([r.head.title, document.activeElement]).toEqual(["Active links", r.k("row:Lk4Dad00")]);
    const pc = await inList({ pc: true });
    pc.k("row:Lk1Mom00").click();
    expect(document.activeElement).toBe(pc.k("url"));
    expect(pc.q(".su-created")?.textContent).toBe(`Created ${dt(NOW - DAY_MS)} · Not opened yet`);
  });

  it("back(): a screen back from the link screen and the list, false on the form", async () => {
    const r = await inList();
    r.k("row:Lk1Mom00").click();
    expect([r.view.back(), r.head.title]).toEqual([true, "Active links"]);
    expect([r.view.back(), r.head.title]).toEqual([true, "Share this card"]);
    expect(r.view.back()).toBe(false);
  });
});

describe("the link screen", () => {
  async function onLink(id = "Lk1Mom00", o: Parameters<typeof rig>[1] = {}, f = fakeLinks()) {
    const r = rig(f.api, o);
    await settle();
    r.k("nav").click();
    r.k(`row:${id}`).click();
    return { ...r, f };
  }

  it("Copy copies in the tap itself; Copied on the button and said, for COPIED_MS", async () => {
    const r = await onLink();
    r.k("copy").click();
    expect(r.log).toEqual([`copy ${url("Lk1Mom00")}`]);
    await settle();
    expect([r.k("copy").classList.contains("is-done"), r.log.at(-1), document.activeElement]).toEqual([
      true,
      "say Copied",
      r.k("copy"),
    ]);
    await vi.advanceTimersByTimeAsync(COPIED_MS);
    expect(r.k("copy").classList.contains("is-done")).toBe(false);
  });

  it("kartka.share at a place (decision 130): the link field, Copy and Send carry the place after the token", async () => {
    const r = await onLink("Lk1Mom00", { at: "answers/week-2" });
    // The route's link URLs end with "/" (`/<id>/<token>/`); the fake's do not, so the place follows the token here.
    expect(r.k<HTMLInputElement>("url").value).toBe(`${url("Lk1Mom00").slice("https://".length)}answers/week-2`);
    r.k("copy").click();
    r.k("send").click();
    await settle();
    expect(r.log.filter((l) => !l.startsWith("say"))).toEqual([
      `copy ${url("Lk1Mom00")}answers/week-2`,
      `send ${url("Lk1Mom00")}answers/week-2`,
    ]);
  });

  it("the copy shown in a field (the clipboard refused) does not say Copied; the system's copy of the link field does", async () => {
    const r = await onLink("Lk1Mom00", { copy: async () => "shown" });
    r.k("copy").click();
    await settle();
    expect(r.k("copy").classList.contains("is-done")).toBe(false);
    const e = Object.assign(new Event("copy", { bubbles: true, cancelable: true }), {
      clipboardData: { setData: () => {} },
    });
    r.k("url").dispatchEvent(e);
    expect([r.k("copy").classList.contains("is-done"), r.log.at(-1)]).toEqual([true, "say Copied"]);
  });

  it("item B14: the clipboard refused, Copy and Send select the screen's own link field; one Copied for one copy", async () => {
    // The browser's copy command copies the selection and fires `copy` on the field (which gives the whole link).
    const exec = (): boolean => {
      const e = Object.assign(new Event("copy", { bubbles: true, cancelable: true }), {
        clipboardData: { setData: (_t: string, v: string) => void got.push(v) },
      });
      document.activeElement?.dispatchEvent(e);
      return true;
    };
    Object.defineProperty(document, "execCommand", { configurable: true, value: exec });
    const got: string[] = [];
    const denied = { clipboard: { writeText: () => Promise.reject(new Error("denied")) } };
    const page = "https://krt.example/open/list00000001";
    const r = await onLink("Lk1Mom00", {
      copy: (u, field) => copyLink(u, { doc: document, nav: denied, page, field }),
      send: (u, field) => sendLink(u, { doc: document, nav: denied, page, field }),
    });
    const fields = (): number => r.root.querySelectorAll("input").length;
    const before = fields();
    r.k("copy").click();
    await settle();
    expect([
      got,
      r.log.filter((l) => l === "say Copied").length,
      r.k("copy").classList.contains("is-done"),
      fields(),
    ]).toEqual([[url("Lk1Mom00")], 1, true, before]);
    await vi.advanceTimersByTimeAsync(COPIED_MS);
    r.k("send").click();
    await settle();
    expect([got.length, r.log.filter((l) => l === "say Copied").length, fields()]).toEqual([2, 2, before]);
    Reflect.deleteProperty(document, "execCommand");
  });

  it("Send… only with a share sheet, in the tap itself", async () => {
    const r = await onLink();
    r.k("send").click();
    expect(r.log).toEqual([`send ${url("Lk1Mom00")}`]);
    expect((await onLink("Lk1Mom00", { send: false })).q('[data-k="send"]')).toBeNull();
  });

  it("the QR code opens in place and closes", async () => {
    const r = await onLink();
    r.k("qr").focus();
    r.k("qr").click();
    expect([r.q(".su-qr") !== null, r.k("qr").getAttribute("aria-expanded"), document.activeElement]).toEqual([
      true,
      "true",
      r.k("qr"),
    ]);
    r.k("qr").click();
    expect(r.q(".su-qr")).toBeNull();
  });

  it("Extend: the steps; +7 days asks the server with its seconds; ✓ Extended by 7 days, said, gone after OK_MS", async () => {
    const r = await onLink();
    r.k("ext").click();
    expect(r.qq(".su-chips > button").map((b) => b.textContent)).toEqual(["+1 day", "+7 days", "+30 days", "No end"]);
    r.k("step:7").click();
    expect(r.k("step:7").getAttribute("aria-busy")).toBe("true");
    await settle();
    expect(r.f.calls.at(-1)).toEqual({ op: "extend", arg: { link_id: "Lk1Mom00", expires_in: 7 * 86400 } });
    expect([
      r.q(".su-chips"),
      r.q(".su-ok")?.textContent,
      r.q(".su-term__big")?.textContent,
      document.activeElement,
    ]).toEqual([null, "Extended by 7 days", "13 days left", r.k("ext")]);
    expect(r.log.at(-1)).toBe(`say Now until ${dt(NOW + 13 * DAY_MS)}`);
    await vi.advanceTimersByTimeAsync(OK_MS);
    expect(r.q(".su-ok")).toBeNull();
  });

  it("No end sends null; a link with none gets its end from now", async () => {
    const r = await onLink();
    r.k("ext").click();
    r.k("step:0").click();
    await settle();
    expect(r.f.calls.at(-1)).toEqual({ op: "extend", arg: { link_id: "Lk1Mom00", expires_in: null } });
    expect([r.q(".su-ok")?.textContent, r.log.at(-1)]).toEqual(["End removed", "say End removed"]);
    // The route's row has no expires_at at all (JSON drops it): the end is gone from the screen too.
    expect([r.q(".su-term__big")?.textContent, r.k("ext").textContent, r.q(".su-line")?.textContent]).toEqual([
      "No end",
      "Add an end",
      "View · No end",
    ]);
    const d = await onLink("Lk2Dasha");
    d.k("ext").click();
    expect(d.qq(".su-chips > button").map((b) => b.textContent)).toEqual(["1 day", "7 days", "30 days"]);
    d.k("step:30").click();
    await settle();
    expect(d.f.calls.at(-1)).toEqual({
      op: "extend",
      arg: { link_id: "Lk2Dasha", expires_in: 30 * 86400, from: "now" },
    });
    expect([d.q(".su-ok")?.textContent, d.q(".su-term__big")?.textContent]).toEqual(["End added", "30 days left"]);
  });

  it("an end past now + 366 days is refused here, calmly, before any request", async () => {
    const f = fakeLinks({}, [mk("LkFar000", "Far", { life: 350 * DAY_MS, age: 0 })]);
    const r = rig(f.api);
    await settle();
    r.k("nav").click();
    r.k("row:LkFar000").click();
    r.k("ext").click();
    r.k("step:30").click();
    expect([r.q(".su-note")?.textContent, f.calls.filter((c) => c.op === "extend")]).toEqual([
      "A link can last at most a year from today.",
      [],
    ]);
  });

  it("the route's refusals: its 366 days is the calm note; offline is a notice; an ended link (404) goes back to the list", async () => {
    const answers: LinksResult<{ link: LinkWire }>[] = [
      { ok: false, error: "invalid", field: "expires_in", reason: "x" },
      { ok: false, error: "offline" },
      { ok: false, error: "unavailable", status: 404 },
    ];
    const gone = [SEED[1]!, SEED[2]!];
    let lists = 0;
    const f = fakeLinks({
      extend: async () => answers.shift()!,
      list: async () => ({ ok: true, links: lists++ === 0 ? SEED : gone, ended_more: false, working_max: 100 }),
    });
    const r = await onLink("Lk1Mom00", {}, f);
    r.k("ext").click();
    r.k("step:1").click();
    await settle();
    expect(r.q(".su-note")?.textContent).toBe("A link can last at most a year from today.");
    r.k("step:1").click();
    await settle();
    expect(r.q(".su-ls > .sp-note")?.getAttribute("data-kind")).toBe("offline");
    r.k("step:1").click();
    await settle();
    expect([r.head.title, r.qq("button.su-row").map((b) => b.dataset["k"])]).toEqual([
      "Active links",
      ["row:Lk2Dasha", "row:Lk4Dad00"],
    ]);
  });

  it("Revoke asks in place (the focus on Keep), arms after REVOKE_ARM_MS, then the list with the link ended, said", async () => {
    const r = await onLink();
    r.k("revoke").click();
    expect([document.activeElement, r.k<HTMLButtonElement>("yes").disabled]).toEqual([r.k("keep"), true]);
    await vi.advanceTimersByTimeAsync(REVOKE_ARM_MS);
    expect(r.k<HTMLButtonElement>("yes").disabled).toBe(false);
    r.k("yes").click();
    await settle();
    expect(r.f.calls.at(-1)).toEqual({ op: "revoke", arg: "Lk1Mom00" });
    expect([r.head.title, r.log.at(-1), r.q(".su-ended summary")?.textContent]).toEqual([
      "Active links",
      "say Link for Mom revoked",
      "Ended (2)",
    ]);
    expect(r.qq("button.su-row").map((b) => b.dataset["k"])).toEqual(["row:Lk2Dasha", "row:Lk4Dad00"]);
  });

  it("Keep gives Revoke back; a refused revoke says why and keeps the screen", async () => {
    const r = await onLink("Lk1Mom00", {}, fakeLinks({ revoke: async () => ({ ok: false, error: "offline" }) }));
    r.k("revoke").click();
    r.k("keep").click();
    expect([r.q(".su-ask"), document.activeElement]).toEqual([null, r.k("revoke")]);
    r.k("revoke").click();
    await vi.advanceTimersByTimeAsync(REVOKE_ARM_MS);
    r.k("yes").click();
    await settle();
    expect([r.head.title, r.q(".su-ls > .sp-note")?.getAttribute("data-kind"), document.activeElement]).toEqual([
      "Link",
      "offline",
      r.k("revoke"),
    ]);
  });

  it("unmount stops every timer and every late answer", async () => {
    let answer!: (r: LinksResult<{ link: LinkWire }>) => void;
    const r = await onLink("Lk1Mom00", {}, fakeLinks({ extend: () => new Promise((res) => (answer = res)) }));
    r.k("copy").click();
    r.k("ext").click();
    r.k("step:7").click();
    r.view.unmount();
    answer({ ok: true, link: SEED[0]! });
    await vi.advanceTimersByTimeAsync(COPIED_MS + OK_MS);
    expect(r.log).toEqual([`copy ${url("Lk1Mom00")}`]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the open count (item B26)", () => {
  const created = `Created ${dt(NOW - DAY_MS)}`;
  const toDad = (r: ReturnType<typeof rig>): void => {
    r.k("nav").click();
    r.k("row:Lk4Dad00").click();
  };

  it("one request, after the list is in; the panel draws the list without it, then the count where a link screen is", async () => {
    let answer!: (r: LinksResult<OpensWire>) => void;
    const f = fakeLinks({
      opens: () => (f.calls.push({ op: "opens", arg: null }), new Promise((res) => (answer = res))),
    });
    const r = rig(f.api);
    expect(f.calls.map((c) => c.op)).toEqual(["list"]);
    await settle();
    expect(f.calls.map((c) => c.op)).toEqual(["list", "opens"]);
    toDad(r);
    expect(r.q(".su-created")?.textContent).toBe(created);
    answer({ ok: true, opens: { Lk4Dad00: 1234 } });
    await settle();
    expect(r.q(".su-created")?.textContent).toBe(`${created} · Opened 1,234 times`);
    // Back, the list, another row: no second request.
    r.head.back!();
    r.k("row:Lk1Mom00").click();
    expect([r.q(".su-created")?.textContent, f.calls.filter((c) => c.op === "opens").length]).toEqual([
      `${created} · Not opened yet`,
      1,
    ]);
  });

  it("no count when the log cannot say (null), the request fails, or the list failed (then no request)", async () => {
    for (const answer of [
      { ok: true, opens: null },
      { ok: false, error: "rate", retry_after: 60 },
      { ok: false, error: "offline" },
    ] as const) {
      const r = rig(fakeLinks({ opens: async () => answer }).api);
      await settle();
      toDad(r);
      expect(r.q(".su-created")?.textContent, JSON.stringify(answer)).toBe(created);
      expect(r.q(".sp-note"), JSON.stringify(answer)).toBe(null);
    }
    const f = fakeLinks({ list: async () => ({ ok: false, error: "offline" }) });
    rig(f.api);
    await settle();
    expect(f.calls.map((c) => c.op)).toEqual([]);
  });

  it("a late count after unmount draws nothing", async () => {
    let answer!: (r: LinksResult<OpensWire>) => void;
    const r = rig(fakeLinks({ opens: () => new Promise((res) => (answer = res)) }).api);
    await settle();
    toDad(r);
    r.view.unmount();
    answer({ ok: true, opens: { Lk4Dad00: 3 } });
    await settle();
    expect(r.q(".su-created")?.textContent).toBe(created);
  });
});

describe("the links client: extend and the list's counts", () => {
  const calls: { path: string; init: RequestInit }[] = [];
  const api = (status: number, body: unknown) =>
    linksApi(async (path, init) => {
      calls.push({ path, init });
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }, "/open/list00000001");

  it("POSTs {op: extend, link_id, expires_in} (null kept), `from: now` only when asked; the server's row comes back", async () => {
    const row = { link_id: "Lk1", person: "Ann", level: "view", created_at: iso(NOW) };
    expect(await api(200, { link: row }).extend({ link_id: "Lk1", expires_in: null })).toEqual({ ok: true, link: row });
    expect(JSON.parse(String(calls.at(-1)!.init.body))).toEqual({ op: "extend", link_id: "Lk1", expires_in: null });
    await api(200, { link: row }).extend({ link_id: "Lk1", expires_in: 86400, from: "now" });
    expect(JSON.parse(String(calls.at(-1)!.init.body))).toEqual({
      op: "extend",
      link_id: "Lk1",
      expires_in: 86400,
      from: "now",
    });
    expect([
      calls.at(-1)!.init.method,
      (calls.at(-1)!.init.headers as Record<string, string>)["Kartka-Request"],
    ]).toEqual(["POST", "links"]);
  });

  it("the route's refusals as they are: a 400 with its field and reason, a 404 JSON, the plain 404 of the session", async () => {
    expect(
      await api(400, { error: "invalid", field: "op", reason: '"create", "revoke" or "extend"' }).extend({
        link_id: "Lk1",
        expires_in: 86400,
      }),
    ).toEqual({ ok: false, error: "invalid", field: "op", reason: '"create", "revoke" or "extend"' });
    expect(await api(404, { error: "not_found" }).extend({ link_id: "Lk1", expires_in: 86400 })).toEqual({
      ok: false,
      error: "unavailable",
      status: 404,
    });
    expect(
      await api(400, { error: "invalid", field: "expires_in", reason: "x" }).extend({
        link_id: "Lk1",
        expires_in: 86400,
      }),
    ).toEqual({ ok: false, error: "invalid", field: "expires_in", reason: "x" });
    const plain = linksApi(async () => new Response("Not found", { status: 404 }), "/open/list00000001");
    expect(await plain.extend({ link_id: "Lk1", expires_in: 86400 })).toEqual({ ok: false, error: "session" });
  });

  it("the list's `ended` count beyond the rows shown is ended_more; working_max is the cap", async () => {
    const links = [mk("a", "Ann"), mk("b", "Bo", { revoked_at: iso(NOW - DAY_MS) })];
    expect(await api(200, { links, working: 1, working_max: 100, ended: 21 }).list()).toEqual({
      ok: true,
      links,
      ended_more: true,
      working_max: 100,
    });
    expect(await api(200, { links, working: 1, working_max: 100, ended: 1 }).list()).toEqual({
      ok: true,
      links,
      ended_more: false,
      working_max: 100,
    });
    // Not the route's shape: no counts.
    expect(await api(200, { links, ended: 1 }).list()).toEqual({ ok: false, error: "unavailable", status: 200 });
  });
});
