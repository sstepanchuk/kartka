// A fake MCP Apps host window for the chat viewer's dom tests: it records what the viewer posts to window.parent.
// Shared by viewer.test.ts and viewer-bridge.test.ts (a .test.ts import would run its suites twice).

/** What the viewer posts to the host. */
export type Msg = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
};

export class FakeHost {
  readonly posted: Msg[] = [];
  readonly origins: string[] = [];
  postMessage(m: unknown, origin: string): void {
    this.posted.push(structuredClone(m) as Msg);
    this.origins.push(origin);
  }
  requests(method: string): Msg[] {
    return this.posted.filter((m) => m.method === method && m.id !== undefined);
  }
  notes(method: string): unknown[] {
    return this.posted.filter((m) => m.method === method && m.id === undefined).map((m) => m.params);
  }
  answerTo(id: number | string): Msg | undefined {
    return this.posted.find((m) => m.id === id && m.method === undefined);
  }
}
