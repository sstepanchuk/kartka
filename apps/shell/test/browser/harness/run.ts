// The probe's runner: the one browser, each case's result, and what a failed case prints. A case is an async
// function that throws on the first broken check and returns a line for the log; `notes` take what it measured.

import { type Browser, sleep, type Tab } from "../cdp.ts";
import { recordCase } from "../record/recorder.ts";

/** The browser of the run (nav-probe.ts starts it). */
export let browser!: Browser;
export function useBrowser(b: Browser): void {
  browser = b;
}

/** The number of page targets of the browser, in every context. */
export async function pages(): Promise<number> {
  return ((await browser.send("Target.getTargets"))["targetInfos"] as { type: string }[]).filter(
    (t) => t.type === "page",
  ).length;
}

export function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what);
}

type Result = { name: string; status: "PASS" | "FAIL" | "SKIP"; detail: string; notes: string[] };
export const results: Result[] = [];

/** The tabs a case opened: on a failure the probe prints what they recorded, then closes them. */
export const opened: Tab[] = [];

/** Runs the cases whose number is in NAV_CASES (for example "1,5"), or all of them. */
const only = new Set((process.env["NAV_CASES"] ?? "").split(",").filter((x) => x !== ""));
/**
 * NAV_REPEAT=n runs each case n times, to find a case that fails only now and then. The pairs, their contexts and
 * their edge logs stay between the runs: a case that counts what a new visitor loads (36, 37) fails its later runs.
 */
const REPEAT = Math.max(1, Number(process.env["NAV_REPEAT"] ?? 1) || 1);

export async function run(
  name: string,
  body: (notes: string[]) => Promise<string>,
  needs: string | null = null,
): Promise<void> {
  if (only.size > 0 && !only.has(name.split(" ")[0]!)) return;
  if (needs !== null) {
    results.push({ name, status: "SKIP", detail: needs, notes: [] });
    console.log(`SKIP ${name}: ${needs}`);
    return;
  }
  for (let k = 0; k < REPEAT; k++) await once(REPEAT > 1 ? `${name} [${k + 1}/${REPEAT}]` : name, name, body);
}

async function once(label: string, name: string, body: (notes: string[]) => Promise<string>): Promise<void> {
  const notes: string[] = [];
  const t0 = Date.now();
  try {
    // The bridge recording of the case (P0.6): compared with record/<case>.txt, or written (record/recorder.ts).
    const detail = await recordCase(browser, name, notes, () => body(notes));
    results.push({ name: label, status: "PASS", detail, notes });
    console.log(`PASS ${label} (${Date.now() - t0} ms): ${detail}`);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    results.push({ name: label, status: "FAIL", detail, notes });
    console.log(`FAIL ${label} (${Date.now() - t0} ms): ${detail}`);
    // A tab the case closed already has nothing to read (a recording that differs is found after the case).
    for (const tab of opened.filter((t) => !t.closed)) {
      const dump = async (what: string, get: () => Promise<unknown>): Promise<void> => {
        notes.push(
          `${what}: ${JSON.stringify(await get().catch((x: unknown) => String(x))).slice(0, Number(process.env["NAV_DUMP"] ?? 1500))}`,
        );
      };
      await dump("top history calls", () => tab.eval("window.__probe.hist"));
      await dump("frames", () => tab.eval("window.__probe.frames"));
      await dump("tab history", () => tab.history());
      await dump("page log", () => tab.frame("window.__log ?? null"));
      await dump("page events", () => tab.frame("(window.__ev ?? []).slice(-30)"));
      if (tab.errors.length > 0) notes.push(`errors: ${JSON.stringify(tab.errors).slice(0, 1500)}`);
    }
  }
  for (const tab of opened.splice(0)) await tab.close();
  for (const n of notes) console.log(`     ${n}`);
}

/** No uncaught exception in the tab (top or frames); console errors go to the notes. */
export function noExceptions(tab: Tab, notes: string[]): void {
  const ex = tab.errors.filter((e) => e.kind === "exception");
  for (const e of tab.errors.filter((x) => x.kind === "console")) notes.push(`console error in ${e.where}: ${e.text}`);
  check(ex.length === 0, `exceptions: ${ex.map((e) => `${e.where}: ${e.text}`).join(" | ")}`);
}

/**
 * Reads `read` until `ok` holds or `ms` pass, and gives the last value, so the check after it says what was wrong: a
 * wait on the state the check looks at, not on the clock.
 */
export async function settle<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  let v = await read();
  while (!ok(v) && Date.now() < end) {
    await sleep(50);
    v = await read();
  }
  return v;
}
