// A stand-in for share.js in shell-share.test.ts: shell.ts imports it by its path (generated/share.gen.ts is mocked).
import type { ShareHost, SharePanel } from "../../src/share/host.ts";

/** On globalThis: the test's copy of this module and the one shell.ts imports after vi.resetModules() are two. */
type Fake = { mounts: number; opens: number; open: boolean; host: ShareHost | null };
export const FAKE_SHARE: Fake = ((globalThis as { __fakeShare?: Fake }).__fakeShare ??= {
  mounts: 0,
  opens: 0,
  open: false,
  host: null,
});

export function mount(host: ShareHost): SharePanel {
  FAKE_SHARE.mounts++;
  FAKE_SHARE.host = host;
  return {
    open: () => {
      FAKE_SHARE.opens++;
      FAKE_SHARE.open = true;
    },
    close: () => {
      FAKE_SHARE.open = false;
    },
    isOpen: () => FAKE_SHARE.open,
  };
}
