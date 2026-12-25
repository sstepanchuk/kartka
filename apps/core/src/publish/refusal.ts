// The publish pipeline's expected failure (U3): returned, never thrown; a throw out of publish/ is a bug or an
// outage. A step that produces something returns `Ok<…> | Refused`, a check returns its refusal or null. The MCP
// surface answers a refusal as a tool error, `{error, ...details}` with the code's hint (mcp/), so `details` holds
// the keys, in order, that the answer shows.

import type { EdgeFault, Err, Fault } from "../contracts/fault.ts";

/** Why a publish refused: a Fault, its own (PublishFault) among them; the edge's own never reach a publish. */
type PublishError = Exclude<Fault, EdgeFault>;

/** A refusal: the code and the details its answer carries (the path, the reason, the counts...). */
export type Refused = Err<PublishError> & { readonly details: Readonly<Record<string, unknown>> };

export function refused(error: PublishError, details: Readonly<Record<string, unknown>> = {}): Refused {
  return { ok: false, error, details };
}
