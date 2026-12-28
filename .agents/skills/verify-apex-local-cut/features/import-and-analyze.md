# Import and analyze recordings

Users import one or more local gameplay recordings into the Recording Library (`录像库`) so the browser runs EfficientSED audio analysis locally and marks each recording ready (`已就绪`) with gunshot candidate intervals (`枪声候选片段`), while isolating corrupt or unsupported files without disrupting valid recordings.

## Sub-features

- `import-batch` imports multiple MP4/MKV/WebM/MOV files together and queues each independently.
- `import-analyze` runs real in-browser EfficientSED audio analysis until each valid recording reaches `data-status="ready"` (`data-phase="complete"`).
- `import-corrupt-isolation` marks an unreadable file as `data-phase="failed"` while preserving existing ready recordings and deduplicating re-imported valid files.

## How to get to it (user POV)

- Click `Import Videos` (`#import-files`) in the left Recording Library topbar.
- Click `Choose Video Files` (`#welcome-import-btn`) on the empty-state welcome card.
- Drag and drop local video files onto the workspace (`#drop-zone` / `#workspace-drop-overlay`).

## Driving it with @e2e-dev/web

Preconditions:

- `launch.sh` and `doctor.sh` pass at `${APEX_VERIFY_URL}`.
- Tier 1 fixtures `tests/fixtures/recordings-v1/{A,B,C}.mp4` pass `SHA256SUMS`.

- **Run the batch import journey.** Execute `APP_URL="${APEX_VERIFY_URL}" npx e2e run tests/batch-import.e2e.ts`. The harness opens `/`, waits for `#import-files` to be enabled, and submits `A.mp4`, `B.mp4`, and `C.mp4` via `#files`.
- **Observe library readiness.** All 3 rows appear in `#queue .file` and each `.library-status-badge` transitions to `data-status="ready"` and `data-phase="complete"` using real EfficientSED inference.
- **Verify corrupt-file isolation.** The test submits a duplicate `A.mp4` alongside a corrupt `invalid.mp4`. `#queue .file:has-text("invalid.mp4") .library-status-badge` transitions to `data-phase="failed"`, `#queue .file` has 4 rows, `#queue .library-status-badge[data-status="ready"]` stays 3, and `#queue [data-phase="identifying"]` is 0.
- **Proof.** Copy `.e2e/results/batch-import-*/trace.md` (and any screenshots) plus `doctor.log` into `${APEX_VERIFY_EVIDENCE_DIR}/import-and-analyze/`.

## Gotchas

- Failed rows include the error reason in their `title` attribute (`"invalid.mp4 · HH:MM · Failed · ..."`). Match failed rows with `#queue .file:has-text("invalid.mp4")` rather than exact `[title="invalid.mp4"]`.
- `e2e.config.ts` sets `reuseExisting: true`; always run `doctor.sh` against `${APEX_VERIFY_URL}` before running `npx e2e run` so you do not accidentally drive a stale server on the same port.
- Never replace `recordings-v1` with `synthetic-media.mjs` — synthetic audio does not represent real Apex gunshot detection.
