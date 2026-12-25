// The mark of a native frame entry (nav.ts header): an entry that the page made with `location.hash = …` or the like
// gets the state {"kartka.nav": prefix, s}, and the page reads `s` through both wrapped `state` getters.

import { isPlainObject } from "@kartka/proto/json";

const MARK = "kartka.nav";

/** Wraps the `state` getters of History and PopStateEvent for the marks under `prefix`, until `stop`. */
export function installMark(prefix: string) {
  const H = History.prototype;
  const stateGet = Object.getOwnPropertyDescriptor(H, "state")?.get;
  const P = typeof PopStateEvent === "function" ? PopStateEvent.prototype : null;
  const popGet = P && Object.getOwnPropertyDescriptor(P, "state")?.get;
  const marked = (v: unknown): v is { s: unknown } => isPlainObject(v) && v[MARK] === prefix;
  const raw = (): unknown => (stateGet ? stateGet.call(history) : null);
  /** Sets both `state` getters: `f` of each native one. */
  const getters = (f: (get: () => unknown) => () => unknown): void => {
    if (stateGet) Object.defineProperty(H, "state", { get: f(stateGet), configurable: true, enumerable: true });
    if (P && popGet) Object.defineProperty(P, "state", { get: f(popGet), configurable: true, enumerable: true });
  };
  getters(
    (get) =>
      function (this: unknown): unknown {
        const v = get.call(this);
        return marked(v) ? v.s : v;
      },
  );
  return {
    /** The current entry's own state, its mark included. */
    raw,
    /** Whether the current entry is marked. */
    on: (): boolean => marked(raw()),
    /** The marked state of `s`. */
    wrap: (s: unknown) => ({ [MARK]: prefix, s }),
    /** Puts the native getters back. */
    stop: (): void => getters((get) => get),
  };
}
