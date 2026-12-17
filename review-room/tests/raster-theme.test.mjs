import assert from "node:assert/strict";
import {test} from "node:test";
import {layoutGlyphLines, svgBitmapText} from "../web/kinetic.mjs";
import {normalizeUiMode, resolveInitialMotion, resolveInitialUiMode} from "../web/raster-theme.mjs";

test("resolveInitialUiMode honors URL override, then storage, then defaults to raster", () => {
  assert.equal(resolveInitialUiMode("", null), "raster");
  assert.equal(resolveInitialUiMode("", "classic"), "classic");
  assert.equal(resolveInitialUiMode("", "raster"), "raster");
  assert.equal(resolveInitialUiMode("", "unknown"), "raster");
  assert.equal(resolveInitialUiMode("?ui=classic", "raster"), "classic");
  assert.equal(resolveInitialUiMode("?ui=raster", "classic"), "raster");
  assert.equal(resolveInitialUiMode("?room=abc&ui=classic", null), "classic");
  assert.equal(resolveInitialUiMode("?ui=invalid", "classic"), "classic");
  assert.equal(normalizeUiMode("raster"), "raster");
  assert.equal(normalizeUiMode("classic"), "classic");
  assert.equal(normalizeUiMode("other"), null);
});

test("resolveInitialMotion honors saved override before prefers-reduced-motion", () => {
  assert.equal(resolveInitialMotion(null, false), true);
  assert.equal(resolveInitialMotion(null, true), false);
  assert.equal(resolveInitialMotion("off", false), false);
  assert.equal(resolveInitialMotion("on", true), true);
});

test("svgBitmapText merges horizontal runs and renders crispEdges SVG", () => {
  const layout = layoutGlyphLines(["60FPS"]);
  assert.ok(layout.cols > 20);
  assert.equal(layout.rows, 9);
  assert.ok(layout.cells.length > 40);

  const svg = svgBitmapText("REVIEW/ROOM", {className: "brand-pixel-logo", ariaLabel: "REVIEW/ROOM"});
  assert.match(svg, /^<svg class="brand-pixel-logo" viewBox="0 0 \d+ 27" fill="currentColor" shape-rendering="crispEdges" role="img" aria-label="REVIEW\/ROOM">/);
  assert.match(svg, /<rect x="\d+" y="\d+" width="\d+" height="3"\/>/);
});
