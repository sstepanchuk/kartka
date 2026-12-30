import { Tab, sleep, until } from "../cdp.ts";
import { NAV_GAP_MS, NOTE_ARM_MS } from "../harness/imports.ts";
import { A, OWNER, REV1, ROOT } from "../harness/probe.ts";
import { check, noExceptions } from "../harness/run.ts";
import { A_HOME, addrOf, cardSrc, noteOf, openDeck, reloadTop, shown, topAddr, topHash } from "../harness/tab.ts";
import type { Pair } from "../servers/pair.ts";

// -------------------------------------------------------------------------------------------------------------
// Addresses and the place (decisions 128 to 130, ARCHITECTURE 9.17): a second link in the same tab, a reload at a
// place, Copy and its toast, and the page's kartka.share.

const frameHash = (tab: Tab): Promise<string> => tab.frame<string>("location.hash");
const fullAddr = (tab: Tab): Promise<string> => tab.eval<string>("location.pathname + location.search + location.hash");

/** The clipboard, read from the top document (the tab keeps the focus: Emulation.setFocusEmulationEnabled). */
async function clipboard(pair: Pair, tab: Tab): Promise<void> {
  await tab.browser.send("Browser.grantPermissions", {
    origin: pair.shell,
    browserContextId: pair.context,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });
  await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
}
const clip = (tab: Tab): Promise<string> => tab.eval<string>("navigator.clipboard.readText()");
const clear = (tab: Tab): Promise<unknown> => tab.eval(`navigator.clipboard.writeText("").then(() => 1)`);

/** The middle of a shell element in the top document, or null when it is hidden. */
const centre = (tab: Tab, selector: string): Promise<{ x: number; y: number } | null> =>
  tab.eval(
    `(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b || b.hidden || getComputedStyle(b).display === "none") return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );

/**
 * A Share button of the page's own, put into A's bar: a click calls `kartka.share()` (with `data-place`, its place)
 * and keeps the answer in `__shared`.
 */
const SHARE_BUTTON = `(() => { const b = document.createElement("button"); b.id = "share-me"; b.type = "button"; b.textContent = "Share"; b.onclick = () => { window.__shared = "waiting"; kartka.share(b.dataset.place ? { place: b.dataset.place } : undefined).then((r) => { window.__shared = r; }); }; document.getElementById("bar").append(b); window.__shared = null; return 1; })()`;
const shared = (tab: Tab): Promise<string | null> =>
  until(
    "the answer of kartka.share",
    async () => {
      const r = await tab.frame<string | null>("window.__shared");
      return r !== null && r !== "waiting" ? r : null;
    },
    3000,
  );

/**
 * A second address of the card in the same tab (decision 128): a fragment pasted after the address is the card's next
 * entry at that place, and Back comes back; a path at a place is a new document of the card at that place; a reload
 * keeps the place. The link's place stands after its token.
 */
export async function caseSecondLink(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  const markA = await tab.frame<string>("window.__frameId");
  const load0 = await tab.eval<string>("window.__probe.loadId");
  const h0 = await tab.history();

  // The fragment: the same document, so the shell's hashchange listener takes it.
  await tab.navigate(`${pair.shell}${addrOf(A, ROOT)}#a030`);
  await until("A at #a030 by a pasted fragment", async () => (await frameHash(tab)) === "#a030", 3000);
  await until("the place in the top path", async () => (await fullAddr(tab)) === addrOf(A, ROOT, "a030"), 3000);
  const h1 = await tab.history();
  check(
    h1.index === h0.index + 1 && h1.urls.length === h0.urls.length + 1,
    `the pasted fragment: history ${h0.index}/${h0.urls.length} -> ${h1.index}/${h1.urls.length}`,
  );
  check((await tab.eval<string>("window.__probe.loadId")) === load0, "the pasted fragment loaded the shell again");
  check((await tab.frame<string>("window.__frameId")) === markA, "the pasted fragment gave A a new frame");
  await tab.traverse(-1);
  await until("Back to A's start", async () => (await frameHash(tab)) === "", 3000);
  check((await fullAddr(tab)) === addrOf(A, ROOT), `the address after Back: ${await fullAddr(tab)}`);
  check((await tab.history()).index === h0.index, "Back did not return to A's first entry");

  // A path at a place after the link's token: a new document, A at that place.
  await tab.navigate(`${pair.shell}${addrOf(A, ROOT, "a040")}`);
  await until("the new document", async () => {
    const now = await tab.eval<string | undefined>("window.__probe?.loadId").catch(() => undefined);
    return typeof now === "string" && now !== load0;
  });
  await shown(tab, cardSrc(A));
  await until("A at #a040 from the path", async () => (await frameHash(tab)) === "#a040", 3000);
  check((await topHash(tab)) === "#a040", `the top place: ${await topHash(tab)}`);
  check((await tab.eval<string>("location.hash")) === "", "the top address has a fragment");

  // A reload at the place.
  await reloadTop(tab);
  await shown(tab, cardSrc(A));
  await until("A at #a040 after the reload", async () => (await frameHash(tab)) === "#a040", 3000);
  check((await fullAddr(tab)) === addrOf(A, ROOT, "a040"), `the address after the reload: ${await fullAddr(tab)}`);

  // Back to the document before: A at its start.
  await tab.traverse(-1);
  await shown(tab, cardSrc(A));
  await until("A's start after Back", async () => (await frameHash(tab)) === "", 5000);
  check((await fullAddr(tab)) === addrOf(A, ROOT), `the address after Back: ${await fullAddr(tab)}`);
  noExceptions(tab, notes);
  await tab.close();
  return "a fragment pasted after A's link is A's next entry at #a030 in the same frame, with the place in the top path; Back returns to A's start; a path at a place after the token opens A at #a040; a reload keeps it; Back returns";
}

