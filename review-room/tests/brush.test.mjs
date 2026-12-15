import assert from "node:assert/strict";
import {test} from "node:test";
import {videoContentRect, normalizePoint, projectPoint} from "../web/brush-geometry.mjs";

test("a point on 16:9 video aligns on a 21:9 display and ignores horizontal black bars", () => {
  const regular = videoContentRect({left: 14, top: 20, width: 1600, height: 900}, 1920, 1080);
  const widescreen = videoContentRect({left: 34, top: 31, width: 2100, height: 900}, 1920, 1080);
  assert.deepEqual(regular, {left: 14, top: 20, width: 1600, height: 900});
  assert.deepEqual(widescreen, {left: 284, top: 31, width: 1600, height: 900});
  assert.equal(normalizePoint(widescreen, 90, 430), null);
  const point = normalizePoint(regular, 414, 695);
  assert.deepEqual(point, {x: 0.25, y: 0.75});
  assert.deepEqual(projectPoint(widescreen, point), {x: 684, y: 706});
});

test("vertical bars and resized or detached players use the actual displayed video rectangle", () => {
  const box = {left: 40, top: 15, width: 1050, height: 650};
  const letterbox = videoContentRect(box, 2100, 900);
  assert.deepEqual(letterbox, {left: 40, top: 115, width: 1050, height: 450});
  assert.equal(normalizePoint(letterbox, 100, 100), null);
  assert.deepEqual(normalizePoint(letterbox, 1300, 70, true), {x: 1, y: 0});
  const point = normalizePoint(letterbox, 565, 340);
  const resized = videoContentRect({left: 80, top: 50, width: 700, height: 400}, 2100, 900);
  assert.deepEqual(projectPoint(resized, point), {x: 430, y: 250});
  assert.equal(videoContentRect({...box, width: 0}, 2100, 900), null);
  assert.equal(videoContentRect(box, 0, 0), null);
});

test("full-viewport 16:9 stages at standard and high-DPI CSS sizes align 1080p and 4K coordinates cleanly", () => {
  const full1080At150 = videoContentRect({left: 0, top: 0, width: 1280, height: 720}, 1920, 1080);
  const full4kAt200 = videoContentRect({left: 0, top: 0, width: 1920, height: 1080}, 3840, 2160);
  const retina16x10 = videoContentRect({left: 0, top: 0, width: 1440, height: 900}, 1920, 1080);
  assert.deepEqual(full1080At150, {left: 0, top: 0, width: 1280, height: 720});
  assert.deepEqual(full4kAt200, {left: 0, top: 0, width: 1920, height: 1080});
  assert.deepEqual(retina16x10, {left: 0, top: 45, width: 1440, height: 810});
  assert.equal(normalizePoint(retina16x10, 720, 20), null);
  const point = normalizePoint(full1080At150, 320, 540);
  assert.deepEqual(point, {x: 0.25, y: 0.75});
  assert.deepEqual(projectPoint(retina16x10, point), {x: 360, y: 652.5});
});
