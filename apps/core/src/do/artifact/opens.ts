// The opens log of one card (decision 21; contracts/opens.ts OPENS_LAYOUT): one data point where access is granted,
// for a socket (sockets/protocol.ts), data.json and a text view (data.ts). Best effort: a failure is never the caller's.

import type { ArtifactId } from "@kartka/proto/ids";
import type { OpenVia } from "../../contracts/opens.ts";

export function logOpen(
  env: Env,
  id: ArtifactId,
  via: OpenVia,
  subject: "link" | "member",
  subjectId: string,
  person: string,
  country: string | null,
  from: ArtifactId | "" = "",
): void {
  // OPENS_LAYOUT: index artifactId; blobs via, subject, id, person, country, from (the card a follow came through,
  // 4.11 item 10; "" for a direct open). Never tokens, emails or URLs.
  try {
    env.OPENS.writeDataPoint({
      indexes: [id],
      blobs: [via, subject, subjectId, person, country ?? "", from],
      doubles: [1],
    });
  } catch {
    // The opens log is best effort.
  }
}
