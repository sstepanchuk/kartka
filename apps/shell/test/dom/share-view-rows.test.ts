// Active links (src/share/view/rows.ts; mockup «Рядки» А «Шеврон ›»): each working link is ONE button to its link
// screen, with the avatar, the name, "level · term", the ring as a status only and a quiet ›. No Copy in the row.
// Then the links that ended last, in a group that opens; grey rows while the list loads; one calm block when there is
// none; a notice when the list was refused.
import { afterEach, describe, expect, it, vi } from "vitest";
import { linkRows, type EndedRow, type RowData, type RowsData } from "../../src/share/view/rows.ts";
import { NO_END, SOON, term, ui } from "./share-view-support.ts";

const ROWS: readonly RowData[] = [
  { id: "maria", name: "Maria", level: "view", term: term({ left: "7 days" }) },
  { id: "ben", name: "Ben", level: "view", term: SOON },
  { id: "team", name: "Team", level: "data", term: term({ left: "3 days", frac: 3 / 7 }) },
  { id: "alex", name: "Alex", level: "view", term: NO_END },
];
const ENDED: readonly EndedRow[] = [
  { id: "olga", name: "Olga", level: "data", state: "revoked" },
  { id: "ivan", name: "Ivan", level: "view", state: "expired" },
];

function draw(data: Partial<RowsData> = {}) {
  const on = {
    open: vi.fn<(id: string) => void>(),
    ended: vi.fn<(open: boolean) => void>(),
    signIn: vi.fn<() => void>(),
  };
  const el = linkRows(
    ui(),
    { pc: false, rows: ROWS, ended: [], endedMore: false, endedOpen: false, notice: null, ...data },
    on,
  );
  document.body.replaceChildren(el);
  const row = (id: string) => el.querySelector<HTMLButtonElement>(`[data-k="row:${id}"]`)!;
  return { el, on, row };
}

afterEach(() => void document.body.replaceChildren());

describe("the Active links rows", () => {
  it("a list named Active links, one item a link, each item one button and nothing else", () => {
    const { el } = draw();
    const list = el.querySelector("ul")!;
    expect(list.getAttribute("aria-label")).toBe("Active links");
    expect([...list.children].map((li) => [li.tagName, li.children.length, li.firstElementChild?.tagName])).toEqual(
      Array(4).fill(["LI", 1, "BUTTON"]),
    );
    expect(el.querySelectorAll("button")).toHaveLength(4);
    expect(el.querySelector(".su-copy, [data-k=copy]")).toBeNull();
    expect(el.hasAttribute("aria-busy")).toBe(false);
  });

  it("the avatar, the name, level · term, the ring, then ›; the button says what it does, its line describes it", () => {
    const { row } = draw();
    const b = row("maria");
    expect([...b.children].map((c) => c.getAttribute("class"))).toEqual([
      "su-av",
      "su-row__main",
      "su-row__ring",
      "su-row__tail",
    ]);
    expect(b.querySelector(".su-av")?.textContent).toBe("M");
    expect(b.querySelector(".su-row__name")?.textContent).toBe("Maria");
    const sub = b.querySelector(".su-row__sub")!;
    expect(sub.textContent).toBe("View · 7 days left");
    expect(b.getAttribute("aria-label")).toBe("Open link for Maria");
    expect(b.getAttribute("aria-describedby")).toBe(sub.id);
    expect(document.getElementById(sub.id)).toBe(sub);
    expect(row("team").querySelector(".su-row__sub")?.textContent).toBe("Edit data · 3 days left");
    for (const sel of [".su-av", ".su-row__ring", ".su-row__tail"])
      expect(b.querySelector(sel)?.getAttribute("aria-hidden"), sel).toBe("true");
    expect(b.querySelector(".su-row__ring .su-g circle[stroke-dasharray]")?.getAttribute("stroke-dasharray")).toBe(
      "85.7 100",
    );
  });

  it("under a day the ring and the time left turn warm; with no end, ∞ and No end", () => {
    const { row } = draw();
    expect(row("ben").querySelector(".su-row__ring")?.classList.contains("is-soon")).toBe(true);
    expect(row("ben").querySelector(".su-row__sub .su-warm")?.textContent).toBe("18 hours left");
    expect(row("maria").querySelector(".su-row__ring")?.classList.contains("is-soon")).toBe(false);
    expect(row("maria").querySelector(".su-warm")).toBeNull();
    expect(row("alex").querySelector(".su-row__ring .su-g--inf")).not.toBeNull();
    expect(row("alex").querySelector(".su-row__sub")?.textContent).toBe("View · No end");
  });

  it("a tap anywhere on a row opens its link", () => {
    const { row, on } = draw();
    row("ben").click();
    row("alex").querySelector<HTMLElement>(".su-row__ring")!.click();
    expect(on.open.mock.calls).toEqual([["ben"], ["alex"]]);
  });

  it("the same person keeps the same hue; the rows keep the given order", () => {
    const { el } = draw({ rows: [...ROWS, { id: "m2", name: "Maria", level: "data", term: NO_END }] });
    const hues = [...el.querySelectorAll<HTMLElement>(".su-av")].map((a) => a.dataset["hue"]);
    expect(hues[0]).toBe(hues[4]);
    expect([...el.querySelectorAll<HTMLElement>("button.su-row")].map((b) => b.dataset["k"])).toEqual([
      "row:maria",
      "row:ben",
      "row:team",
      "row:alex",
      "row:m2",
    ]);
  });

  it("PC: the root carries data-pc (mouse sizes, hover)", () => {
    expect(draw({ pc: true }).el.hasAttribute("data-pc")).toBe(true);
    expect(draw().el.hasAttribute("data-pc")).toBe(false);
  });
});

