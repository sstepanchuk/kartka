// Bindings, vars and required secrets are generated into ../worker-configuration.d.ts by `wrangler types`. That
// file is not committed: typecheck makes it, and `pnpm types` remakes it after a wrangler.jsonc edit. This file
// adds what the generator cannot see.
//
// ANALYTICS_SQL (AnalyticsSQLBinding) is remote-only and has no local implementation: code reads the opens log
// through `OpensReader` (contracts.ts), and tests inject a fake instead of touching the binding.

/** The secrets tokens.ts signs with, as one object. */
export function tokenKeys(env: Env): { link: string; content: string; view: string } {
  return { link: env.K_LINK, content: env.K_CONTENT, view: env.K_VIEW };
}

/** The secret that signs outside image URLs (ARCHITECTURE 4.9). Only kartka-core holds it. */
export function imageKey(env: Env): string {
  return env.K_IMAGE;
}
