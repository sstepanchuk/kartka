// Shared test support (CODEMAP 8): one FakePort for the bridge's MessageChannel, in place of the two copies in
// shell-fakes.ts (by reference) and rt-fakes.ts (structured clone). Delivery is one microtask after postMessage, to
// the peer's `onmessage` and its "message" listeners. A closed port sends nothing and receives nothing, as in
// shell-fakes.ts (rt-fakes.ts's close does nothing).
// - `clone: false` (default) hands the same object over: happy-dom's Blob does not survive Node's structured clone,
//   and upload tests need a Blob on the shell's side.
// - `clone: true` copies with structuredClone at send time, as a real port does (a later change to the object is
//   not seen; a function in it throws DataCloneError at the sender).

type PortMessage = { data: unknown; ports: FakePort[] };
type PortOptions = { clone?: boolean };

export class FakePort {
  readonly clone: boolean;
  peer: FakePort | null = null;
  closed = false;
  started = false;
  onmessage: ((e: PortMessage) => void) | null = null;
  /** What this end posted, in order (the copies when cloning). */
  readonly posted: unknown[] = [];
  #listeners = new Set<(e: PortMessage) => void>();

  constructor(opts: PortOptions = {}) {
    this.clone = opts.clone === true;
  }

  postMessage(data: unknown, transfer: unknown[] = []): void {
    const peer = this.peer;
    if (this.closed || peer === null) return;
    const copy = this.clone ? structuredClone(data) : data;
    this.posted.push(copy);
    const ports = transfer.filter((t): t is FakePort => t instanceof FakePort);
    queueMicrotask(() => {
      if (peer.closed) return;
      const e: PortMessage = { data: copy, ports };
      peer.onmessage?.(e);
      for (const l of peer.#listeners) l(e);
    });
  }

  addEventListener(type: string, listener: (e: PortMessage) => void): void {
    if (type === "message") this.#listeners.add(listener);
  }

  removeEventListener(type: string, listener: (e: PortMessage) => void): void {
    if (type === "message") this.#listeners.delete(listener);
  }

  start(): void {
    this.started = true;
  }

  close(): void {
    this.closed = true;
  }
}

/** Two joined ports. */
export function portPair(opts: PortOptions = {}): [FakePort, FakePort] {
  const a = new FakePort(opts);
  const b = new FakePort(opts);
  a.peer = b;
  b.peer = a;
  return [a, b];
}

class FakeMessageChannel {
  readonly port1: FakePort;
  readonly port2: FakePort;

  constructor(opts: PortOptions = {}) {
    [this.port1, this.port2] = portPair(opts);
  }
}

/** A MessageChannel class for `vi.stubGlobal("MessageChannel", ...)`; every channel it makes records itself. */
export function channelClass(opts: PortOptions = {}): { new (): FakeMessageChannel; made: FakeMessageChannel[] } {
  const made: FakeMessageChannel[] = [];
  class Channel extends FakeMessageChannel {
    static made = made;
    constructor() {
      super(opts);
      made.push(this);
    }
  }
  return Channel;
}
