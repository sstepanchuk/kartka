// The smoke test's own shape: every check of scripts/smoke/checks/ runs once, in a fixed order, and the reporter
// redacts every token shape it prints.

import { describe, expect, it } from "vitest";
import * as agent from "../smoke/checks/agent.ts";
import * as content from "../smoke/checks/content.ts";
import * as follow from "../smoke/checks/follow.ts";
import * as images from "../smoke/checks/images.ts";
import * as mcp from "../smoke/checks/mcp.ts";
import * as owner from "../smoke/checks/owner.ts";
import * as shell from "../smoke/checks/shell.ts";
import * as upload from "../smoke/checks/upload.ts";
import * as ws from "../smoke/checks/ws.ts";
import { shellHeaders } from "../configure.ts";
import { makeCtx, type Check } from "../smoke/context.ts";
import { PROD, SHELL_HEADERS } from "../smoke/profiles.ts";
import { Reporter } from "../smoke/report.ts";
import { CHECKS, deployFirst } from "../smoke/smoke.ts";

const MODULES = { agent, content, follow, images, mcp, owner, shell, upload, ws };

describe("the checks", () => {
  it("runs every exported check exactly once, each name once", () => {
    const exported = Object.values(MODULES).flatMap((m) => Object.values(m as Record<string, Check>));
    expect(new Set(CHECKS)).toEqual(new Set(exported));
    expect(CHECKS.length).toBe(exported.length);
    expect(new Set(CHECKS.map((c) => c.name)).size).toBe(CHECKS.length);
  });

  it("keeps the order of the run: a check reads what the ones before it wrote", () => {
    expect(CHECKS.map((c) => c.name)).toMatchInlineSnapshot(`
      [
        "mcp: refused without a token",
        "mcp: protected resource metadata",
        "mcp: initialize",
        "mcp: tools/list",
        "mcp: guide",
        "mcp: kartka_upload declares a photo",
        "upload: PUT /up/<token> (curl-style) cleans the photo",
        "mcp: kartka_publish",
        "mcp: link_create (level view)",
        "mcp: data_write, and its retry with the same writeId",
        "mcp: data_query",
        "mcp: kartka_read",
        "mcp: kartka_read with only ref is the outline",
        "mcp: kartka_read of a binary file is its header only",
        "mcp: files_list",
        "shell: link page (?view=app) and headers",
        "shell: a browser user agent without the navigate pair gets the shell",
        "ws: two sockets open with kartka.v1",
        "ws: hello -> welcome on both",
        "ws: write on A -> ack on A, changes on B",
        "u.kartka: frame HTML, rt injected, 10.1 headers",
        "u.kartka: the uploaded photo has no GPS and keeps its orientation",
        "u.kartka: forged content token -> 404",
        "u.kartka: no shell file, sandbox CSP on every 404",
        "u.kartka/img: unknown path -> 404",
        "u.kartka: an outside image points at the proxy under /img/",
        "u.kartka/img: the proxy serves the outside image (soft)",
        "mcp: kartka_edit -> reload on both sockets",
        "u.kartka: new rev opens with the reload token, not the old one",
        "mcp: kartka_edit replace: true with {keep} -> version 3, the photo unchanged",
        "mcp: kartka_publish {ref} is refused; it only creates",
        "mcp: kartka_edit with links is refused; link_create makes them",
        "data.json: 200, no-store, both docs",
        "agent view: a script gets the text view on the bare link",
        "agent view: Accept text/markdown and a Claude-User agent",
        "agent view: index.md, part=page and part=data",
        "agent view: a preview bot gets the shell with the title",
        "upload: POST /api/<id>/files",
        "upload: u.kartka serves it as image/png",
        "mcp: files_list shows the upload",
        "mcp: members (read-only checks)",
        "mcp: link_revoke",
        "ws: bye revoked and close 4000 on both",
        "data.json: 404 not_found after revoke, the same bytes as a forged token",
        "agent view: 404 "Not found." after revoke; a preview bot gets the plain shell",
        "ws: a forged link token ends at once: 101, bye revoked, 4000",
        "links: a target with the reach meta, and a source that links to it, with its share link",
        "links: the target opens through the follow URL; an unlinked page is 404",
        "owner: /open/<id> sends the member to the card address, which is the shell page, no-store",
        "owner: the token request answers a 12-hour owner token, and one through via",
        "owner: the token request from another site or origin, or with another value, is the plain 404",
        "owner: the links list of the run's card",
        "owner: a links POST from another origin or with none is the plain 404, and changes nothing",
        "owner: a link for an hour, extended by a day, then revoked",
      ]
    `);
  });
});

