// The two Vite features the route goldens use (harness.ts): the raw glob import of the golden files and the `VITE_`
// variables that Vite passes into workerd. Declared here, not with `vite/client`, so no other test sees new globals.

interface ImportMeta {
  glob(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  glob(pattern: string): Record<string, () => Promise<unknown>>;
  readonly env: Readonly<Record<string, string | undefined>>;
}
