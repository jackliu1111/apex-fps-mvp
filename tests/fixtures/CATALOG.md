# Test Media Fixture Catalog

All agents and validation runs must select test videos from this catalog instead of generating synthetic videos with `ffmpeg -f lavfi` or ad-hoc Canvas scripts.

| Tier | Path | Specs & Contents | Use For | Git / CI |
|---|---|---|---|---|
| **Tier 1 (Default)** | `tests/fixtures/recordings-v1/` (`A.mp4`, `B.mp4`, `C.mp4`) | 60s **real Apex gameplay audio** (24 kHz mono AAC) + 320×180 30fps H.264 video with burned-in recording letter & frame number. Verified by `SHA256SUMS`. | Default for all E2E, UI, real audio model, multi-recording concurrency, playback, timeline scrub, and export readback checks. | Committed & CI-verified |
| **Tier 2 (Visual Demo)** | `site/demo-apex-clip.mp4` | ~6.7 MB real gameplay video + audio. | Visual UI layout checks, waveform/thumbnail aesthetics, demo walkthrough. | Committed |
| **Tier 3 (Local 4K Stress)** | `<local-external-drive>/*.mkv` or `work/real-recording-e2e/` | Full-length 4K MKV / OBS real recordings. | Local 4K seek/decode performance benchmarks, Windows Edge & OBS real-disk intake validation. | Local only (never commit) |

## Integrity Check (Tier 1)
```sh
cd tests/fixtures/recordings-v1 && shasum -a 256 -c SHA256SUMS
```