describe("the profiles", () => {
  it("type out the shell headers that configure writes, COOP included", () => {
    const hosts = { shell: new URL(PROD.shell).host, content: new URL(PROD.content).host };
    const written = Object.fromEntries(Object.entries(shellHeaders(hosts)).map(([k, v]) => [k.toLowerCase(), v]));
    expect(SHELL_HEADERS).toEqual(written);
    expect(SHELL_HEADERS["cross-origin-opener-policy"]).toBe("same-origin");
  });
});

describe("the release checks in smoke", () => {
  it("run first only on the production origins, without the Access token", async () => {
    const local = "http://127.0.0.1:8787";
    expect(deployFirst({ shell: local, content: PROD.content, mcp: PROD.shell })).toBeNull();
    expect(deployFirst({ shell: PROD.shell, content: PROD.content, mcp: local })).toBeNull();
    const cfg = { shell: PROD.shell, content: PROD.content, mcp: PROD.shell };
    const checks = deployFirst(cfg) ?? [];
    const [shell, content] = [new URL(PROD.shell).host, new URL(PROD.content).host];
    expect(checks.map((k) => k.name)).toEqual([
      `${shell}: shell page`,
      `${content}: content host`,
      `${shell}/mcp: Access asks for sign-in`,
    ]);

    const sent: Headers[] = [];
    const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
      sent.push(new Headers(init.headers));
      if (url === `${PROD.shell}/`) return new Response("<!doctype html>", { status: 200, headers: SHELL_HEADERS });
      if (url === `${PROD.content}/`)
        return new Response("Not found", {
          status: 404,
          headers: { "content-security-policy": "sandbox allow-scripts", "x-content-type-options": "nosniff" },
        });
      return new Response(null, {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="${PROD.shell}/.well-known/oauth-protected-resource/mcp"`,
        },
      });
    };
    const lines: string[] = [];
    const report = new Reporter(1000, (l) => lines.push(l));
    const c = makeCtx({ cfg, timeout: 1000, accessToken: "aaaa.bbbb.cccc", secrets: report.secrets, fetch });
    for (const k of checks) await report.check(k.name, () => k.run(c));
    expect(report.tally).toEqual({ pass: 3, fail: 0, soft: 0 });
    expect(sent.every((h) => h.get("cf-access-token") === null && h.get("cf-access-jwt-assertion") === null)).toBe(
      true,
    );
  });
});

describe("the reporter", () => {
  it("prints one line per check with its verdict, and redacts the secrets it was told", async () => {
    const lines: string[] = [];
    const r = new Reporter(1000, (l) => lines.push(l));
    r.secrets.add("access-token-value");
    expect(await r.check("a", async () => "saw access-token-value")).toBe(true);
    expect(await r.check("b", async () => Promise.reject(new Error("broke")))).toBe(false);
    expect(lines.map((l) => l.replace(/ +\d+ ms {2}/, " <ms>  "))).toEqual([
      "PASS <ms>  a: saw <redacted>",
      "FAIL <ms>  b: broke",
    ]);
    expect(r.tally).toEqual({ pass: 1, fail: 1, soft: 0 });
  });
});
