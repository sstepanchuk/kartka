// The card's frame (client/frame.ts), one sandbox rule for both hosts, and the way out to another site.
import { describe, expect, it, vi } from "vitest";
import { openExternal, sandboxedFrame } from "../../src/client/frame.ts";

describe("client/frame.ts", () => {
  it("sandboxedFrame: sandbox without same-origin or popups, no referrer, no source yet, not attached", () => {
    const f = sandboxedFrame(document, "Card");
    expect(f.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(f.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect([f.title, f.className, f.isConnected]).toEqual(["Card", "frame", false]);
    expect(f.getAttributeNames().filter((n) => n === "src" || n === "srcdoc" || n === "style" || n === "name")).toEqual(
      [],
    );
  });

  it("openExternal opens a new context with noopener,noreferrer", () => {
    const open = vi.fn();
    openExternal({ open }, "https://example.com/x");
    expect(open).toHaveBeenCalledWith("https://example.com/x", "_blank", "noopener,noreferrer");
  });
});
