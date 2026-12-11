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
