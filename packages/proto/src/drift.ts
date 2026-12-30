// page-api.ts duplicates these types because it ships alone as kartka.d.ts. If they drift from the wire types,
// this package's `tsc -p` fails here: tsc checks the constraints of a type where it is declared, so the check needs no
// reader and exports nothing. No package export names the file, so consumers never compile it.

import type { Me, ShareStatus, SnapshotMetadata } from "./bridge.ts";
import type { DeleteSentinel, ErrorCode, JsonObject, JsonPrimitive, JsonValue, PatchObject, WhereOp } from "./data.ts";
import type * as P from "./page-api.ts";
import type { Level } from "./ws.ts";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Check<T extends true> = T;

type PageApiMatchesWire = [
  Check<Same<P.Level, Level>>,
  Check<Same<P.ErrorCode, ErrorCode>>,
  Check<Same<P.Me, Me>>,
  Check<Same<P.ShareStatus, ShareStatus>>,
  Check<Same<P.SnapshotMetadata, SnapshotMetadata>>,
  Check<Same<P.JsonPrimitive, JsonPrimitive>>,
  Check<Same<P.JsonValue, JsonValue>>,
  Check<Same<P.JsonObject, JsonObject>>,
  Check<Same<P.DeleteSentinel, DeleteSentinel>>,
  Check<Same<P.PatchObject, PatchObject>>,
  Check<Same<P.WhereOp, WhereOp>>,
];
