// `cloudflare:workers` for the dom project (vitest.config.ts): the guide test imports apps/core/src/mcp/guide.ts,
// which reaches core routes/content/serve.ts. The guide text never calls it.
export const waitUntil = (): void => undefined;