/**
 * Copy and its toast (decision 129): at a place, Copy puts the signed-in address of the place on the clipboard and
 * names the place; "From the start" copies the address with no place; the copied address opens the card there.
 */
export async function caseCopy(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair, { root: OWNER });
  await clipboard(pair, tab);
  check((await topAddr(tab)) === A_HOME, `A's signed-in address: ${await topAddr(tab)}`);
  const at0 = await until("the Copy button", () => centre(tab, "#stage > button.copy"), 3000);
  const label = await tab.eval<string | null>(
    `document.querySelector("#stage > button.copy").getAttribute("aria-label")`,
  );
  check(label === "Copy link", `Copy's label: ${label}`);

  // At the start: the address with no place, and "Copied".
  await clear(tab);
  await tab.click(at0.x, at0.y);
  const n0 = await until("the toast at the start", () => noteOf(tab), 3000);
  const c0 = await clip(tab);
  check(c0 === `${pair.shell}${A_HOME}`, `the copy at the start: ${c0}`);
  check(n0.text === "Copied" && n0.button === null, `the toast at the start: ${JSON.stringify(n0)}`);

  // At a place: the address of the place, and its name (the page's title) in the toast.
  await tab.clickIn("#view", false, { still: true });
  await until("A's view", async () => (await topAddr(tab)) === `${A_HOME}/v1`, 3000);
  await clear(tab);
  const at1 = (await centre(tab, "#stage > button.copy"))!;
  await tab.click(at1.x, at1.y);
  const n1 = await until(
    "the toast at the place",
    async () => {
      const n = await noteOf(tab);
      return n !== null && n.button !== null ? n : null;
    },
    3000,
  );
  const c1 = await clip(tab);
  check(c1 === `${pair.shell}${A_HOME}/v1`, `the copy at the place: ${c1}`);
  check(
    n1.text === "Copied · opens at «Shopping list»" && n1.button === "From the start",
    `the toast at the place: ${JSON.stringify(n1)}`,
  );

  // "From the start": the address with no place.
  await sleep(NOTE_ARM_MS + 100);
  const act = (await centre(tab, "#note .act"))!;
  await clear(tab);
  await tab.click(act.x, act.y);
  await until("the copy from the start", async () => (await clip(tab)) === `${pair.shell}${A_HOME}`, 3000);
  const n2 = await until(
    "the toast of From the start",
    async () => {
      const n = await noteOf(tab);
      return n !== null && n.button === null ? n : null;
    },
    3000,
  );
  check(n2.text === "Copied · opens at the start of the card", `the toast of From the start: ${JSON.stringify(n2)}`);
  noExceptions(tab, notes);
  await tab.close();

  // The copied address in a new tab: A at its place, after one token request at the sign-in entry.
  const t2 = await openDeck(pair, { root: OWNER, at: c1.slice(pair.shell.length) });
  await until("A at #v1 in the new tab", async () => (await frameHash(t2)) === "#v1", 3000);
  check((await fullAddr(t2)) === `${A_HOME}/v1`, `the new tab's address: ${await fullAddr(t2)}`);
  const mints = pair.log.mints.splice(0);
  check(
    mints.length === 1 && mints[0]!.url === `/open/${A}` && mints[0]!.answered === 200,
    `the token requests of the new tab: ${JSON.stringify(mints)}`,
  );
  noExceptions(t2, notes);
  await t2.close();
  return `Copy at the start copies ${A_HOME} ("${n0.text}"); at #v1 it copies ${A_HOME}/v1 ("${n1.text}", "${n1.button}"); From the start copies ${A_HOME} ("${n2.text}"); the copied address opens A at #v1 in a new tab`;
}

