# Watch folder and auto-intake

Users bind a read-only Watch Folder (`录像监听目录`, e.g. OBS / NVIDIA capture folder) so newly finished recordings enter the Recording Library (`录像库`) automatically (`自动接入`), optionally paired with Auto Offline Analysis (`自动离线分析`) or Live Audio Analysis (`实时音频分析`) + conform (`原片升格`).

## Sub-features

- `watch-settings-ui` opens the Auto-Intake Settings popover (`#sidebar-intake-popover`) showing watch status, `Auto Offline Analysis` (`#sidebar-auto-analyze`), and `Live Audio Analysis` (`#sidebar-live-toggle`, disabled until a watch folder is bound per ADR 0012).
- `watch-folder-bind` requests read-only directory access via `showDirectoryPicker` from `#sidebar-watch-btn`, `#welcome-watch-btn`, or `#sidebar-popover-watch-choose`, and transitions `data-watch-status` from `unset` to `watching`.
- `watch-auto-intake` detects newly finalized recordings in the watched folder without interrupting the user's current review, marking them with a `New` badge.

## How to get to it (user POV)

- Click `Watch Folder` (`#sidebar-watch-btn`) in the left Recording Library topbar.
- Click `Choose Watch Folder` (`#welcome-watch-btn`) on the empty-state welcome card.
- Click the gear button (`#sidebar-intake-settings-btn`) to open `#sidebar-intake-popover` and configure `Auto Offline Analysis`, `Live Audio Analysis`, or `Stop Watching` (`#sidebar-popover-watch-stop`).

## Driving it with browser / real-recording verification

Preconditions:

- `launch.sh` and `doctor.sh` pass at `${APEX_VERIFY_URL}`.
- Desktop Chromium/Chrome or Edge with File System Access API (`showDirectoryPicker`) enabled on `http://127.0.0.1` or `https://`.

- **Inspect default watch-subordinate controls.** Open `${APEX_VERIFY_URL}/`, click `#sidebar-intake-settings-btn`, and confirm `#sidebar-intake-popover` becomes visible with `#sidebar-popover-watch-status[data-watch-status="unset"]` and `#sidebar-live-section[data-disabled="true"]` (`#sidebar-live-toggle` disabled).
- **Verify watch-folder auto-intake and live conform (CI regression).** Run `REVIEW_URL="${APEX_VERIFY_URL}" CHROME_EXECUTABLE="<path-to-chrome-or-edge>" npm run test:real` (note: uses frozen `verify-real-recording-export.cjs` with `tests/fixtures/recordings-v1 --watch` until a native OS folder harness replaces it).
- **Proof.** Record the popover ARIA snapshot / screenshot and test command stdout/exit code in `${APEX_VERIFY_EVIDENCE_DIR}/watch-folder-intake/`.

## Gotchas

- Browser security blocks automated headless clicks from selecting an arbitrary OS directory in the native `showDirectoryPicker` dialog. Pure headless verification can prove the UI gating (`#sidebar-live-toggle` disabled before binding), while full native OS directory permission/revocation requires interactive Chrome/Edge (see `model_web_ui/browser.prototype/tests/native-directory-acceptance.html`).
- Per ADR 0012, Live Audio Analysis and Auto Offline Analysis are subordinate to the Watch Folder — never test Live Audio as a standalone mode without a Watch Folder.
- Watch Folder (`录像监听目录`, read-only) is strictly separate from Output Folder (`输出目录`, read-write).
