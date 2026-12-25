// Motion in rt's own chrome (the zoom viewer, the row mark): only when the person did not ask for reduced motion.

export const motion = (): boolean =>
  !(typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);

/** A 150 ms fade-in, through the Web Animations API (no style rule), unless the person asked for reduced motion. */
export function fade(el: HTMLElement): void {
  if (motion()) el.animate?.([{ opacity: 0 }, { opacity: 1 }], 150);
}
