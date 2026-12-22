import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {resolveInitialMotion, resolveInitialUiMode, svgBitmapText} from "../landing-raster.mjs";

test("landing resolveInitialUiMode honors URL override, then storage, then classic default", () => {
  assert.equal(resolveInitialUiMode("", null), "classic");
  assert.equal(resolveInitialUiMode("", "raster"), "raster");
  assert.equal(resolveInitialUiMode("?ui=invalid", "bad"), "classic");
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

test("landing.html uses unified navigation, dual-mode stage, and strict CSP", async () => {
  const html = await readFile(new URL("../landing.html", import.meta.url), "utf8");
  // Unified Route-A navigation
  assert.match(html, /aria-current="page"[^>]*data-i18n="nav_home"/);
  assert.match(html, /href="index\.html"[^>]*data-i18n="nav_clip"/);
  assert.match(html, /data-room-link="create"[^>]*data-i18n="nav_room"/);
  assert.match(html, /href="model-lab\.html"[^>]*data-i18n="nav_lab"/);

  // Dual interactive stage + local video preview + walkthrough
  assert.match(html, /id="tab-clip"/);
  assert.match(html, /id="tab-room"/);
  assert.match(html, /id="local-video-input"/);
  assert.match(html, /id="room-laser-btn"/);
  assert.match(html, /id="walkthrough-video"/);

  // Strict CSP: zero inline style attributes or style tags
  assert.doesNotMatch(html, /\sstyle="/i);
  assert.doesNotMatch(html, /<style[\s>]/i);

  // Clean player-facing copy without internal codename or hint clutter
  assert.doesNotMatch(html, /RASTER\/27/);
  assert.doesNotMatch(html, /悬停微散/);
});
