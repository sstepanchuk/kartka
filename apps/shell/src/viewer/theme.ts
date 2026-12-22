// The host's look on the viewer's own chrome only (ARCHITECTURE 9.7 "Theme"): the loading line, the fallback card,
// the fade and the button. The page in the frame is not themed: it looks as it does by link. The CSS has a fallback
// value for every variable, so a host that sends none still gets a readable card.

import { isPlainObject } from "@kartka/proto/guards";

export class Theme {
  private fontsAdded = false;
  private readonly doc: Document;

  constructor(doc: Document) {
    this.doc = doc;
  }

  /** `ctx` is the merged host context; safe to call again after each `host-context-changed`. */
  apply(ctx: Record<string, unknown>): void {
    const root = this.doc.documentElement;
    const theme = ctx["theme"];
    if (theme === "light" || theme === "dark") root.style.colorScheme = theme;
    const styles = isPlainObject(ctx["styles"]) ? ctx["styles"] : {};
    const vars = styles["variables"];
    if (isPlainObject(vars)) {
      for (const [name, value] of Object.entries(vars)) {
        // Custom properties only: a host value can never set a real property of the chrome.
        if (name.startsWith("--") && typeof value === "string") root.style.setProperty(name, value);
      }
    }
    const css = isPlainObject(styles["css"]) ? styles["css"] : {};
    const fonts = css["fonts"];
    if (typeof fonts === "string" && fonts !== "" && !this.fontsAdded) {
      // Once: font faces do not change while a card is mounted.
      const style = this.doc.createElement("style");
      style.textContent = fonts;
      this.doc.head.append(style);
      this.fontsAdded = true;
    }
  }
}
