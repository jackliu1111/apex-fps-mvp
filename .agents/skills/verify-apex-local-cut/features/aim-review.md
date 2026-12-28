# Aim Review

Aim Review opens a floating in-memory analysis window (`#aim-review-modal`) for the currently selected clip, decoding frames locally to show frame-by-frame replay, a 2.5x magnifier, relative aim trajectory (3D over time / 2D target), and optional manual target picking without saving anything to disk.

## Sub-features

- `aim-open-close` opens `#aim-review-modal` from `#aim-review-btn`, toggles compact/expanded size (`[data-aim-expand]`), and closes cleanly via `Esc` or `[data-aim-close]`.
- `aim-step-and-modes` steps frames (`[data-aim-next]`, `[data-aim-prev]`, `ArrowRight`), switches `Assisted review` vs `Footage only` (`[data-aim-mode]`), switches 3D/2D spatial views (`[data-aim-spatial]`), and toggles the 2.5x magnifier (`[data-aim-opt="pip"]`).
- `aim-abstention` keeps footage without confirmed enemy targets (e.g. `recordings-v1/B.mp4`) reviewable while reporting `Insufficient evidence` (`证据不足`) instead of fabricating misses.
- `aim-manual-pick` allows picking a point on `[data-aim-stage-canvas]` via `[data-aim-pick]`, toggles error tether rendering (`[data-aim-opt="tether"]`), and clears selection (`[data-aim-pick-clear]`).

## How to get to it (user POV)

- Select a predicted candidate or add a manual clip (`#quick-manual`) in `#review-page`, then click `Aim Review` (`#aim-review-btn`) in the timeline toolbar.

## Driving it with @e2e-dev/web

Preconditions:

- `launch.sh` and `doctor.sh` pass at `${APEX_VERIFY_URL}`.
- `site/demo-apex-clip.mp4` and `tests/fixtures/recordings-v1/B.mp4` exist in the repo.
- For the optional firing-range positive-control test, `APEX_AIM_RANGE_CLIP` points to the local `clip01_range_mid_strafe.mp4` file (not committed to Git).

- **Run the Aim Review E2E suite.** Execute `APP_URL="${APEX_VERIFY_URL}" npx e2e run tests/aim-review.e2e.ts`.
- **Observe assisted & clean review on real gameplay (`site/demo-apex-clip.mp4`).** `#aim-review-modal` opens in `data-size="compact"`, `[data-aim-workspace]` becomes visible, frame stepping updates `[data-aim-stage-canvas]` `data-frame` and `[data-aim-metric-pill]`, toggling `[data-aim-opt="pip"]` changes the upper-right canvas pixel digest on the same paused frame, and `[data-aim-expand]` widens the modal.
- **Observe abstention & manual pick on numbered footage (`recordings-v1/B.mp4`).** `[data-aim-trajectory-empty]` stays visible, `[data-aim-miss-strip]` reports insufficient evidence with 0 miss buttons, picking a point draws the manual tether (`hasManualTether`), and clearing removes it.
- **Proof.** Copy `.e2e/results/aim-review-*/trace.md` and screenshots into `${APEX_VERIFY_EVIDENCE_DIR}/aim-review/`.

## Gotchas

- The third test in `tests/aim-review.e2e.ts` (`firing-range dummy`) calls `test.skip(!process.env.APEX_AIM_RANGE_CLIP)` when the local positive-control clip is unset. Never report that sub-feature as verified unless `APEX_AIM_RANGE_CLIP` was set and the test actually executed and passed.
- Aim Review is strictly in-memory; it does not write files to disk and is disabled (`#aim-review-btn[disabled]`) until a clip is selected.
- If optional `site/assets/aim-detector/` weights are absent, `doctor.sh` prints a warning and Aim Review automatically falls back to health-bar detection.
