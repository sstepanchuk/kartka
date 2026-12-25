// The Esc rule (ARCHITECTURE 9.12): a free Esc closes the page's view as Back would. Esc is not free when something
// else has it (a modal dialog, a popover, full screen, a text field), or when the page took it during the key's own
// handlers: it prevented the key, made a history call, or opened or closed a dialog.

const openDialogs = (): Element[] => [...document.querySelectorAll("dialog[open]")];

/** Esc belongs to something else: a modal dialog (`modal`), a popover, full screen, or a text field. */
function escTaken(modal: (d: Element) => boolean): boolean {
  let popover = false;
  try {
    popover = document.querySelector(":popover-open") !== null;
  } catch {
    // no popovers in this engine
  }
  const f = document.activeElement;
  return (
    popover ||
    openDialogs().some(modal) ||
    document.fullscreenElement != null ||
    (f instanceof HTMLElement && (f.isContentEditable || f.matches("input,textarea,select")))
  );
}

/**
 * A keydown, seen first (capture on window). On a free Esc, `close` runs once the page's own handlers ran, unless
 * the page prevented the key, made a history call (`calls`: the count of them so far) or changed its open dialogs.
 */
export function onEsc(e: KeyboardEvent, modal: (d: Element) => boolean, calls: () => number, close: () => void): void {
  if (
    e.key !== "Escape" ||
    e.ctrlKey ||
    e.altKey ||
    e.metaKey ||
    e.shiftKey ||
    e.repeat ||
    e.isComposing ||
    escTaken(modal)
  )
    return;
  const c0 = calls();
  const d0 = openDialogs();
  setTimeout(() => {
    const d1 = openDialogs();
    const changed = d1.length !== d0.length || d1.some((d, k) => d !== d0[k]);
    if (!e.defaultPrevented && calls() === c0 && !changed) close();
  });
}
