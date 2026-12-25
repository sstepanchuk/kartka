/// <reference types="vite/client" />
// The item of a rehearsal run. In an offline rehearsal (vitest.config.ts here) `VITE_KARTKA_REHEARSE=<name>` names
// items/<name>.ts (only VITE_-prefixed variables reach the tests in workerd, test/do/compat-golden.ts); the
// harness's own test (rehearse.test.ts) chooses its item in code.

import type { Item } from "./item.ts";

const ITEMS = import.meta.glob<Item>("./items/*.ts", { import: "default", eager: true });

let chosen: Item | null = null;

/** Sets the item of this test file, over VITE_KARTKA_REHEARSE; null goes back to the variable. */
export function chooseItem(item: Item | null): void {
  chosen = item;
}

/** The item this run rehearses. */
export function activeItem(): Item {
  if (chosen !== null) return chosen;
  const name = (import.meta.env as Record<string, string | undefined>)["VITE_KARTKA_REHEARSE"] ?? "";
  const item = ITEMS[`./items/${name}.ts`];
  if (item !== undefined) return item;
  const names = Object.keys(ITEMS).map((k) => k.slice("./items/".length, -".ts".length));
  throw new Error(
    `rehearse: VITE_KARTKA_REHEARSE=${JSON.stringify(name)} names no item; the items: ${names.sort().join(", ")}`,
  );
}
