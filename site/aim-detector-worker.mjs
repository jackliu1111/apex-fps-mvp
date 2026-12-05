import * as ort from '/assets/vendor/ort.wasm.min.mjs';
import { loadCachedModel } from './model-cache.mjs';
import {
  DEFAULT_DETECTOR_INPUT_SIZE,
  DEFAULT_DETECTOR_LABELS,
  decodeYoloDetections,
  rgbaToNchwFloat32,
} from './aim-detector-postprocess.mjs';

const MANIFEST_URL = new URL('./assets/aim-detector/model.json', import.meta.url).href;

ort.env.wasm.wasmPaths = new URL('./assets/vendor/', import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.min(4, Math.max(1, navigator.hardwareConcurrency || 2))
  : 1;

let session = null;
let manifest = null;
let initPromise = null;

async function downloadBytes(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} loading ${url}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

async function ensureInitialized() {
  if (session && manifest) return { session, manifest };
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const res = await fetch(MANIFEST_URL);
    if (!res.ok) {
      throw new Error(`Aim detector manifest unavailable (HTTP ${res.status})`);
    }
    const parsed = await res.json();
    const modelFile = parsed?.modelFile || 'apex-v8n-640-int8.onnx';
    const onnxUrl = new URL(modelFile, MANIFEST_URL).href;

    const bytes = await loadCachedModel({
      url: onnxUrl,
      manifest: parsed,
      download: downloadBytes,
    });

    const created = await ort.InferenceSession.create(bytes, {
      executionProviders: ['wasm'],
    });

    manifest = parsed;
    session = created;
    return { session, manifest };
  })();

  try {
    return await initPromise;
  } catch (err) {
    initPromise = null;
    throw err;
  }
}

self.onmessage = async ({ data }) => {
  if (!data || typeof data !== 'object') return;
  const { type, id } = data;

  if (type === 'dispose') {
    const old = session;
    session = null;
    manifest = null;
    initPromise = null;
    try { await old?.release?.(); } catch {}
    self.postMessage({ type: 'disposed', id });
    return;
  }

  if (type === 'init') {
    try {
      const { manifest: loaded } = await ensureInitialized();
      self.postMessage({
        type: 'ready',
        id,
        manifest: {
          inputSize: loaded.inputSize || DEFAULT_DETECTOR_INPUT_SIZE,
          labels: loaded.labels || DEFAULT_DETECTOR_LABELS,
          confThreshold: loaded.confThreshold ?? 0.20,
          iouThreshold: loaded.iouThreshold ?? 0.45,
          threads: ort.env.wasm.numThreads,
        },
      });
    } catch (error) {
      self.postMessage({ type: 'error', id, message: error?.message || String(error) });
    }
    return;
  }

  if (type === 'detect') {
    try {
      const { session: sess, manifest: cfg } = await ensureInitialized();
      const inputSize = data.inputSize || cfg.inputSize || DEFAULT_DETECTOR_INPUT_SIZE;
      const rgba = new Uint8Array(data.rgbaBuffer);
      const nchw = rgbaToNchwFloat32(rgba, inputSize);
      const inputName = cfg.inputName || sess.inputNames[0] || 'images';
      const outputName = cfg.outputName || sess.outputNames[0] || 'output0';

      const inputTensor = new ort.Tensor('float32', nchw, [1, 3, inputSize, inputSize]);
      let outputs;
      const t0 = performance.now();
      try {
        outputs = await sess.run({ [inputName]: inputTensor });
      } finally {
        inputTensor.dispose();
      }
      const inferMs = performance.now() - t0;

      const outTensor = outputs?.[outputName];
      if (!outTensor) {
        throw new Error(`Missing output tensor ${outputName}`);
      }
      const dims = Array.from(outTensor.dims || []);
      const detections = decodeYoloDetections(outTensor.data, dims, {
        cropSpec: data.cropSpec,
        labels: cfg.labels || DEFAULT_DETECTOR_LABELS,
        confThreshold: data.confThreshold ?? cfg.confThreshold ?? 0.20,
        iouThreshold: data.iouThreshold ?? cfg.iouThreshold ?? 0.45,
      });
      outTensor.dispose();

      self.postMessage({
        type: 'result',
        id,
        detections,
        inferMs: Number(inferMs.toFixed(1)),
      });
    } catch (error) {
      self.postMessage({ type: 'error', id, message: error?.message || String(error) });
    }
  }
};
