// Pure helpers of the browser shell (src/paths.ts). Moved here from the Worker's tests when the Worker went to
// apps/core (decision Q93): the address bar and the socket's subprotocols are browser concerns. The share panel's link
// client (src/share/links.ts) has its tests in share.test.ts and, through the real route, in core's
// routes/owner/links-api.test.ts.
import type { ArtifactId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import { parseLocation, socketProtocols } from "../../src/paths.ts";

const ID = "abc123def456" as ArtifactId;
const A = "zzz000000001" as ArtifactId;
const FAKE_LINK = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";
const FAKE_OWNER = "oAb3_x-Z9.1900000000.AAAAAAAAAAAAAAAAAAAAAA";

describe("shell helpers", () => {
  it("parseLocation", () => {
    expect(parseLocation(`/${ID}/${FAKE_LINK}/`)).toEqual({ id: ID, token: FAKE_LINK });
    expect(parseLocation(`/${ID}/${FAKE_LINK}`)).toEqual({ id: ID, token: FAKE_LINK });
    expect(parseLocation(`/`)).toBeNull();
    expect(parseLocation(`/ws/${ID}`)).toBeNull();
    // A follow token through a link is a path token.
    expect(parseLocation(`/${ID}/${A}~${FAKE_LINK}/`)).toEqual({ id: ID, token: `${A}~${FAKE_LINK}` });
  });

  it("parseLocation: a token outside the path alphabet is no card, as the router serves no shell page there (U5)", () => {
    expect(parseLocation(`/${ID}/${"A".repeat(200)}/`)).toEqual({ id: ID, token: "A".repeat(200) });
    for (const path of [
      `/${ID}/${"A".repeat(201)}/`,
      `/${ID}/%41b/`,
      `/${ID}/a b/`,
      `/${ID}/a+b`,
      `/${ID}//`,
      `/${ID}/`,
      `/${ID}/${FAKE_LINK}/data.json`,
      `/${ID}/${FAKE_LINK}//`,
    ]) {
      expect(parseLocation(path), path).toBeNull();
    }
  });

  it("parseLocation: an owner token in a path, bare or as a follow's root, is no card (decision 118, item B3)", () => {
    for (const path of [
      `/${ID}/${FAKE_OWNER}/`,
      `/${ID}/${FAKE_OWNER}`,
      `/${ID}/${A}~${FAKE_OWNER}/`,
      `/${ID}/${ID}~${FAKE_OWNER}/`,
    ]) {
      expect(parseLocation(path), path).toBeNull();
    }
  });

  it("socketProtocols keeps the token out of the URL", () => {
    expect(socketProtocols("t")).toEqual(["kartka.v1", "t"]);
  });
});