/**
 * The page's kartka.share (decision 130): for the owner, a tap opens the share panel with the focus in it; with no tap
 * it is "unavailable". For a signed-in person who is not the owner, a tap copies with the toast. For a person who
 * opened a link, canShare() is false and share() is "unavailable".
 */
export async function caseShareCall(pair: Pair, notes: string[]): Promise<string> {
  // The owner.
  const tab = await openDeck(pair, { root: OWNER });
  await tab.frame(SHARE_BUTTON);
  check((await tab.frame<boolean>("kartka.canShare()")) === true, "canShare() for the owner");
  const bare = await tab.frame<string>("kartka.share()");
  check(bare === "unavailable", `share() with no tap: ${bare}`);
  check(
    (await tab.eval<boolean>(`document.querySelector("dialog.sheet")?.open === true`)) === false,
    "a panel with no tap",
  );
  await sleep(NAV_GAP_MS + 100);
  await tab.clickIn("#share-me", false, { still: true });
  const r1 = await shared(tab);
  check(r1 === "opened", `share() in a tap for the owner: ${r1}`);
  const panel = await until(
    "the panel with the focus in it",
    () =>
      tab.eval<{ focus: string; title: string } | null>(
        `(() => { const d = document.querySelector("dialog.sheet"); if (!d || !d.open || !d.contains(document.activeElement)) return null; const f = document.activeElement; return { focus: f.tagName.toLowerCase() + "." + f.className, title: d.querySelector("h2").textContent }; })()`,
      ),
    3000,
  );
  check(panel.title === "Share this card", `the panel: ${JSON.stringify(panel)}`);
  await tab.escape();
  await until(
    "the panel closed",
    () => tab.eval<boolean>(`document.querySelector("dialog.sheet")?.open !== true`),
    2000,
  );
  noExceptions(tab, notes);
  await tab.close();

  // A signed-in person who is not the owner: Copy with its toast, at the place the page names.
  const t2 = await openDeck(pair, {
    root: OWNER,
    cards: { [A]: { rev: REV1, level: "data", docs: [], token: OWNER } },
  });
  await clipboard(pair, t2);
  await t2.frame(SHARE_BUTTON);
  check((await t2.frame<boolean>("kartka.canShare()")) === true, "canShare() for a signed-in person");
  check((await centre(t2, "#stage > button.share")) === null, "the share button for a person who is not the owner");
  await t2.frame(`(document.getElementById("share-me").dataset.place = "a030", 1)`);
  await clear(t2);
  await t2.clickIn("#share-me", false, { still: true });
  const r2 = await shared(t2);
  check(r2 === "copied", `share() in a tap for a signed-in person: ${r2}`);
  const c2 = await clip(t2);
  check(c2 === `${pair.shell}${A_HOME}/a030`, `the copy of share({ place: "a030" }): ${c2}`);
  const n2 = await until("the toast", () => noteOf(t2), 3000);
  // The page's title names only the place on screen: the place it asked for is named by its own segment.
  check(n2.text === "Copied · opens at «a030»", `the toast: ${JSON.stringify(n2)}`);
  check(
    (await t2.eval<boolean>(`document.querySelector("dialog.sheet")?.open === true`)) === false,
    "a panel for a person who is not the owner",
  );
  pair.log.mints.splice(0);
  noExceptions(t2, notes);
  await t2.close();

  // A person who opened a link.
  const t3 = await openDeck(pair);
  await t3.frame(SHARE_BUTTON);
  check((await t3.frame<boolean>("kartka.canShare()")) === false, "canShare() for a link holder");
  await sleep(NAV_GAP_MS + 100);
  await t3.clickIn("#share-me", false, { still: true });
  const r3 = await shared(t3);
  check(r3 === "unavailable", `share() in a tap for a link holder: ${r3}`);
  check((await noteOf(t3)) === null, "a toast for a link holder");
  noExceptions(t3, notes);
  await t3.close();
  return `the owner: canShare() true, share() with no tap "${bare}", in a tap "${r1}" with the focus in the panel (${panel.focus}); a signed-in person: share({ place: "a030" }) in a tap "${r2}", the clipboard ${A_HOME}/a030, "${n2.text}"; a link holder: canShare() false, "${r3}"`;
}
