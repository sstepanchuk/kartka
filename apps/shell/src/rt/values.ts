// Freezing and copying of values rt hands to the page: snapshots and the local map are shared, so nothing may change
// them.

/** A copy of an object or array that the page may change; any other value as it is. */
export function copyOut<V>(v: V): V {
  return typeof v === "object" && v !== null ? structuredClone(v) : v;
}

/** Freezes a JSON value in place, so snapshots can share it with the page safely. */
export function deepFreeze<V>(v: V): V {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}
