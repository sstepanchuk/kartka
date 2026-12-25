// The seams (U8, CODEMAP 1): client/hooks.ts and share/host.ts are types; these lines fail the typecheck when a host
// stops fitting them. share.js's mount fits ShareModule, and the panel never asks the host for a toast (it has its
// own "Copied", in its own layer).
/// <reference types="vite/client" />
import { describe, expect, expectTypeOf, it } from "vitest";
import type { CardHooks, ShellDeps } from "../../src/client/hooks.ts";
import type { CardState } from "../../src/client/card-state.ts";
import type { ShareHost, ShareModule, SharePanel } from "../../src/share/host.ts";
import { mount } from "../../src/share/panel.ts";
import panelSource from "../../src/share/panel.ts?raw";

describe("the seams", () => {
  it("share.js's mount fits the fixed contract", () => {
    const m: ShareModule = { mount };
    expectTypeOf<ReturnType<typeof mount>>().toEqualTypeOf<SharePanel>();
    expectTypeOf<Parameters<typeof mount>[0]>().toEqualTypeOf<ShareHost>();
    expect(panelSource).toMatch(/host\.fetch/);
    expect(panelSource).not.toMatch(/host\.toast/);
    expect(m.mount).toBe(mount);
  });

  it("CardHooks has one state hook; ShellDeps carries the hooks and an access", () => {
    expectTypeOf<CardHooks["onState"]>().parameters.toEqualTypeOf<[CardState]>();
    expectTypeOf<ShellDeps>().toMatchTypeOf<CardHooks>();
    expectTypeOf<ShellDeps["access"]["mode"]>().toEqualTypeOf<"link" | "chat">();
  });
});
