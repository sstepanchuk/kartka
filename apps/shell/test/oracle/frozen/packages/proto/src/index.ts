// FROZEN: packages/proto/src/index.ts at 7b6c3a4dafbbe9a9f4b3b7eed3d505b3dcccba6c, copied by apps/core/test/oracle/vendor.ts (imports rewritten only). Do not edit.
// @kartka/proto: one source of types for the server, the shell, rt and agents' pages. No runtime dependencies.
// drift.ts (checked by this package's own `tsc -p`, not imported here) keeps page-api.ts in step.

export * from "./ids.ts";
export * from "./data.ts";
export * from "./ws.ts";
export * from "./bridge.ts";
export * from "./guards.ts";
export * from "./query.ts";
export * from "./html.ts";
export * from "./viewer.ts";
export * from "./images.ts";
export * from "./files.ts";
// Namespaced: the page API reuses names (Query, DocumentSnapshot, SnapshotMetadata) with page semantics.
export type * as Page from "./page-api.ts";
