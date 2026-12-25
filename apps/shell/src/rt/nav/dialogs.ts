// The page's modal dialogs as entries (ARCHITECTURE 9.12): showModal() of a page dialog makes an entry, Back closes
// the dialog, and Forward opens it again. rt's photo viewer is not a page dialog (nav.ts).

/**
 * Wraps showModal until `stop`. Before a dialog that is not modal yet opens, `before` runs; once it is open,
 * `opened` may push its entry and give the answer. `closed(k)`: the dialog of entry `k` closed, by the page or
 * before the answer came. `signal`: the close listener's.
 */
export function installDialogs(
  before: () => void,
  opened: (d: HTMLDialogElement) => Promise<{ pushed: boolean; i: number } | null> | void,
  closed: (k: number) => void,
  signal: AbortSignal,
) {
  const D = typeof HTMLDialogElement === "function" ? HTMLDialogElement.prototype : null;
  /** The native showModal; there is one only with D. */
  const showModal = D?.showModal;
  const dialogs = new Map<HTMLDialogElement, number>(); // page dialogs with their entry
  const shut = new Map<HTMLDialogElement, number>(); // page dialogs that a traversal closed, with their entry
  const modals = new WeakSet<Element>(); // dialogs open after showModal, for engines without :modal
  const isModal = (d: Element): boolean => {
    if (modals.has(d)) return true;
    try {
      return d.matches(":modal");
    } catch {
      return false; // no :modal in this engine: the set above is all rt knows
    }
  };
  const has = (k: number): boolean => [...dialogs.values()].includes(k);
  if (showModal) {
    D!.showModal = function (this: HTMLDialogElement): void {
      // Natively a no-op on a dialog that is already modal: no second entry.
      const was = this.open && isModal(this);
      // The position before the overlay covers the page, so the entry under it keeps its anchor.
      if (!was) before();
      showModal.call(this); // its errors reach the page
      modals.add(this);
      if (was) return;
      shut.delete(this);
      void opened(this)?.then((r) => {
        if (!r?.pushed) return;
        if (this.open) dialogs.set(this, r.i);
        else closed(r.i); // closed before the answer came: its entry goes too
      });
    };
  }
  // `close` does not bubble; a capture listener still sees it.
  const onClose = (e: Event): void => {
    const d = e.target as HTMLDialogElement;
    modals.delete(d);
    const k = dialogs.get(d);
    if (k === undefined) return;
    dialogs.delete(d);
    closed(k);
  };
  addEventListener("close", onClose, { capture: true, signal });
  return {
    isModal,
    /** A new entry at `k`: the entries from `k` on are gone, so the shut dialogs there are forgotten. */
    cut(k: number): void {
      for (const [d, j] of shut) if (j >= k) shut.delete(d);
    },
    /**
     * A traversal to entry `i`; `d`: it is a dialog's; `wait`: a dialog's push has no answer yet. The dialogs above it
     * close; rt forgets them first, so their close events step nowhere. On a dialog's entry the dialog that a
     * traversal closed there opens again. True when that entry has no open dialog after all: the page removed it.
     */
    traverse(i: number, d: boolean, wait: boolean): boolean {
      for (const [x, k] of dialogs) {
        if (k > i || (k === i && !d) || !x.open) {
          dialogs.delete(x);
          if (x.open) shut.set(x, k);
          x.close();
        }
      }
      if (!d || wait || has(i)) return false;
      for (const [x, k] of shut) {
        if (k !== i || !x.isConnected || x.open) continue;
        try {
          showModal?.call(x);
          modals.add(x);
          dialogs.set(x, k);
          shut.delete(x);
          break;
        } catch {
          // it cannot open now (the page showed it without a modal)
        }
      }
      return !has(i);
    },
    stop(): void {
      if (showModal) D!.showModal = showModal;
    },
  };
}
