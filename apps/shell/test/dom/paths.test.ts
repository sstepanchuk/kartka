// Pure helpers of the browser shell (src/paths.ts). Moved here from the Worker's tests when the Worker went to
// apps/core (decision Q93): the address bar and the socket's subprotocols are browser concerns.
import type { ArtifactId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import { parseLocation, socketProtocols } from "../../src/paths.ts";

const ID = "abc123def456" as ArtifactId;
const FAKE_LINK = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";

describe("shell helpers", () => {
  it("parseLocation", () => {
    expect(parseLocation(`/${ID}/${FAKE_LINK}/`)).toEqual({ id: ID, token: FAKE_LINK });
    expect(parseLocation(`/${ID}/${FAKE_LINK}`)).toEqual({ id: ID, token: FAKE_LINK });
    expect(parseLocation(`/`)).toBeNull();
    expect(parseLocation(`/ws/${ID}`)).toBeNull();
  });

  it("socketProtocols keeps the token out of the URL", () => {
    expect(socketProtocols("t")).toEqual(["kartka.v1", "t"]);
  });
});
