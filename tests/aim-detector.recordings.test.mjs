// Run with node --test tests/aim-detector.recordings.test.mjs (requires ffmpeg).
// Set APEX_AIM_RANGE_RECORDING to the catalogued 2026-10-11 08-43-38.mkv
// recording to include the locally licensed firing-range positive control.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as ort from '../site/assets/vendor/ort.wasm.min.mjs';
import {
  computeBoxIoU, computeCenterCropSpec, decodeYoloDetections, rgbaToNchwFloat32,
} from '../site/aim-detector-postprocess.mjs';

const modelDir = new URL('../site/assets/aim-detector/', import.meta.url);
const config = JSON.parse(await readFile(new URL('model.json', modelDir), 'utf8'));
let session;

before(async () => {
  ort.env.wasm.wasmPaths = new URL('../site/assets/vendor/', import.meta.url).href;
  ort.env.wasm.numThreads = 1;
  session = await ort.InferenceSession.create(await readFile(new URL(config.modelFile, modelDir)), {
    executionProviders: ['wasm'],
  });
});
after(async () => { await session?.release(); });

async function detectFrame(path, seconds, width, height) {
  const size = config.inputSize;
  const spec = computeCenterCropSpec(width, height, size);
  const filters = [
    `scale=${width}:${height}:flags=bilinear`,
    `crop=${spec.cropW}:${spec.cropH}:${spec.cropX}:${spec.cropY}`,
    `pad=${size}:${size}:${spec.dstX}:${spec.dstY}:color=0x727272`,
  ];
  const rgba = execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-ss', String(seconds), '-i', path, '-map', '0:v:0',
    '-frames:v', '1', '-vf', filters.join(','), '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1',
  ], { maxBuffer: size * size * 4 + 65536 });
  assert.equal(rgba.length, size * size * 4, `one decoded frame at ${seconds}s`);
  const input = new ort.Tensor('float32', rgbaToNchwFloat32(rgba, size), [1, 3, size, size]);
  try {
    const result = await session.run({ [config.inputName]: input });
    const output = result[config.outputName];
    try {
      return decodeYoloDetections(output.data, output.dims, { ...config, cropSpec: spec });
    } finally {
      output.dispose();
    }
  } finally {
    input.dispose();
  }
}

test('detector finds no enemy on numbered footage and in the demo loot bin', async () => {
  const samples = [
    ['./fixtures/recordings-v1/B.mp4', 4, 320, 180],
    ['../site/demo-apex-clip.mp4', 9.5, 960, 540],
  ];
  for (const [file, seconds, width, height] of samples) {
    const path = fileURLToPath(new URL(file, import.meta.url));
    const detections = await detectFrame(path, seconds, width, height);
    assert.deepEqual(detections.filter(box => box.label === 'enemy'), [], `${file} at ${seconds}s`);
  }
});

const rangeRecording = process.env.APEX_AIM_RANGE_RECORDING;
test('detector localizes the firing-range dummy below the damage counter at 05:52.667', {
  skip: rangeRecording ? false : 'Set APEX_AIM_RANGE_RECORDING to the catalogued firing-range recording',
}, async () => {
  // Hand-marked visible body on the 1280×720 frame, excluding the damage number and sights.
  const body = { x: 615, y: 334, w: 43, h: 65 };
  const detections = await detectFrame(rangeRecording, 352.667, 1280, 720);
  assert.ok(detections.some(box => box.label === 'enemy' && computeBoxIoU(box, body) >= 0.4),
    `expected an enemy box overlapping the dummy, got ${JSON.stringify(detections)}`);
});
