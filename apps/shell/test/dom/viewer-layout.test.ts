// The chat card's layout (viewer/layout.ts layoutOf): the decision that viewer/app.ts #layout made in
// place before (refactor 39a2dad), frozen here, against the pure function on seeded card shapes.
import { CARD_LINE_PX } from "@kartka/proto/viewer";
import { describe, expect, it } from "vitest";
import { inlineFrame, layoutOf, type Layout } from "../../src/viewer/layout.ts";

import { cases, Floor, Rng, show } from "../../../core/test/oracle/gen.ts";

/** What #layout knows of the card: layoutOf's arguments, by name. */
type CardShape = {
  collapsed: boolean;
  problem: boolean;
  frame: boolean;
  page: number | null;
  shown: number | null;
  bar: number;
  cap: number;
};

/** viewer/app.ts #layout's decision as it was, without the DOM (the problem's height is measured after it). */
function oldLayout(s: CardShape): Layout {
  const barPx = s.bar;
  const c = s.cap;
  let height = CARD_LINE_PX;
  let frameHeight = c;
  let showLine = false;
  let clipped = false;
  let shown = s.shown;
  if (s.collapsed) {
    height = 0;
  } else if (s.problem) {
    // Over the frame.
  } else if (!s.frame) {
    showLine = true;
  } else if (s.page === null) {
    showLine = shown === null;
    height = shown === null ? CARD_LINE_PX : shown + barPx;
  } else {
    const f = inlineFrame(s.page, c);
    frameHeight = f.frame;
    height = f.frame + barPx;
    clipped = f.clipped;
    shown = f.frame;
  }
  return { height, frame: frameHeight, line: showLine, clipped, shown };
}

describe("viewer/layout.ts layoutOf", () => {
  it("decides as viewer/app.ts #layout did, on seeded shapes", () => {
    const r = Rng.for("viewer-layout");
    const floor = new Floor();
    for (let i = 0; i < cases(4000); i++) {
      const cap = r.pick([0, 120, 472, 500]);
      const s: CardShape = {
        collapsed: r.bool(0.1),
        problem: r.bool(0.15),
        frame: r.bool(0.8),
        page: r.bool(0.3) ? null : r.pick([0, 1, cap - 1, cap, cap + 1, 2000]),
        shown: r.bool(0.4) ? null : r.range(0, 600),
        bar: r.pick([0, 0, 28]),
        cap,
      };
      const want = oldLayout(s);
      expect(
        show(layoutOf(s.collapsed, s.problem, s.frame, s.page, s.shown, s.bar, s.cap)),
        `case ${i}: ${show(s)}`,
      ).toBe(show(want));
      floor.add(
        s.collapsed
          ? "collapsed"
          : s.problem
            ? "problem"
            : !s.frame
              ? "no frame"
              : s.page === null
                ? `waiting ${s.shown === null}`
                : `page ${want.clipped}`,
      );
    }
    expect(
      floor.missing(
        ["collapsed", "problem", "no frame", "waiting true", "waiting false", "page true", "page false"],
        cases(30),
      ),
    ).toEqual([]);
  });
});
