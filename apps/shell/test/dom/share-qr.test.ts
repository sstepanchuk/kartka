// The share panel's QR encoder (src/share/qr.ts): byte mode, level M, versions 1 to 10, the mask by penalty. A real
// decoder read its SVG for one input per version (BarcodeDetector in headless Chrome, probe case 34 and the round-3
// note); here: one known matrix, the format and version bits read back, the version for each length, the SVG.
import { describe, expect, it } from "vitest";
import {
  codewords,
  dataCodewords,
  formatBits,
  penalty,
  qrEncode,
  qrSvg,
  QUIET,
  versionBits,
  versionFor,
} from "../../src/share/qr.ts";

// "krt.example/s/Q7x": 17 bytes, version 2 (25 x 25), mask 4. Read by BarcodeDetector before it was pinned here.
const KNOWN = [
  "#######.#.##..#...#######",
  "#.....#..##.#.....#.....#",
  "#.###.#...##.#.##.#.###.#",
  "#.###.#.#..##.#...#.###.#",
  "#.###.#.###..####.#.###.#",
  "#.....#.##.####.#.#.....#",
  "#######.#.#.#.#.#.#######",
  "........##.#..#..........",
  "#...#.####..###.######..#",
  ".##..#..##..#..#....##.#.",
  "#.###.##..##.###..#..##..",
  "...###...#.#.#.###...####",
  ".#..####.#..##..###...#.#",
  "###.##..##...##.#...####.",
  "....###.#.#....#...#.#...",
  "..###...###.#.#....##.#.#",
  "###.###..###.########.#..",
  "........#...#...#...##...",
  "#######.##.####.#.#.#.#..",
  "#.....#...##.#.##...#.#..",
  "#.###.#.#.#.##..#######.#",
  "#.###.#......####.##..###",
  "#.###.#..#.....#####.###.",
  "#.....#..##.#.#...##..##.",
  "#######.#.##.###.#.##.###",
];

const rows = (dark: readonly (readonly boolean[])[]): string[] =>
  dark.map((r) => r.map((b) => (b ? "#" : ".")).join(""));

/** The 15 format bits as drawn around the top left finder (ISO 18004 figure 25). */
function readFormat(dark: readonly (readonly boolean[])[]): number {
  let bits = 0;
  const cells: [number, number][] = [];
  for (let i = 0; i <= 5; i++) cells.push([8, i]);
  cells.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) cells.push([14 - i, 8]);
  for (const [i, [x, y]] of cells.entries()) if (dark[y]![x]) bits |= 1 << i;
  return bits;
}

describe("the QR encoder (9.16 item 7, QR A)", () => {
  it("draws the known matrix of one link-shaped input, version 2, mask 4", () => {
    const q = qrEncode("krt.example/s/Q7x")!;
    expect([q.version, q.size, q.mask]).toEqual([2, 25, 4]);
    expect(rows(q.dark)).toEqual(KNOWN);
  });

  it("reads back level M and the chosen mask from the format bits, for every mask", () => {
    for (let mask = 0; mask < 8; mask++) {
      const q = qrEncode("https://krt.example.org/s/Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA", mask)!;
      const raw = readFormat(q.dark) ^ 0x5412;
      expect([raw >> 13, (raw >> 10) & 7], `mask ${mask}`).toEqual([0, mask]);
      expect(readFormat(q.dark)).toBe(formatBits(mask));
    }
    // The chosen mask is the one with the lowest penalty.
    const auto = qrEncode("https://krt.example.org/s/Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA")!;
    const scores = [0, 1, 2, 3, 4, 5, 6, 7].map((m) =>
      penalty(qrEncode("https://krt.example.org/s/Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA", m)!.dark),
    );
    expect(scores[auto.mask]).toBe(Math.min(...scores));
  });

  it("has the codeword counts of the standard and picks the smallest version for a length", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(codewords)).toEqual([26, 44, 70, 100, 134, 172, 196, 242, 292, 346]);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(dataCodewords)).toEqual([16, 28, 44, 64, 86, 108, 124, 154, 182, 216]);
    // The byte capacity of each version at level M.
    const caps = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
    for (const [i, cap] of caps.entries()) {
      expect(versionFor(cap), `${cap} bytes`).toBe(i + 1);
      expect(versionFor(cap + 1), `${cap + 1} bytes`).toBe(i === 9 ? 0 : i + 2);
    }
    // A link of about 70 characters is version 5; more than 213 bytes is refused.
    expect(qrEncode(`https://krt.example.org/s/${"A".repeat(44)}`)?.version).toBe(5);
    expect(qrEncode("x".repeat(214))).toBeNull();
  });

  it("draws the version bits from version 7 (the BCH code of the standard)", () => {
    expect(versionBits(7).toString(2).padStart(18, "0")).toBe("000111110010010100");
    const q = qrEncode("y".repeat(120))!;
    expect(q.version).toBe(7);
    // The block at the bottom left, read as the standard lays it out (bit i at column i / 3, row size - 11 + i % 3).
    let bits = 0;
    for (let i = 0; i < 18; i++) if (q.dark[q.size - 11 + (i % 3)]![Math.floor(i / 3)]) bits |= 1 << i;
    expect(bits).toBe(versionBits(7));
  });

  it("is an SVG of squares on white, with a quiet zone, a label and no style attribute", () => {
    const svg = qrSvg(document, "krt.example/s/Q7x", "QR code")!;
    expect([svg.getAttribute("viewBox"), svg.getAttribute("role"), svg.getAttribute("aria-label")]).toEqual([
      `0 0 ${25 + 2 * QUIET} ${25 + 2 * QUIET}`,
      "img",
      "QR code",
    ]);
    expect([...svg.children].map((c) => [c.tagName.toLowerCase(), c.getAttribute("fill")])).toEqual([
      ["rect", "#fff"],
      ["path", "#000"],
    ]);
    expect(svg.querySelector("[style]")).toBeNull();
    expect(svg.hasAttribute("style")).toBe(false);
    // Every dark module is in the path (each a run of a row).
    const d = svg.querySelector("path")!.getAttribute("d")!;
    const area = [...d.matchAll(/h(\d+)v1/g)].reduce((a, m) => a + Number(m[1]), 0);
    expect(area).toBe(
      KNOWN.join("")
        .split("")
        .filter((c) => c === "#").length,
    );
  });
});
