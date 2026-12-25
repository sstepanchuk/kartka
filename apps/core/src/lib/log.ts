// The one shape of a failure in the Worker's logs (publish/, mcp/ and
// do/space/): `<scope>: <message>`. Only the error's message goes out, never its stack or the request. `scope` is
// fixed text written at the call site (a tool name at most): never a token, a URL or a person's data.

export function logFailure(scope: string, e: unknown): void {
  console.error(`${scope}:`, e instanceof Error ? e.message : String(e));
}
