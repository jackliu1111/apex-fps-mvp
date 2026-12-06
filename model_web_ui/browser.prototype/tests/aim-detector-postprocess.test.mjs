import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  classAwareNms,
  computeBoxIoU,
  computeCenterCropSpec,
  createDetailCrop,
  decodeYoloDetections,
  rgbaToNchwFloat32,
} from '../../../site/aim-detector-postprocess.mjs';

test('computeCenterCropSpec extracts 1:1 native center crop on 1280x720 and pads smaller frames', () => {
  const hd = computeCenterCropSpec(1280, 720, 640);
  assert.equal(hd.cropX, 320);
  assert.equal(hd.cropY, 40);
  assert.equal(hd.cropW, 640);
  assert.equal(hd.cropH, 640);
  assert.equal(hd.dstX, 0);
  assert.equal(hd.dstY, 0);
  assert.equal(hd.scaleX, 1);
  assert.equal(hd.scaleY, 1);

  const small = computeCenterCropSpec(640, 360, 640);
  assert.equal(small.cropX, 0);
  assert.equal(small.cropY, 0);
  assert.equal(small.cropW, 640);
  assert.equal(small.cropH, 360);
  assert.equal(small.dstX, 0);
  assert.equal(small.dstY, 140);
});

test('detail pass preserves the center of a padded, off-center game viewport', () => {
  const spec = computeCenterCropSpec(100, 80, 32, { left: 6, right: 66, top: 12, bottom: 36 });
  const input = new Uint8ClampedArray(32 * 32 * 4);
  input[(8 * 32 + 8) * 4] = 201;
  const { rgba, cropSpec } = createDetailCrop(input, spec);
  assert.equal(rgba[0], 201);
  assert.equal(rgba[(32 + 1) * 4], 201);
  assert.equal(rgba[2 * 4], 0);
  const [box] = decodeYoloDetections(new Float32Array([16, 16, 8, 16, 0.9, 0]), [1, 6, 1], { cropSpec });
  assert.deepEqual([box.x, box.y, box.w, box.h], [34, 20, 4, 8]);
});

test('rgbaToNchwFloat32 packs planar normalized RGB channels', () => {
  // 2x2 RGBA: pixel0=(255,0,0), pixel1=(0,255,0), pixel2=(0,0,255), pixel3=(255,127,0)
  const rgba = new Uint8ClampedArray([
    255, 0, 0, 255,
    0, 255, 0, 255,
    0, 0, 255, 255,
    255, 127, 0, 255,
  ]);
  const nchw = rgbaToNchwFloat32(rgba, 2);
  assert.equal(nchw.length, 12);
  // R plane
  assert.ok(Math.abs(nchw[0] - 1) < 1e-6);
  assert.ok(Math.abs(nchw[1] - 0) < 1e-6);
  assert.ok(Math.abs(nchw[3] - 1) < 1e-6);
  // G plane
  assert.ok(Math.abs(nchw[5] - 1) < 1e-6);
  assert.ok(Math.abs(nchw[7] - 127 / 255) < 1e-5);
  // B plane
  assert.ok(Math.abs(nchw[10] - 1) < 1e-6);
});

test('classAwareNms suppresses overlapping same-class boxes while preserving distinct classes', () => {
  const boxes = [
    { x: 100, y: 100, w: 40, h: 80, score: 0.9, label: 'enemy' },
    { x: 104, y: 102, w: 40, h: 80, score: 0.7, label: 'enemy' }, // high IoU same class -> suppressed
    { x: 102, y: 101, w: 40, h: 80, score: 0.8, label: 'mate' },  // different class -> kept for engine fusion
    { x: 300, y: 200, w: 30, h: 60, score: 0.6, label: 'enemy' }, // separate box -> kept
  ];
  assert.ok(computeBoxIoU(boxes[0], boxes[1]) > 0.7);
  const kept = classAwareNms(boxes, 0.45);
  assert.equal(kept.length, 3);
  assert.deepEqual(kept.map((b) => [b.label, b.score]), [
    ['enemy', 0.9],
    ['mate', 0.8],
    ['enemy', 0.6],
  ]);
});

test('decodeYoloDetections maps [1, 6, N] crop boxes accurately back to 1280x720 pixels', () => {
  const cropSpec = computeCenterCropSpec(1280, 720, 640);
  const N = 4;
  // Channel-first [1, 6, 4]: rows are [cx, cy, w, h, enemyScore, mateScore]
  const out = new Float32Array(6 * N);
  const setBox = (i, cx, cy, w, h, sEnemy, sMate) => {
    out[0 * N + i] = cx;
    out[1 * N + i] = cy;
    out[2 * N + i] = w;
    out[3 * N + i] = h;
    out[4 * N + i] = sEnemy;
    out[5 * N + i] = sMate;
  };
  // Box 0: enemy at crop center (320, 320), size 40x80 => full frame x=620, y=320, w=40, h=80
  setBox(0, 320, 320, 40, 80, 0.88, 0.02);
  // Box 1: duplicate enemy overlapping Box 0 -> suppressed by NMS
  setBox(1, 322, 321, 40, 80, 0.55, 0.01);
  // Box 2: low confidence below 0.20 -> filtered
  setBox(2, 100, 100, 30, 60, 0.12, 0.05);
  // Box 3: teammate at (100, 200), size 50x100 => full frame x=395, y=190, w=50, h=100
  setBox(3, 100, 200, 50, 100, 0.05, 0.76);

  const dets = decodeYoloDetections(out, [1, 6, N], { cropSpec, confThreshold: 0.20, iouThreshold: 0.45 });
  assert.equal(dets.length, 2);
  assert.equal(dets[0].label, 'enemy');
  assert.equal(dets[0].x, 620);
  assert.equal(dets[0].y, 320);
  assert.equal(dets[0].w, 40);
  assert.equal(dets[0].h, 80);

  assert.equal(dets[1].label, 'mate');
  assert.equal(dets[1].x, 395);
  assert.equal(dets[1].y, 190);
  assert.equal(dets[1].w, 50);
  assert.equal(dets[1].h, 100);
});

test('bundled aim-detector model.json matches apex-v8n-640-int8.onnx sha256 and bytes', () => {
  const dir = path.resolve('site/assets/aim-detector');
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'model.json'), 'utf8'));
  const onnxPath = path.join(dir, manifest.modelFile);
  const bytes = fs.readFileSync(onnxPath);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  assert.equal(bytes.byteLength, manifest.bytes);
  assert.equal(sha, manifest.sha256);
  assert.equal(manifest.inputSize, 640);
  assert.deepEqual(manifest.labels, ['enemy', 'mate']);
});
