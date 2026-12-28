# Review and clip selection

Users open any recording from the Recording Library (`录像库`) in the always-split review workspace (`本地选片工作区`) to play back footage, step between candidate intervals (`候选片段`), add manual clips (`选片`), toggle export inclusion (`Keep`) independently of exclusion (`Exclude`), and undo/redo edits.

## Sub-features

- `review-open` opens a recording in the right-hand review workbench without interrupting background analysis of other recordings.
- `review-playback` plays and pauses the source video (`#play-pause`, `Space`) and advances the full-recording timeline (`#overview`, `#playback-time`).
- `review-candidate-nav` steps across clips via `#prev-candidate` (`[`) and `#next-candidate` (`]`) and updates `#selection-readout`.
- `review-manual-and-edit` adds a 5s manual clip at the playhead (`#quick-manual`, `N`), toggles keep state (`#toggle-current-clip`, `K`), excludes via `#timeline-more-menu` -> `#exclude-selection`, and reverses via `#undo-selection` / `#redo-selection`.

## How to get to it (user POV)

- Click any recording row in `#queue .file` (or click `Open now` `#ready-toast-open` when a background recording finishes).
- Use transport and timeline controls in `#review-page` or keyboard shortcuts (`Space`, `Shift+Space`, `[`, `]`, `N`, `K`, `I`, `O`, `M`, `Ctrl/Cmd+Z`).

## Driving it with @e2e-dev/web and apex-judge

Preconditions:

- `launch.sh` and `doctor.sh` pass at `${APEX_VERIFY_URL}`.
- At least one Tier 1 recording (`tests/fixtures/recordings-v1/A.mp4` or `B.mp4`) is imported and ready.

- **Open and verify playback.** Run `APP_URL="${APEX_VERIFY_URL}" npx e2e run tests/batch-import.e2e.ts`. Selecting `A.mp4` enables `#play-pause` and sets `#overview` max to ~60s; tapping `#play-pause` sets `data-playing="true"` and advances `#overview` value.
- **Verify manual clip and candidate navigation.** Seeking via `#player-overview-bar` and tapping `#quick-manual` increments `#player-overview-markers span`; tapping `#next-candidate` and `#prev-candidate` updates `#selection-readout` and button disabled states.
- **Run full black-box UI & jank check.** Run `node "${APEX_JUDGE_BIN:-../apex-judge/bin/apex-judge.mjs}" --url "${APEX_VERIFY_URL}" --media tests/fixtures/recordings-v1/B.mp4 --suite smoke` (or `--suite all` with `tests/fixtures/recordings-v1`) to verify timeline scrub, selection, and frontend jank budgets.
- **Proof.** Save the `batch-import` trace and `apex-judge` `verdict.json` into `${APEX_VERIFY_EVIDENCE_DIR}/review-and-clip-selection/`.

## Gotchas

- `#source-fit` (Fit All) is disabled when the timeline is already showing the full recording; do not unconditionally click it before zooming in.
- `#overview-markers [data-clip-id]` only renders markers inside the currently visible zoom window `[low, high]`; use `#player-overview-markers span` to count all non-excluded clips across the full recording.
- Per ADR 0007, toggling `Keep` (`#toggle-current-clip`) is decoupled from `Exclude` (`#exclude-selection`); unchecking keep leaves the clip visible on the timeline.
