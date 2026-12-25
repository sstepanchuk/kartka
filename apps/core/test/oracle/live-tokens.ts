// The live side of the token oracle (tokens.test.ts) as one namespace, the shape of the frozen tokens.ts it is compared
// with: the token grammar now lives in proto address.ts and parseRef in site address.ts (U5); minting and
// verifying stay in core tokens/mac.ts, and its byte and time helpers went to lib/.

export * from "@kartka/proto/address";
export { parseRef, type Ref } from "@kartka/site/address";
export { base64url, MIN_SECRET_LENGTH, timingSafeEqual } from "../../src/lib/bytes.ts";
export { nowSec as unixNow } from "../../src/lib/time.ts";
export * from "../../src/tokens/mac.ts";