describe("loading, none, ended, refused", () => {
  it("while the list loads: three grey rows hidden from screen readers, which hear Loading links…", () => {
    const { el } = draw({ rows: null });
    expect(el.getAttribute("aria-busy")).toBe("true");
    const sk = el.querySelector(".su-sk")!;
    expect([sk.children.length, sk.getAttribute("aria-hidden"), el.querySelectorAll("button").length]).toEqual([
      3,
      "true",
      0,
    ]);
    expect(el.querySelector(".sp-sr")?.textContent).toBe("Loading links…");
  });

  it("no working link: one calm block with a line on what a link does", () => {
    const { el } = draw({ rows: [] });
    expect(el.querySelector("ul")).toBeNull();
    const empty = el.querySelector(".su-empty")!;
    expect([empty.querySelector("b")?.textContent, empty.querySelector("p")?.textContent]).toEqual([
      "No active links.",
      "A link opens this card for one person, no account needed.",
    ]);
  });

  it("the ended links: a closed group with their count, each row dimmed, with no action", () => {
    const { el, on } = draw({ ended: ENDED });
    const box = el.querySelector<HTMLDetailsElement>("details.su-ended")!;
    expect(box.open).toBe(false);
    expect(box.querySelector("summary")?.textContent).toBe("Ended (2)");
    expect(box.querySelector<HTMLElement>("summary")?.dataset["k"]).toBe("ended");
    const rows = [...box.querySelectorAll(".su-row.is-ended")];
    expect(rows.map((r) => r.querySelector(".su-row__sub")?.textContent)).toEqual([
      "Edit data · Revoked",
      "View · Expired",
    ]);
    expect(box.querySelectorAll("button")).toHaveLength(0);
    expect(box.querySelector(".su-fine")).toBeNull();
    box.open = true;
    box.dispatchEvent(new Event("toggle"));
    expect(on.ended).toHaveBeenCalledWith(true);
  });

  it("drawn open stays open without a call; more ended than shown says so", () => {
    const { el, on } = draw({ ended: ENDED, endedOpen: true, endedMore: true });
    const box = el.querySelector<HTMLDetailsElement>("details.su-ended")!;
    expect(box.open).toBe(true);
    box.dispatchEvent(new Event("toggle"));
    expect(on.ended).not.toHaveBeenCalled();
    expect(box.querySelector(".su-fine")?.textContent).toBe("Older ended links are not shown.");
    expect(draw().el.querySelector(".su-ended")).toBeNull();
  });

  it("a refused list shows its notice first; the session one signs in again", () => {
    const { el, on } = draw({ rows: [], notice: "session" });
    expect(el.firstElementChild?.className).toBe("sp-note");
    el.querySelector<HTMLButtonElement>(".sp-note__btn")!.click();
    expect(on.signIn).toHaveBeenCalledOnce();
  });
});
