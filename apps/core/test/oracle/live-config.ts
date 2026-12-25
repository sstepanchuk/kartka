// What the frozen copies read live (CODEMAP 8, the oracles): the hosts of this checkout's generated config
// (packages/site/src/generated/hosts.gen.ts, scripts/configure.ts), so a frozen parseRef and the live one judge the same
// host. vendor.ts points every copy's import of the generated config here, and lets through only the names below.
// The generated config has no alias table since item B1 (Q3, decision 58: there are no aliases): the copies of 7b6c3a4
// read an empty one, as a live config without aliases gave them.

import * as generated from "@kartka/site/hosts";

export const HOST: typeof generated.HOST = generated.HOST;

export const ALIASES: Readonly<Record<string, "mcp" | "images">> = {};
