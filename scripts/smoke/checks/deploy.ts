// The checks every deploy must pass without a token: the shell page, the content host's 404 and Access in front of
// /mcp. `pnpm release` runs them right after its deploy (with retries while the new version spreads over the edge),
// and smoke runs them first when it talks to the production origins. The expected values are parameters: release
// takes them from kartka.config.json (scripts/configure.ts), smoke from the generated hosts (profiles.ts), so this
// module imports neither.

import type { Http } from "../mcp-client.ts";

export type DeployCheck = {
  /** The host the check talks to (release skips the checks of a host without TLS). */
  readonly host: string;
  readonly name: string;
  readonly run: (http: Http) => Promise<string>;
};

function expect(cond: boolean, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

/** `shell` and `content` are origins; `shellHeaders` the headers the shell page must carry, each exactly. */
export function deployChecks(t: {
  shell: string;
  content: string;
  shellHeaders: Readonly<Record<string, string>>;
}): DeployCheck[] {
  const shell = new URL(t.shell).host;
  const content = new URL(t.content).host;
  return [
    {
      host: shell,
      name: `${shell}: shell page`,
      run: async (http) => {
        const res = await http(`${t.shell}/`);
        await res.body?.cancel();
        expect(res.status === 200, `HTTP ${res.status}, want 200`);
        const wrong = Object.entries(t.shellHeaders)
          .filter(([k, v]) => res.headers.get(k) !== v)
          .map(([k]) => k);
        expect(wrong.length === 0, `not the shell's ${wrong.join(", ")}`);
        return "200 with the shell headers";
      },
    },
    {
      host: content,
      name: `${content}: content host`,
      run: async (http) => {
        const res = await http(`${t.content}/`);
        await res.body?.cancel();
        const csp = res.headers.get("content-security-policy") ?? "";
        expect(res.status === 404, `HTTP ${res.status}, want 404`);
        expect(/(^|;\s*)sandbox(\s|;|$)/.test(csp), `CSP ${JSON.stringify(csp)} has no sandbox`);
        expect(res.headers.get("x-content-type-options") === "nosniff", "no nosniff");
        return "404 with the sandbox CSP";
      },
    },
    {
      host: shell,
      name: `${shell}/mcp: Access asks for sign-in`,
      run: async (http) => {
        const res = await http(`${t.shell}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        await res.body?.cancel();
        const challenge = res.headers.get("www-authenticate") ?? "";
        expect(res.status === 401, `HTTP ${res.status}, want 401`);
        expect(challenge.includes("resource_metadata="), "the 401 names no resource_metadata");
        return "401 with resource_metadata";
      },
    },
  ];
}
