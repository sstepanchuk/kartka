// `GET /ws/<id>` (ARCHITECTURE 5.4): the DO call of the row `ws` (table.ts), which servePeople runs, and the carrier
// of its token. The token rides in Sec-WebSocket-Protocol as ["kartka.v1", token] so it never appears in a URL. Its
// MAC is checked before any DO exists; the upgrade then goes to the Artifact DO as a fresh request built from
// verified claims only (contracts/forward.ts). A refusal before the upgrade is the row's (answers.ts WS_ANSWERS).

import { buildUpgradeRequest, countryOf } from "../../contracts/forward.ts";
import type { Ok } from "../../contracts/fault.ts";
import { WS_SUBPROTOCOL } from "@kartka/proto/ws";
import type { Refused } from "./answers.ts";
import { reach } from "./serve.ts";
import type { CallContext, PeopleProof, Success } from "./table.ts";

/** `["kartka.v1", token]` exactly, else null. Tokens use only `[A-Za-z0-9_.~-]`, so a comma split is exact. */
export function offeredToken(header: string | null): string | null {
  const offered = (header ?? "").split(",").map((s) => s.trim());
  if (offered.length !== 2 || offered[0] !== WS_SUBPROTOCOL || offered[1] === "") return null;
  return offered[1] ?? null;
}

/** The upgrade to the card's DO with verified claims only; its 101 carries `Sec-WebSocket-Protocol: kartka.v1`. */
export async function upgrade(c: CallContext<PeopleProof, object>): Promise<Ok<Success["upgrade"]> | Refused> {
  const upgrade = buildUpgradeRequest(c.caller, { country: countryOf(c.request) });
  const res = await reach(() => c.deps.artifact(c.id).fetch(upgrade));
  return res instanceof Response ? { ok: true, response: res } : res;
}
