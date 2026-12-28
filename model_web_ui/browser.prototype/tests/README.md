# Browser Prototype Tests

## Active: Fast Unit Tests (`*.test.mjs`)

Run with:

```sh
npm run test:unit
```

Pure logic, state-machine, queue, audio/vision post-processing, and workspace projection tests live here as `*.test.mjs` and run under Node's built-in test runner (`node --test`) with zero browser dependency.

## Frozen: Legacy Browser Scripts (`verify-*.cjs`)

All `verify-*.cjs` scripts in this directory (43 files) are **frozen** as historical white-box browser scripts and **must not** be extended or used as templates for new tests.

Why frozen:
- Most scripts bypass real user paths by reading/mutating `window.reviewApp.*`, monkey-patching prototypes (`Input.prototype.*`, `InputAudioTrack.prototype.*`), or rewriting modules via `page.route`.
- Many scripts generate throwaway synthetic media via `synthetic-media.mjs` instead of using the real standard fixtures in `tests/fixtures/CATALOG.md`.

### CI-active subset (do not delete until replaced)

The following 6 frozen scripts are still invoked by `.github/workflows/windows-edge.yml` and `npm run test:real`:
- `verify-import-button.cjs`
- `verify-stale-media-load.cjs`
- `verify-navigation-frames.cjs`
- `verify-trim-refresh-export.cjs`
- `verify-directory-export.cjs`
- `verify-real-recording-export.cjs`

Keep these runnable only for existing CI stability; do not add new scenarios to them.

## Where New Verification Goes

1. **Pure logic & race/boundary conditions** → `model_web_ui/browser.prototype/tests/*.test.mjs` (`npm run test:unit`).
2. **Real user-path browser E2E** → `tests/*.e2e.ts` (`npm run test:e2e`) using standard media from `tests/fixtures/CATALOG.md` and UI handles only.
3. **Black-box UI & frontend jank acceptance** → external `apex-judge` (`node "${APEX_JUDGE_BIN:-../apex-judge/bin/apex-judge.mjs}" --url http://127.0.0.1:8793 --media tests/fixtures/recordings-v1 --suite all`, or `--suite smoke` with `tests/fixtures/recordings-v1/B.mp4`) or the project verification skill `.agents/skills/verify-apex-local-cut/`.
