// Freezing for values rt hands to the page: snapshots and the local map are shared, so nothing may change them.

/** Freezes a JSON value in place, so snapshots can share it with the page safely. */
export function deepFreeze<V>(v: V): V {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}
