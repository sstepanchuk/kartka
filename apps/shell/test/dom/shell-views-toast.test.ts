// The toast and the line of the link shell (ARCHITECTURE 9.13 item 7, decision 121): one message at a time, in the
// order note, "Back online", "Offline"; the close; the line's least time. The deck's side of it is in
// shell-deck.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LINE_MIN_MS, NOTE_ARM_MS, OFFLINE_MS, ONLINE_MS } from "../../src/shell/timing.ts";
import { NOTE_TEXT, STATUS_TEXT } from "../../src/shell/strings.ts";
import { toastView } from "../../src/shell/views/toast.ts";

function rig() {
  document.body.innerHTML = '<main id="stage" class="stage"><div class="card"></div></main>';
  const stage = document.getElementById("stage")!;
  const assigned: string[] = [];
  const view = toastView(document, stage, (p) => void assigned.push(p));
  const el = document.getElementById("note")!;
  const line = document.getElementById("line")!;
  const text = (): string | null => (el.hidden ? null : el.querySelector("p")!.textContent);
  return { ...view, el, line, text, assigned, stage };
}

describe("toastView", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("lies first in the stage, before the card, as one polite status that the browser never translates", () => {
    const r = rig();
    expect([...r.stage.children].map((e) => e.id || e.className)).toEqual(["line", "note", "card"]);
    expect(["role", "aria-live", "aria-atomic", "translate"].map((a) => r.el.getAttribute(a))).toEqual([
      "status",
      "polite",
      "true",
      "no",
    ]);
    expect([r.line.getAttribute("role"), r.line.getAttribute("translate")]).toEqual(["status", "no"]);
    expect(r.el.hidden).toBe(true);
  });

  it("one at a time: a note, else Back online, else Offline; one under a note shows when the note goes", () => {
    const r = rig();
    r.net("offline");
    vi.advanceTimersByTime(OFFLINE_MS);
    expect(r.text()).toBe(STATUS_TEXT.offline);
    r.note({ key: "notOpen" });
    expect(r.text()).toBe(NOTE_TEXT.notOpen);
    r.net("online");
    expect(r.text()).toBe(NOTE_TEXT.notOpen);
    r.note(null);
    expect(r.text()).toBe("Back online");
    vi.advanceTimersByTime(ONLINE_MS);
    expect(r.text()).toBeNull();
  });

  it("Offline waits OFFLINE_MS, and Back online comes only after it: a socket that comes back at once says nothing", () => {
    const r = rig();
    r.net("offline");
    vi.advanceTimersByTime(OFFLINE_MS - 1);
    expect(r.text()).toBeNull();
    r.net("online");
    vi.advanceTimersByTime(OFFLINE_MS);
    expect(r.text()).toBeNull();
    // A failed reconnect says offline again: the wait does not start again.
    r.net("offline");
    vi.advanceTimersByTime(OFFLINE_MS - 100);
    r.net("offline");
    vi.advanceTimersByTime(100);
    expect(r.text()).toBe(STATUS_TEXT.offline);
    r.net("online");
    expect(r.text()).toBe("Back online");
    // Offline again ends Back online at once, and shows after its own wait.
    r.net("offline");
    expect(r.text()).toBeNull();
    vi.advanceTimersByTime(OFFLINE_MS);
    expect(r.text()).toBe(STATUS_TEXT.offline);
    vi.advanceTimersByTime(ONLINE_MS);
    expect(r.text()).toBe(STATUS_TEXT.offline);
    // null (a switch to a card that is online) ends Offline, and says nothing.
    r.net(null);
    expect(r.text()).toBeNull();
  });

  it("the same message again keeps the toast as it is; hidden, it keeps its words while it fades out", () => {
    const r = rig();
    r.net("offline");
    vi.advanceTimersByTime(OFFLINE_MS);
    const p = r.el.firstChild;
    r.net("offline");
    expect(r.el.firstChild).toBe(p);
    r.net(null);
    expect([r.el.hidden, r.el.textContent]).toEqual([true, STATUS_TEXT.offline]);
  });

  it("the close hides Offline until the state changes, and a note still shows", () => {
    const r = rig();
    r.net("offline");
    vi.advanceTimersByTime(OFFLINE_MS);
    r.el.querySelector<HTMLButtonElement>("button.x")!.click();
    expect(r.text()).toBeNull();
    r.net("offline");
    expect(r.text()).toBeNull();
    r.note({ key: "cannotOpen" });
    expect([r.text(), r.el.getAttribute("data-icon"), r.el.querySelector(".x")]).toEqual([
      NOTE_TEXT.cannotOpen,
      "again",
      null,
    ]);
    r.note(null);
    expect(r.text()).toBeNull();
    r.net("online");
    vi.advanceTimersByTime(ONLINE_MS);
    r.net("offline");
    vi.advanceTimersByTime(OFFLINE_MS);
    expect(r.text()).toBe(STATUS_TEXT.offline);
  });

  it("the action is armed NOTE_ARM_MS after it shows, and goes to its path", () => {
    const r = rig();
    r.note({ key: "notShared", action: { key: "openAsMember", path: "/open/x" } });
    const b = r.el.querySelector<HTMLButtonElement>("button.act")!;
    expect([b.textContent, b.disabled]).toEqual([NOTE_TEXT.openAsMember, true]);
    b.click();
    vi.advanceTimersByTime(NOTE_ARM_MS);
    b.click();
    expect(r.assigned).toEqual(["/open/x"]);
  });

  it("opening turns the line on, not the toast; it stays LINE_MIN_MS at least, and a new opening keeps it on", () => {
    const r = rig();
    r.net("offline");
    vi.advanceTimersByTime(OFFLINE_MS);
    r.note({ key: "opening" });
    expect([r.line.className, r.line.textContent, r.text()]).toEqual([
      "line on",
      NOTE_TEXT.opening,
      STATUS_TEXT.offline,
    ]);
    vi.advanceTimersByTime(LINE_MIN_MS - 50);
    r.note(null);
    expect(r.line.className).toBe("line on");
    vi.advanceTimersByTime(40);
    r.note({ key: "opening" });
    vi.advanceTimersByTime(LINE_MIN_MS);
    expect(r.line.className).toBe("line on");
    r.note({ key: "notOpen" });
    expect([r.line.className, r.line.textContent, r.text()]).toEqual(["line", "", NOTE_TEXT.notOpen]);
  });
});
