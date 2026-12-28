# Apex Local Cut verification map

This directory is the maintained source for verifying user-facing behavior of Apex Local Cut. Read this index before driving the app, then follow the matching feature file.

Domain terms follow [`CONTEXT.md`](../../../../CONTEXT.md) (`原录像`, `录像库`, `候选片段`, `选片`, `录像监听目录`, `原片升格`, `输出目录`, `已保存成片`).

## Baseline preconditions

- Launch an isolated local server with `eval "$(.agents/skills/verify-apex-local-cut/scripts/launch.sh --port 8795)"`.
- Run `.agents/skills/verify-apex-local-cut/scripts/doctor.sh --url "${APEX_VERIFY_URL}"` and require `DOCTOR PASS`.
- Use standard media from [`tests/fixtures/CATALOG.md`](../../../../tests/fixtures/CATALOG.md):
  - Default Tier 1: `tests/fixtures/recordings-v1/{A,B,C}.mp4` (60s real Apex gameplay audio + numbered 30fps video).
  - Visual Tier 2: `site/demo-apex-clip.mp4`.
- Never drive a server instance that was not started by this verification run or failed `doctor.sh` hash matching.

## Driving conventions

- Start every recipe from a fresh browser context at `${APEX_VERIFY_URL}/`.
- Prefer stable semantic handles (IDs, `data-*` attributes, ARIA roles/states) over coordinates and tab order.
- Never synthesize throwaway videos (`ffmpeg -f lavfi`, `synthetic-media.mjs`), never call `window.reviewApp.*` setters, and never monkey-patch prototypes or intercept app modules.
- Run cleanup via `.agents/skills/verify-apex-local-cut/scripts/cleanup.sh --run-id "${APEX_VERIFY_RUN_ID}"` after every run (pass or fail). Never delete `${APEX_VERIFY_EVIDENCE_DIR}` during cleanup.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- Store proof artifacts in `${APEX_VERIFY_EVIDENCE_DIR}` (`work/verify-evidence/${APEX_VERIFY_RUN_ID}/`): `doctor.log`, `@e2e-dev/web` `trace.md` + screenshots, or `apex-judge` `verdict.json`.
- For export flows, verify the saved output file on disk (non-empty container readable by media decoder/ffprobe) alongside the UI "saved" status.
- Record the feature ID and entry point used with every artifact.
- Report an unreachable path with the attempted command and unmet precondition. Do not mark a skipped entry point as verified via another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, followed by exactly four H2 sections in this order:

1. `Sub-features` — short IDs with one line per behavior.
2. `How to get to it (user POV)` — every user entry point.
3. `Driving it with <harness>` — starts with `Preconditions:` and uses labeled bullets pairing each user action with an exact command/selector and observable result.
4. `Gotchas` — traps, browser API boundaries, and precondition limits.

## Features

- [Import and analyze recordings](./import-and-analyze.md) covers single/batch manual import, real EfficientSED analysis, and corrupt-file isolation.
- [Review and clip selection](./review-and-clip-selection.md) covers playback, candidate navigation, manual clip creation, keep/exclude decoupling, and undo/redo.
- [Aim Review](./aim-review.md) covers on-demand in-memory aiming analysis, frame stepping, 2.5x magnifier, and manual target picking.
- [Watch folder and auto-intake](./watch-folder-intake.md) covers read-only watch folder binding, auto-offline analysis toggle, and live audio analysis settings.
- [Export and save](./export-and-save.md) covers format selection, batch submission, directory-only streaming export, and saved-clip verification.
