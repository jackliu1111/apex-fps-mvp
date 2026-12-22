// Shared RASTER/27 theme preference helpers and 7x9 bitmap glyph renderer
// Used by both site/landing.html (landing-raster.mjs) and site/index.html (workspace-raster.mjs)
// so theme mode and motion preferences stay in sync across pages on the same origin.

export const UI_MODE_KEY = "apex-landing.ui";
export const MOTION_PREF_KEY = "apex-landing.motion";

export const GLYPHS = {
  "0": [".#####.", "#.....#", "#....##", "#...#.#", "#..#..#", "#.#...#", "##....#", "#.....#", ".#####."],
  "1": ["...#...", "..##...", ".#.#...", "...#...", "...#...", "...#...", "...#...", "...#...", ".#####."],
  "2": [".#####.", "#.....#", "......#", ".....#.", "...##..", "..#....", ".#.....", "#......", "#######"],
  "3": [".#####.", "#.....#", "......#", "......#", "..####.", "......#", "......#", "#.....#", ".#####."],
  "4": ["....##.", "...#.#.", "..#..#.", ".#...#.", "#....#.", "#######", ".....#.", ".....#.", ".....#."],
  "5": ["#######", "#......", "#......", "######.", "......#", "......#", "......#", "#.....#", ".#####."],
  "6": ["..####.", ".#.....", "#......", "#......", "######.", "#.....#", "#.....#", "#.....#", ".#####."],
  "7": ["#######", "......#", ".....#.", "....#..", "...#...", "...#...", "..#....", "..#....", "..#...."],
  "8": [".#####.", "#.....#", "#.....#", "#.....#", ".#####.", "#.....#", "#.....#", "#.....#", ".#####."],
  "9": [".#####.", "#.....#", "#.....#", "#.....#", ".######", "......#", "......#", ".....#.", ".####.."],
  "/": ["....##", "....#.", "....#.", "...#..", "...#..", "..#...", "..#...", ".#....", "##...."],
  "-": [".....", ".....", ".....", ".....", "#####", ".....", ".....", ".....", "....."],
  ".": [".", ".", ".", ".", ".", ".", ".", ".", "#"],
  " ": ["...", "...", "...", "...", "...", "...", "...", "...", "..."],
  "A": ["..###..", ".#...#.", "#.....#", "#.....#", "#.....#", "#######", "#.....#", "#.....#", "#.....#"],
  "B": ["######.", "#.....#", "#.....#", "#.....#", "######.", "#.....#", "#.....#", "#.....#", "######."],
  "C": [".#####.", "#.....#", "#......", "#......", "#......", "#......", "#......", "#.....#", ".#####."],
  "D": ["#####..", "#....#.", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#....#.", "#####.."],
  "E": ["#######", "#......", "#......", "#......", "######.", "#......", "#......", "#......", "#######"],
  "F": ["#######", "#......", "#......", "#......", "######.", "#......", "#......", "#......", "#......"],
  "G": [".#####.", "#.....#", "#......", "#......", "#..####", "#.....#", "#.....#", "#.....#", ".#####."],
  "H": ["#.....#", "#.....#", "#.....#", "#.....#", "#######", "#.....#", "#.....#", "#.....#", "#.....#"],
  "I": [".#####.", "...#...", "...#...", "...#...", "...#...", "...#...", "...#...", "...#...", ".#####."],
  "J": ["..#####", ".....#.", ".....#.", ".....#.", ".....#.", ".....#.", "#....#.", "#....#.", ".####.."],
  "K": ["#.....#", "#....#.", "#...#..", "#..#...", "###....", "#..#...", "#...#..", "#....#.", "#.....#"],
  "L": ["#......", "#......", "#......", "#......", "#......", "#......", "#......", "#......", "#######"],
  "M": ["#.....#", "##...##", "#.#.#.#", "#..#..#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#"],
  "N": ["#.....#", "##....#", "#.#...#", "#..#..#", "#...#.#", "#....##", "#.....#", "#.....#", "#.....#"],
  "O": [".#####.", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", ".#####."],
  "P": ["######.", "#.....#", "#.....#", "#.....#", "######.", "#......", "#......", "#......", "#......"],
  "Q": [".#####.", "#.....#", "#.....#", "#.....#", "#.....#", "#..#..#", "#...#.#", "#....#.", ".####.#"],
  "R": ["######.", "#.....#", "#.....#", "#.....#", "######.", "#...#..", "#....#.", "#.....#", "#.....#"],
  "S": [".#####.", "#.....#", "#......", "#......", ".#####.", "......#", "......#", "#.....#", ".#####."],
  "T": ["#######", "...#...", "...#...", "...#...", "...#...", "...#...", "...#...", "...#...", "...#..."],
  "U": ["#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", ".#####."],
  "V": ["#.....#", "#.....#", "#.....#", "#.....#", "#.....#", ".#...#.", ".#...#.", "..#.#..", "...#..."],
  "W": ["#.....#", "#.....#", "#.....#", "#.....#", "#..#..#", "#..#..#", "#.#.#.#", "##...##", "#.....#"],
  "X": ["#.....#", ".#...#.", "..#.#..", "...#...", "...#...", "...#...", "..#.#..", ".#...#.", "#.....#"],
  "Y": ["#.....#", "#.....#", ".#...#.", "..#.#..", "...#...", "...#...", "...#...", "...#...", "...#..."],
  "Z": ["#######", "......#", ".....#.", "....#..", "...#...", "..#....", ".#.....", "#......", "#######"],
};

export function normalizeUiMode(value) {
  return value === "classic" || value === "raster" ? value : null;
}

export function resolveInitialUiMode(search = "", stored = null) {
  const params = new URLSearchParams(search);
  const fromUrl = normalizeUiMode(params.get("ui"));
  if (fromUrl) return fromUrl;
  const fromStorage = normalizeUiMode(stored);
  if (fromStorage) return fromStorage;
  return "classic";
}

export function resolveInitialMotion(stored = null, prefersReduced = false) {
  if (stored === "on") return true;
  if (stored === "off") return false;
  return !prefersReduced;
}

export function layoutGlyphLines(lines, gap = 1) {
  const cells = [];
  let maxCols = 0;
  let rowOffset = 0;

  for (let l = 0; l < lines.length; l++) {
    const str = String(lines[l]).toUpperCase();
    let colOffset = 0;
    for (let i = 0; i < str.length; i++) {
      const glyph = GLYPHS[str[i]] || GLYPHS[" "];
      const w = glyph[0].length;
      for (let r = 0; r < glyph.length; r++) {
        const line = glyph[r];
        for (let c = 0; c < w; c++) {
          if (line[c] === "#") cells.push({c: colOffset + c, r: rowOffset + r});
        }
      }
      colOffset += w + gap;
    }
    const lineWidth = Math.max(0, colOffset - gap);
    if (lineWidth > maxCols) maxCols = lineWidth;
    rowOffset += 11;
  }

  return {
    cols: Math.max(1, maxCols),
    rows: Math.max(9, lines.length * 9 + Math.max(0, lines.length - 1) * 2),
    cells,
  };
}

export function svgBitmapText(text, opts = {}) {
  const cell = opts.cell ?? 3;
  const gap = opts.gap ?? 1;
  const color = opts.color ?? "currentColor";
  const layout = layoutGlyphLines([text], gap);
  const vbW = layout.cols * cell;
  const vbH = layout.rows * cell;

  const byRow = new Map();
  for (const pt of layout.cells) {
    let arr = byRow.get(pt.r);
    if (!arr) {
      arr = [];
      byRow.set(pt.r, arr);
    }
    arr.push(pt.c);
  }

  const rects = [];
  for (const [r, cols] of byRow.entries()) {
    cols.sort((a, b) => a - b);
    let i = 0;
    while (i < cols.length) {
      const start = cols[i];
      let span = 1;
      while (i + span < cols.length && cols[i + span] === start + span) span++;
      rects.push(`<rect x="${start * cell}" y="${r * cell}" width="${span * cell}" height="${cell}"/>`);
      i += span;
    }
  }

  const clsAttr = opts.className ? ` class="${opts.className}"` : "";
  const ariaAttr = opts.ariaLabel
    ? ` role="img" aria-label="${opts.ariaLabel}"`
    : ` aria-hidden="true"`;

  return `<svg${clsAttr} viewBox="0 0 ${vbW} ${vbH}" fill="${color}" shape-rendering="crispEdges"${ariaAttr}>${rects.join("")}</svg>`;
}

export function readThemeStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeThemeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}
