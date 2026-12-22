import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {layoutGlyphLines, svgBitmapText} from "../web/kinetic.mjs";
import {normalizeUiMode, resolveInitialMotion, resolveInitialUiMode} from "../web/raster-theme.mjs";

test("resolveInitialUiMode honors URL override, then storage, then defaults to classic", () => {
  assert.equal(resolveInitialUiMode("", null), "classic");
  assert.equal(resolveInitialUiMode("", "classic"), "classic");
  assert.equal(resolveInitialUiMode("", "raster"), "raster");
  assert.equal(resolveInitialUiMode("", "unknown"), "classic");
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
  const layout = layoutGlyphLines(["LOCAL/CUT"]);
  assert.ok(layout.cols > 20);
  assert.equal(layout.rows, 9);
  assert.ok(layout.cells.length > 40);

  const svg = svgBitmapText("LOCAL/CUT", {className: "brand-pixel-logo", ariaLabel: "LOCAL/CUT"});
  assert.match(svg, /^<svg class="brand-pixel-logo" viewBox="0 0 \d+ 27" fill="currentColor" shape-rendering="crispEdges" role="img" aria-label="LOCAL\/CUT">/);
  assert.match(svg, /<rect x="\d+" y="\d+" width="\d+" height="3"\/>/);
});

test("review-room index.html uses unified Route-A topbar and slimmed #entry without marketing blocks", () => {
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");

  // Unified Route-A topbar
  assert.match(html, /id="topbarNav"/);
  assert.match(html, /id="portal"[^>]*href="https:\/\/www\.fpslocalcut\.top\/landing\.html"[^>]*>主页<\/a>/);
  assert.match(html, /id="back"[^>]*href="https:\/\/www\.fpslocalcut\.top\/"[^>]*>本地选片<\/a>/);
  assert.match(html, /class="nav-link section-name"[^>]*aria-current="page">联机复盘<\/span>/);
  assert.match(html, /id="crew"/);
  assert.match(html, /id="uiModeToggle"/);
  assert.match(html, /id="rasterMotionToggle"/);

  // Slimmed #entry without redundant marketing wall or particle hero
  assert.doesNotMatch(html, /id="hero-canvas"/);
  assert.doesNotMatch(html, /class="[^"]*raster-entry-header/);
  assert.doesNotMatch(html, /class="[^"]*entry-tracks-section/);
  assert.doesNotMatch(html, /id="kpi(Fps|Rates|P2p|Zero)"/);
});
