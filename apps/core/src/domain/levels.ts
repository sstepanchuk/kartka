// The order of the access levels (ARCHITECTURE 4.1): what a level allows, and the lower of two. The `Level` names
// are the wire's (proto ws.ts); their order is a rule of the server only.

import type { Level } from "@kartka/proto/ws";

/** From the least to the most: `view` reads; `data` also writes any data and uploads files; `owner` is a member. */
export const LEVELS: readonly Level[] = ["view", "data", "owner"];

/** True when `have` grants at least what `need` does. */
export function levelAllows(have: Level, need: Level): boolean {
  return LEVELS.indexOf(have) >= LEVELS.indexOf(need);
}

/** The lower of two levels. */
export function minLevel(a: Level, b: Level): Level {
  return LEVELS.indexOf(a) <= LEVELS.indexOf(b) ? a : b;
}
