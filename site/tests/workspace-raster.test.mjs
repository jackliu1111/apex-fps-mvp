import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { LANDING_MOTION_KEY, LANDING_UI_KEY } from "../landing-raster.mjs";
import {
  WORKSPACE_MOTION_KEY,
  WORKSPACE_UI_KEY,
  resolveInitialMotion,
  resolveInitialUiMode,
  svgBitmapText,
} from "../workspace-raster.mjs";

test("workspace shares UI mode and motion storage keys with landing page", () => {
  assert.equal(WORKSPACE_UI_KEY, LANDING_UI_KEY);
  assert.equal(WORKSPACE_MOTION_KEY, LANDING_MOTION_KEY);
});

test("workspace resolveInitialUiMode honors URL override, then storage, then classic default", () => {
  assert.equal(resolveInitialUiMode("", null), "classic");
  assert.equal(resolveInitialUiMode("", "raster"), "raster");
  assert.equal(resolveInitialUiMode("?ui=invalid", "bad"), "classic");
  assert.equal(resolveInitialUiMode("?ui=classic", "raster"), "classic");
  assert.equal(resolveInitialUiMode("?ui=raster", "classic"), "raster");
  assert.equal(resolveInitialUiMode("?ui=invalid", "classic"), "classic");
});

test("workspace resolveInitialMotion respects stored override and reduced motion", () => {
  assert.equal(resolveInitialMotion(null, false), true);
  assert.equal(resolveInitialMotion(null, true), false);
  assert.equal(resolveInitialMotion("off", false), false);
  assert.equal(resolveInitialMotion("on", true), true);
});

test("workspace svgBitmapText generates crispEdges LOCAL/CUT header mark", () => {
  const svg = svgBitmapText("LOCAL/CUT", { className: "brand-pixel-logo", ariaLabel: "LOCAL/CUT" });
  assert.match(svg, /^<svg class="brand-pixel-logo" viewBox="0 0 \d+ 27" fill="currentColor" shape-rendering="crispEdges" role="img" aria-label="LOCAL\/CUT">/);
});

test("index.html wires workspace-raster stylesheet, module, mode toggle, pixel logo, and strict CSP", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<html[^>]*data-ui="classic"/);
  assert.match(html, /href="workspace-raster\.css"/);
  assert.match(html, /src="workspace-raster\.mjs"/);
  assert.match(html, /id="workspace-raster-logo"/);
  assert.match(html, /id="ui-mode-toggle"/);
  assert.match(html, /id="raster-motion-toggle"/);

  // Strict CSP: zero inline style attributes or style tags
  assert.doesNotMatch(html, /\sstyle="/i);
  assert.doesNotMatch(html, /<style[\s>]/i);

  // Player-facing markup should not expose internal codenames
  assert.doesNotMatch(html, /RASTER\/27/);
});

test("workspace-raster.css strictly scopes theme overrides under html[data-ui='raster']", async () => {
  const css = await readFile(new URL("../workspace-raster.css", import.meta.url), "utf8");
  assert.match(css, /html\[data-ui="raster"\]/);
  assert.match(css, /--r-ink:\s*#0A0A0A/i);
  assert.match(css, /--r-sodium:\s*#F3ACF0/i);
  assert.match(css, /--r-blue:\s*#2370E8/i);
  assert.match(css, /html:not\(\[data-ui="raster"\]\)\s*\.raster-only/);
});
