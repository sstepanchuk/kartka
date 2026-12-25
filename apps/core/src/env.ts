// Bindings, vars and required secrets are generated into ../worker-configuration.d.ts by `wrangler types`. That
// file is not committed: typecheck makes it, and `pnpm types` remakes it after a wrangler.jsonc edit. This file
// adds what the generator cannot see.
//
// ANALYTICS_SQL (AnalyticsSQLBinding) is remote-only and has no local implementation: code reads the opens log
// through `OpensReader` (contracts/opens.ts), and tests inject a fake instead of touching the binding.

/**
 * The Worker's secrets as one object (CoreDeps.keys): the token keys of tokens/mac.ts and K_IMAGE, which signs
 * outside image URLs (ARCHITECTURE 4.9). Only the Worker holds them.
 */
export function tokenKeys(env: Env): { link: string; content: string; view: string; image: string } {
  return { link: env.K_LINK, content: env.K_CONTENT, view: env.K_VIEW, image: env.K_IMAGE };
}
