# Export and save

Users select kept clips (`选片`), choose an output format (`MP4 (H.264 + AAC)` or `WebM (VP8 + Opus)`), submit an export batch (`导出批次`), pick a local Output Folder (`输出目录`), and receive streamed video files marked saved (`已保存成片`) only after each write stream closes cleanly (ADR 0006).

## Sub-features

- `export-format-and-submit` selects `#export-format` (`mp4` or `webm`) and submits kept clips via `#export` (`Submit Clips for Export`), locking that batch's clip boundaries.
- `export-directory-stream` binds a read-write output directory via `#choose-directory` and streams each clip directly to disk (no memory blob download fallback).
- `export-saved-readback` marks a clip as saved only after stream close and produces a valid, decodable video file on disk matching the requested clip duration and format.
- `export-cancel-preserves-saved` cancels only unfinished clips in a batch while preserving already-saved files.

## How to get to it (user POV)

- In `#review-page`, ensure at least one clip is kept (`#toggle-current-clip[aria-pressed="true"]`), choose `#export-format`, and click `Submit Clips for Export` (`#export`).
- Switch to the Exports view via `Exports` (`#nav-exports`) in the top navigation bar and click `Choose Output Folder` (`#choose-directory`) if no output directory is bound yet.

## Driving it with apex-judge and real-recording export regression

Preconditions:

- `launch.sh` and `doctor.sh` pass at `${APEX_VERIFY_URL}`.
- Desktop Chrome/Edge with WebCodecs (`VideoEncoder`, `AudioEncoder`) and File System Access API support.
- Tier 1 fixtures `tests/fixtures/recordings-v1/{A,B,C}.mp4` verified by `doctor.sh`.

- **Run black-box export & jank verification.** Execute `node "${APEX_JUDGE_BIN:-../apex-judge/bin/apex-judge.mjs}" --url "${APEX_VERIFY_URL}" --media tests/fixtures/recordings-v1 --suite all` and inspect `verdict.json` for export pass status.
- **Run real-recording export readback.** Execute `REVIEW_URL="${APEX_VERIFY_URL}" CHROME_EXECUTABLE="<path-to-chrome-or-edge>" npm run test:real` to verify real WebCodecs encoding and container readback of exported clips.
- **Verify disk side effects (interactive/native runs).** When exporting to a real local folder, inspect the written `.mp4` / `.webm` file with `ffprobe -v error -show_entries format=duration:stream=codec_name,width,height -of json <exported-file>` and confirm non-zero duration and expected codecs (`h264`+`aac` for MP4, `vp8`+`opus` for WebM).
- **Proof.** Save `verdict.json` (or `ffprobe` JSON output + `#exports-section` screenshot) into `${APEX_VERIFY_EVIDENCE_DIR}/export-and-save/`.

## Gotchas

- Per ADR 0006, export is directory-only — there is no `<a download>` or memory-blob fallback. A UI status alone is insufficient proof; verify the written file container is readable after stream close.
- Exporting re-encodes at the source video's native resolution and frame timing; if the browser's WebCodecs encoder does not support the source codec/dimensions, the app intentionally surfaces an error rather than silently downscaling.
- Refreshing or closing the tab clears in-memory export batches and directory handles; already-saved files on disk remain intact.
