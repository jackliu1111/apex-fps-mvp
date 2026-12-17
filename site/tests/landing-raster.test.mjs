import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {resolveInitialMotion, resolveInitialUiMode, svgBitmapText} from "../landing-raster.mjs";

test("landing resolveInitialUiMode honors URL override, then storage, then raster default", () => {
  assert.equal(resolveInitialUiMode("", null), "raster");
  assert.equal(resolveInitialUiMode("", "classic"), "classic");
  assert.equal(resolveInitialUiMode("?ui=classic", "raster"), "classic");
  assert.equal(resolveInitialUiMode("?ui=raster", "classic"), "raster");
  assert.equal(resolveInitialUiMode("?ui=bad", "classic"), "classic");
});

test("landing resolveInitialMotion respects stored override and reduced motion", () => {
  assert.equal(resolveInitialMotion(null, false), true);
  assert.equal(resolveInitialMotion(null, true), false);
  assert.equal(resolveInitialMotion("off", false), false);
  assert.equal(resolveInitialMotion("on", true), true);
});

test("landing svgBitmapText generates crispEdges SVG for pixel headers", () => {
  const svg = svgBitmapText("LOCAL/CUT", {className: "brand-pixel-logo", ariaLabel: "LOCAL/CUT"});
  assert.match(svg, /^<svg class="brand-pixel-logo" viewBox="0 0 \d+ 27" fill="currentColor" shape-rendering="crispEdges" role="img" aria-label="LOCAL\/CUT">/);
});

test("landing.html wires raster stylesheet, module, mode toggle, and pixel mounts", async () => {
  const html = await readFile(new URL("../landing.html", import.meta.url), "utf8");
  assert.match(html, /href="landing-raster\.css"/);
  assert.match(html, /src="landing-raster\.mjs"/);
  assert.match(html, /id="ui-mode-toggle"/);
  assert.match(html, /id="raster-motion-toggle"/);
  assert.match(html, /id="landing-hero-canvas"/);
  assert.match(html, /id="trail-canvas"/);
});
