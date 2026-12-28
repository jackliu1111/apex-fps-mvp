# Apex Local Cut

English | [简体中文](README_zh.md)

**Stop digging through hours of footage manually: Automatically detect gunshot candidates from long Apex Legends recordings, freely trim clips while previewing the source video, and export final cuts directly.**

![Status: MVP](https://img.shields.io/badge/status-MVP-orange)
![Processing: Browser Local](https://img.shields.io/badge/processing-browser_local-blue)
![Recommended: Chrome / Edge](https://img.shields.io/badge/browser-desktop_Chrome_Edge-success)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

> **Note**: The automated detector identifies **gunshot candidate segments pending review** (including fire from the player, teammates, or nearby firefights). It does not guarantee confirmed player kills or highlights. You decide which moments to keep.

---

## Quick video walkthrough

> *The demo recording shows the local workflow: import, EfficientSED analysis, review, trim, and export. It was recorded with the earlier four-layer UI and writes to browser OPFS instead of the native folder picker.*

[![Apex Local Cut Demo Walkthrough](docs/assets/demo-preview.gif)](docs/assets/demo-walkthrough.mp4)

> Click the preview above to watch the [MP4 walkthrough](docs/assets/demo-walkthrough.mp4) (38s, 1440×900, 25fps; updated 2026-11-18). For the storyboard and recording commands, see [docs/video-script.md](docs/video-script.md).

---

## Try it online

Run Apex Local Cut directly in desktop Chrome or Edge with no client installation:

- **[Open Apex Local Cut (unified landing page): https://www.fpslocalcut.top/](https://www.fpslocalcut.top/)**
- **[Open Online Review Room: https://review.fpslocalcut.top/](https://review.fpslocalcut.top/)**

The unified landing page (`landing.html`) connects the local clipping workspace, online review rooms, and the Model Lab.

- **Local clipping workspace**: Click **Import Videos** or pick a read-only watch folder. Video decoding, audio analysis, and export run locally on your machine. To share selected clips with teammates, click **Send to Room** to upload them directly without exporting to a local folder first.
- **Online review room & auto-cut**: Watch clips in sync, step frame by frame, point with the synchronized laser pointer (`P`), draw on paused frames (`B`), and check the persistent bottom shortcut bar (`?` for all keys). Use **Auto Cut** to trim an existing recording locally before sharing, or enable room folder monitoring to auto-cut and share newly finished recordings (which may include voice chat).
- **Optional desktop helper (v0.6.1)**: Watching, trimming, and in-tab auto-sharing run in the browser alone. Install the optional [desktop helper 0.6.1](local-helper/README.md) (Windows x64 and Apple silicon Mac) to hand off eligible room-watch uploads so they continue after you close the tab, run local-only cuts without sharing, or store room cache on another drive. Wait for the page to confirm you can close it. See the [three-player guide (Chinese)](docs/review/room-auto-cut-guide.md).

---

## Why use it

- **Review while analyzing**: Background analysis starts right after import and streams gunshot candidates in real time. Jump into detected segments or seek unanalyzed sections immediately.
- **One main timeline with source context**:
  - **Main timeline**: Overlays source waveform, candidate ranges, playhead, and trim handles with drag adjustment and 0.1s keyboard precision trimming.
  - **Five sound layers and full-source overview**: Inspect Gunshot, Grenade / Blast, Speech, Music, and Impact predictions alongside a full-recording overview bar.
  - **One-key audition**: Press `Shift + Space` to play only the active clip range and pause automatically at its end.
- **Local video analysis**: Runs WebCodecs and WebAssembly locally without uploading your full recording. Direct uploads from **Send to Room** go through the review-room relay, and room sharing supports peer-to-peer WebRTC with relay fallback.
- **Direct save to your local folder**: Streams exported **MP4** (H.264 + AAC) or **WebM** clips straight to a chosen directory through the File System Access API.
- **Multi-video queue and batch operations**: Queue multiple recordings, undo and redo edits (`Ctrl/Cmd + Z`), exclude unwanted candidates, and add manual time ranges.

---

## 🛠️ 3-Step Editing Workflow

| Step | UI Action | Outcome & Details |
| :--- | :--- | :--- |
| **1. Import Video** | Drag & drop files or click "Import Video" | Supports `.mp4`, `.mkv`, `.mov`, `.webm`, etc. Multiple files are queued automatically. |
| **2. Review & Fine-tune** | Click a candidate card to jump; play footage to inspect context | Drag handles on both ends to adjust start/end times. Click "Exclude" or uncheck clips you don't want. |
| **3. Submit Export** | Choose format (MP4/WebM) and click "Submit Clips for Export" | Choose a local save folder on first export. Clips are sliced and saved automatically while you continue adjusting the next batch. |

---

## ⌨️ Keyboard Shortcuts

Keyboard shortcuts are available anywhere on the review page:

| Shortcut | Description |
| :--- | :--- |
| <kbd>Space</kbd> | Play / Pause current video |
| <kbd>Shift</kbd> + <kbd>Space</kbd> | **Audition Clip** (plays only the selected range and pauses automatically at end) |
| <kbd>[</kbd> / <kbd>]</kbd> | Jump to previous / next candidate clip |
| <kbd>←</kbd> / <kbd>→</kbd> | Nudge trim boundary by 0.1s (hold <kbd>Shift</kbd> for 1.0s) |
| <kbd>Del</kbd> / <kbd>Backspace</kbd> | Exclude the currently selected candidate clip |
| <kbd>Ctrl/Cmd</kbd> + <kbd>Z</kbd> | Undo last action |
| <kbd>Ctrl/Cmd</kbd> + <kbd>Shift</kbd> + <kbd>Z</kbd> | Redo last action |
| <kbd>M</kbd> | Mute / Unmute audio |

---

## ⚠️ Notes & FAQ

### Frequently Asked Questions

- **Q: Will tens of gigabytes of long videos crash browser memory?**  
  No. The app uses streaming chunked demuxing and on-demand decoding without loading the entire large file into RAM, ensuring smooth performance even on modest hardware.
- **Q: Why weren't certain intense firefights marked automatically?**  
  The audio model focuses on specific frequency signatures of gunshots. If firefights happen at extreme distance or are masked by loud music / loud party voice chat, scores may fall below the default threshold. You can expand "Filter & Clipping Rules" to lower the threshold and recalculate, or click "Add Manual Range" to select segments manually.
- **Q: If I refresh the page, will my trimmed clips be lost?**  
  **Yes.** To maximize local security and cleanliness, review state and waveforms live only in current browser memory. **Always submit your export and ensure clips are written to disk before refreshing or closing the tab.**
- **Q: Why does the browser prompt to choose an output folder?**  
  To eliminate having to click "Save Download" dozens of times for each clip, the app utilizes native Chrome File System Access API to stream videos directly into your chosen destination folder.

### Current Limitations

1. **Environment:** Relies on modern WebCodecs, WebAssembly, and File System Access APIs. Currently **only desktop Google Chrome and Microsoft Edge are recommended** (mobile browsers and legacy browsers are not supported).
2. **Encoding** depends on the workflow. The local workspace re-encodes MP4 and WebM exports. Room folder monitoring can copy compatible H.264 and AAC streams from MP4 files, so a clip may start at an earlier keyframe.
3. **Audio Tracks:** Automatically analyzes the primary default audio track; exported clips preserve the source default audio.

---

## Developer and local setup

If you want to run the static local server from source or contribute to model and timeline development:

### Quick local start and Git deployment

The `site/` directory at the repository root is a self-contained static web bundle (including `landing.html`, workspace frontend code, `_headers` for `COOP/COEP`, and `site/assets/` runtime and model files):

```bash
git clone https://github.com/jackliu1111/apex-fps-mvp.git
cd apex-fps-mvp

# Start the local static server on port 8793
npm run serve
```

Open `http://127.0.0.1:8793` for the clipping workspace, or `http://127.0.0.1:8793/landing.html` for the unified landing page. Running `python3 model_web_ui/browser.prototype/serve.py` directly without `--port` defaults to port `8792`.

- **Cloudflare Pages deployment**: Connect your Git repository, leave **Build command** empty, and set **Build output / Root directory** to `site`.
- **Self-hosted server (Nginx / Caddy)**: Pull the repository with `git pull`, point the document root to `site/`, and include the `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers from `site/_headers`.

For technical documentation and architectural decisions, see below:

| Topic / Module | Link | Description |
| :--- | :--- | :--- |
| **Browser Workspace Guide** | [browser.prototype/README.md](model_web_ui/browser.prototype/README.md) | Local dev workflows, asset conversion, and model rebuilds |
| **Online Review Room** | [review-room/README.md](review-room/README.md) | Go single-binary review room, P2P/relay protocol, and deployment |
| **Desktop Helper (v0.6.1)** | [local-helper/README.md](local-helper/README.md) | Optional Windows/Mac sidecar install, background upload, and local-only cuts |
| **Video Script & Guidelines** | [docs/video-script.md](docs/video-script.md) | Demo workflow, recording commands, and OPFS demonstration boundary |
| **Concepts & Terminology** | [CONTEXT.md](CONTEXT.md) | Canonical definitions for candidates, human decisions, requested ranges, and export batches |
| **Timeline & UI Design** | [docs/design/DESIGN.md](docs/design/DESIGN.md) | Current workspace visual rules and single-row timeline architecture |
| **Directory Export ADR** | [ADR 0006](docs/adr/0006-directory-only-export.md) | Browser native directory direct writes and cancellation handling |
| **Selection Decoupling ADR** | [ADR 0007](docs/adr/0007-decouple-clip-selection-from-exclusion.md) | Decoupling checkbox selection state from manual exclusion |

---

## 📄 License & Third-Party Notices

This project is licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)**.

### Third-Party Models and Libraries
- **[EfficientSED](https://github.com/theMoro/EfficientSED)**: Used for 40ms frame-level audio event & gunshot detection, licensed under the [MIT License](https://github.com/theMoro/EfficientSED/blob/main/LICENSE). AudioSet pretraining labels under [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/).
- **[Mediabunny](https://github.com/Vanilagy/mediabunny)**: Browser media container demuxer & muxer, licensed under the [Mozilla Public License 2.0 (MPL-2.0)](https://github.com/Vanilagy/mediabunny/blob/main/LICENSE).
- **[ONNX Runtime Web](https://github.com/microsoft/onnxruntime)**: In-browser WebAssembly/WebGPU inference engine by Microsoft, licensed under the [MIT License](https://github.com/microsoft/onnxruntime/blob/main/LICENSE).

Detailed notices are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

---

*Apex Local Cut · Local Video Clipping Workspace*
