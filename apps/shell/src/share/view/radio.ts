// A one-of-several choice with radio semantics (the share parts): the access segmented control and the expiry chips.
// role="radiogroup" with role="radio" buttons and a roving tabindex: Tab reaches the checked one; the arrows (Left
// and Up back, Right and Down on, wrapping), Home and End move the focus and the choice together, as native radios
// do. The checked index is `data-i` on the group, so CSS can slide a thumb without a style write.

import { button, el } from "./dom.ts";

type RadioOption<V extends string> = { readonly value: V; readonly label: string };

type RadioOptions<V extends string> = {
  readonly doc: Document;
  /** The group's class, and each radio's (`<cls>__opt`). */
  readonly cls: string;
  /** The id of the element that names the group (aria-labelledby). */
  readonly labelledBy: string;
  readonly options: readonly RadioOption<V>[];
  readonly value: V;
};

type RadioPart<V extends string> = {
  readonly el: HTMLElement;
  value(): V;
  /** A locked group keeps its choice and takes no tap or key (aria-disabled). */
  lock(on: boolean): void;
};

const KEYS: Readonly<Record<string, number>> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };

export function radioGroup<V extends string>(o: RadioOptions<V>): RadioPart<V> {
  const group = el(o.doc, "div", o.cls);
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-labelledby", o.labelledBy);
  const radios = o.options.map((opt) => {
    const b = button(o.doc, `${o.cls}__opt`, opt.label);
    b.setAttribute("role", "radio");
    b.dataset["value"] = opt.value;
    return b;
  });
  group.append(...radios);
  let index = Math.max(
    0,
    o.options.findIndex((opt) => opt.value === o.value),
  );
  let locked = false;

  const check = (i: number, focus: boolean): void => {
    index = i;
    for (const [j, b] of radios.entries()) {
      b.setAttribute("aria-checked", String(j === i));
      b.tabIndex = j === i ? 0 : -1;
    }
    group.dataset["i"] = String(i);
    if (focus) radios[i]?.focus();
  };
  const pick = (i: number, focus: boolean): void => {
    if (!locked) check(i, focus);
  };
  check(index, false);

  for (const [i, b] of radios.entries()) b.addEventListener("click", () => pick(i, false));
  group.addEventListener("keydown", (e) => {
    const n = radios.length;
    const step = KEYS[e.key];
    const to = step !== undefined ? (index + step + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    pick(to, true);
  });

  return {
    el: group,
    value: () => (o.options[index] ?? o.options[0])?.value ?? o.value,
    lock: (on) => {
      locked = on;
      if (on) group.setAttribute("aria-disabled", "true");
      else group.removeAttribute("aria-disabled");
    },
  };
}
