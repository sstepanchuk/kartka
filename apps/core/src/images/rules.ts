// Which outside URLs the image proxy may fetch (ARCHITECTURE 9.9 step 5). The same rules pick the URLs of a
// version's image list at publish and check every redirect the proxy follows. A Worker's fetch already cannot reach
// private addresses through Cloudflare; these rules keep the proxy from being pointed at anything local by name.

import { ZONE } from "../generated/deploy.gen.ts";
import { aliasHosts, HOST } from "../hosts.ts";

/** kartka's own names: the zone, the domain (whose subdomains include the content host) and every alias host. */
function ownNames(): string[] {
  return [ZONE, HOST.shell, ...aliasHosts()];
}

// Every IPv4 form `new URL` accepts (decimal, octal, hex, short) comes out as a dotted quad.
const IPV4_RE = /^\d+\.\d+\.\d+\.\d+$/;
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".arpa"];

/** The parsed URL if the proxy may fetch it, else null. */
export function proxyableUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "") return null;
  const host = u.hostname;
  // IPv6 literals keep their brackets; a trailing dot is a second spelling of a name, so it is refused too.
  if (host.startsWith("[") || IPV4_RE.test(host) || host.endsWith(".") || !host.includes(".")) return null;
  // A last label of digits or hex would be an IPv4 address to the parser; it never names a public host.
  const tld = host.slice(host.lastIndexOf(".") + 1);
  if (/^(?:\d+|0x[0-9a-f]*)$/.test(tld)) return null;
  if (host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return null;
  // The proxy never fetches kartka itself, whichever name it is asked by. An alias may live in another zone.
  if (ownNames().some((n) => host === n || host.endsWith(`.${n}`))) return null;
  return u;
}
