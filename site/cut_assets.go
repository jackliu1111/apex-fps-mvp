// Package site shares the local analysis pipeline with the standalone room binary.
package site

import "embed"

//go:embed directory-watcher.mjs recording-probe.mjs watch-dir-store.mjs analysis-queue.mjs audio-peaks.mjs browser-analysis.mjs browser-export.mjs packet-copy.mjs candidate-ranges.mjs efficientsed-frontend.mjs export-policy.mjs inference-worker.js lab-display-groups.mjs lab-scores.mjs local-helper-client.mjs media-read-source.mjs model-cache.mjs model-registry.mjs pyramid-cache.mjs stream-audio.js waveform-layers.mjs
//go:embed assets/vendor assets/efficientsed/*.json assets/efficientsed/*.onnx assets/efficientsed/LICENSE THIRD_PARTY_NOTICES.md
var CutAssets embed.FS
