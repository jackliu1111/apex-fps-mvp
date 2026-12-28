---
name: verify-apex-local-cut
description: "Drive and verify the Apex Local Cut pure-browser video clipping workspace (web UI at site/ served via serve.py) the way a user does. Use whenever proving UI features, audio analysis, clip review, Aim Review, watch-folder intake, or directory export behavior with real recordings and durable evidence."
---

# Verify Apex Local Cut

Apex Local Cut is a local-first, pure-browser web application (`site/index.html`, `site/app.js`) that runs WebCodecs video decoding/encoding and ONNX Runtime WASM inference (`EfficientSED` for gunshot candidate detection, optional YOLO `aim-detector` for Aim Review) entirely in the browser. There is no backend upload or inference server — only a static HTTP server (`model_web_ui/browser.prototype/serve.py`) that serves `site/`.

Secondary surfaces:
- Fast logic unit tests (`npm run test:unit`, Node `node:test`, zero browser) for pure state-machine and post-processing logic.
- External black-box UI & frontend jank judge (`${APEX_JUDGE_BIN:-../apex-judge/bin/apex-judge.mjs}`, treat as read-only black box when installed).

Read [`features/README.md`](features/README.md) before driving any feature.

## Isolation

Multiple verification runs can run side by side by choosing distinct `--port` and `--run-id` values (the default verification port is `8795` to avoid colliding with a developer's `npm run serve` preview on `8793`).
- Browser workspace state is in-memory only per browser context (no session persistence across refreshes).
- Static model assets (`Cache Storage`) are read-only and content-addressed by SHA-256.
- Never share a running server port across concurrent verification runs; `scripts/launch.sh` refuses to start if the target port is already bound.

## Launch

Start an isolated static server from this checkout and wait until `/index.html`, `/assets/efficientsed/model.json`, and `/app.js` all return HTTP 200:

```bash
eval "$(.agents/skills/verify-apex-local-cut/scripts/launch.sh --port 8795)"
```

This exports:
- `APEX_VERIFY_RUN_ID` — unique ID for this run
- `APEX_VERIFY_PORT` — bound loopback port (default `8795`)
- `APEX_VERIFY_URL` — `http://127.0.0.1:${APEX_VERIFY_PORT}`
- `APEX_VERIFY_PID` — exact PID of `serve.py` (also saved in `/tmp/apex-verify-${APEX_VERIFY_RUN_ID}/server.pid`)
- `APEX_VERIFY_EVIDENCE_DIR` — `work/verify-evidence/${APEX_VERIFY_RUN_ID}` (gitignored, survives cleanup)

Teardown is handled exclusively by `scripts/cleanup.sh --run-id "$APEX_VERIFY_RUN_ID"`.

## Doctor

Run this read-only check before driving any feature, or whenever anything looks off:

```bash
.agents/skills/verify-apex-local-cut/scripts/doctor.sh --url "${APEX_VERIFY_URL}"
```

Doctor verifies:
1. Required runtime and EfficientSED model assets exist under `site/assets/` (`vendor/mediabunny.mjs`, `vendor/ort.wasm.min.mjs`, `vendor/ort-wasm-simd-threaded.{mjs,wasm}`, `efficientsed/{model.json,fmn10-tf256.onnx,frontend.json}`).
2. Reports whether optional Aim Review detector assets (`site/assets/aim-detector/`) are present.
3. Verifies Tier 1 standard test media integrity (`tests/fixtures/recordings-v1/SHA256SUMS`).
4. Confirms HTTP 200 for `/`, `/assets/efficientsed/model.json`, and `/app.js`.
5. Compares SHA-256 hashes of served `/index.html` and `/app.js` against this checkout's `site/index.html` and `site/app.js` to prove the port serves THIS checkout (never a stale branch or other directory).

## Drive

Drive the app through real UI controls and standard test media (`tests/fixtures/CATALOG.md`, default `tests/fixtures/recordings-v1/{A,B,C}.mp4`). Never synthesize throwaway videos (`ffmpeg -f lavfi`, `synthetic-media.mjs`), never mutate `window.reviewApp.*`, and never monkey-patch prototypes (`Input.prototype.*`, `window.fetch`).

Two sanctioned browser harnesses:

1. **Repo E2E harness (`@e2e-dev/web`)** — runs specs in `tests/*.e2e.ts` against the launched URL (`e2e.config.ts` sets `reuseExisting: true`, so it drives the already-verified server at `APP_URL`):
   ```bash
   APP_URL="${APEX_VERIFY_URL}" npx e2e run tests/batch-import.e2e.ts
   APP_URL="${APEX_VERIFY_URL}" npx e2e run tests/aim-review.e2e.ts
   ```
2. **External black-box judge (`apex-judge`)** — full UI + frontend jank/performance acceptance (set `APEX_JUDGE_BIN` if installed outside `../apex-judge`, and treat it as a read-only black box):
   ```bash
   # Quick smoke check
   node "${APEX_JUDGE_BIN:-../apex-judge/bin/apex-judge.mjs}" \
     --url "${APEX_VERIFY_URL}" \
     --media tests/fixtures/recordings-v1/B.mp4 \
     --suite smoke

   # Full UI + jank suite
   node "${APEX_JUDGE_BIN:-../apex-judge/bin/apex-judge.mjs}" \
     --url "${APEX_VERIFY_URL}" \
     --media tests/fixtures/recordings-v1 \
     --suite all
   ```

Stable UI handles in `site/index.html`:
- Import & library: `#import-files`, `#files` (file input), `#queue`, `#queue .file`, `.library-status-badge[data-status][data-phase]`, `#queue-count`
- Playback & timeline: `#play-pause[data-playing]`, `#play-selection`, `#playback-time`, `#overview`, `#player-overview-bar`, `#player-overview-markers span`, `#overview-markers [data-clip-id]`, `#prev-candidate`, `#next-candidate`, `#source-fit`
- Selection & edits: `#selection-readout`, `#toggle-current-clip[aria-pressed]`, `#quick-manual`, `#undo-selection`, `#redo-selection`, `#timeline-more-menu`, `#exclude-selection`, `#show-excluded`
- Aim Review: `#aim-review-btn[aria-expanded]`, `#aim-review-modal[data-size]`, `[data-aim-workspace]`, `[data-aim-stage-canvas]`, `[data-aim-scrub]`, `[data-aim-next]`, `[data-aim-prev]`, `[data-aim-mode]`, `[data-aim-pick]`, `[data-aim-close]`
- Watch folder: `#sidebar-watch-btn`, `#sidebar-intake-settings-btn`, `#sidebar-intake-popover`, `#sidebar-auto-analyze`, `#sidebar-live-toggle`
- Export: `#export-format`, `#export`, `#nav-exports`, `#choose-directory`, `#output-directory`, `#export-batches`

## Evidence

Store all durable proof artifacts under `${APEX_VERIFY_EVIDENCE_DIR}` (`work/verify-evidence/${APEX_VERIFY_RUN_ID}/`):
- Save the `doctor.sh` output (`doctor.log`).
- Copy relevant `.e2e/results/<spec>/trace.md` and screenshots, or `apex-judge` `verdict.json` + failure screenshots/traces, into `${APEX_VERIFY_EVIDENCE_DIR}/`.
- Record which feature ID and entry point were exercised.

Proof standards:
- Exercise the real user path end-to-end; never call internal setters (`window.reviewApp.*`) or test-only endpoints.
- Capture both the user action and the resulting state (traces, ARIA snapshots, or before/after screenshots), not only a final screen.
- For export verification, confirm the actual saved video file on disk (write stream closed cleanly and media container readable), not just a UI badge.
- Never weaken a journey or silently skip an unmet precondition; report the missing precondition and record it under the feature's `Gotchas`.

## Cleanup

Always run cleanup after both passing and failing runs:

```bash
.agents/skills/verify-apex-local-cut/scripts/cleanup.sh --run-id "${APEX_VERIFY_RUN_ID}"
```

Cleanup:
- Stops ONLY the exact PID recorded in `/tmp/apex-verify-${APEX_VERIFY_RUN_ID}/server.pid` (never kills by process name).
- Removes `/tmp/apex-verify-${APEX_VERIFY_RUN_ID}/`.
- Preserves `${APEX_VERIFY_EVIDENCE_DIR}` (`work/verify-evidence/${APEX_VERIFY_RUN_ID}/`) and confirms its files still exist.

## Helpers

All helpers are executable scripts under `.agents/skills/verify-apex-local-cut/scripts/`:
- `scripts/launch.sh [--port 8795] [--run-id <id>]` — starts isolated `serve.py`, waits for HTTP 200 readiness, prints `APEX_VERIFY_*` exports.
- `scripts/doctor.sh [--url <url>]` — read-only check of assets, Tier 1 fixture SHA-256 sums, HTTP readiness, and checkout file hash match.
- `scripts/cleanup.sh --run-id <id>` — stops only the run's server PID, deletes `/tmp/apex-verify-<id>`, and verifies evidence survival.
