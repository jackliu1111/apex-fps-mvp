# Agent Instructions — Apex Local Cut

This file applies to all AI agents (Codex, Antigravity, Claude Code, Cursor) working in `apex-fps-mvp`. Machine-private overrides (such as local binary paths) belong in an untracked `AGENTS.override.md` (gitignored).

## 1. Project Context & Domain Docs

- **Issue tracker**: GitHub Issues (`jackliu1111/apex-fps-mvp`, via `gh` CLI). See `docs/agents/issue-tracker.md`.
- **Triage labels**: Five canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.
- **Domain terminology**: [CONTEXT.md](CONTEXT.md) and [GLOSSARY.md](GLOSSARY.md) are the single source of truth for product terms (`候选片段` / `选片` / `原录像` / `已保存成片` / `录像监听目录` / `原片升格`). See `docs/agents/domain.md`. Never invent conflicting terms.
- **Architecture decisions**: Follow accepted ADRs in `docs/adr/`, especially:
  - `0006`: Directory-only export; "saved" means write stream closed cleanly.
  - `0007`: Clip export checkbox is decoupled from explicit exclusion.
  - `0011` / `0012`: Always-split sidebar workspace; watch folder owns live audio analysis and auto-offline analysis.
  - `0013` / `0015`: Standalone Go review room (`review-room/`), 4 MiB chunked relay + OPFS preload, workspace direct upload, 30 GB unified relay cache lifecycle, and one-click restore.
  - `0016`: Optional local Go desktop helper (`local-helper/`), loopback-only security model, preserving the zero-install browser baseline.
  - `0017`: Review room continuity, seat release and 30s reconnect, flat shared queue with optional 90s discovery-time grouping (superseding `0014`), and rolling release.
- **Core user flow**: Keep changes focused on `导入录像 → 分析与复核 → 导出并保存`. Avoid adding session persistence or relinking complexity unless explicitly requested.

## 2. Development Rules

- **设计后先确认拆票**：`/grill-with-docs` 或设计收敛后，停下来向用户确认是否走 `/to-tickets`，不要直接跳过拆票进入大规模实现。
- **代码改动走功能分支与 PR**：功能与修复代码在独立分支完成并验证后再合入 `main`。
- **先查多 Worktree 与远端分支**：排查现状或整合改动前，先看 `git worktree list`、`git fetch` 与 `gh pr list`，避免遗漏兄弟 worktree 或未合入分支；被否决但需保留的本地未跟踪草稿，先归档到本地 `archive/*` 分支再切回，不直接删唯一副本。
- **默认浅色主题与可选 RASTER/27 主题、部署中立**：`site/` 与 `review-room/web/` 默认使用浅色主题（`data-ui="classic"`），复用现有 `:root` CSS 变量，不在默认主题引入暗色兜底色；可选 `RASTER/27` 主题严格限定在 `html[data-ui="raster"]` 作用域内；跨页地址动态推导，UI 文案不写死具体云商名称。
- **Unrelated workspace files**: Preserve untracked/unrelated files and split commits by functional unit.
- **Multi-agent intermediate outputs**: When multiple subagents inspect the same video (frame extraction or probes), write shared outputs to a single agreed directory instead of repeating identical `ffmpeg` commands per agent.

## 3. Standard Commands

- **Local preview server**: `npm run serve` (serves `site/` at `http://127.0.0.1:8793` via `model_web_ui/browser.prototype/serve.py`). Always verify the port serves this checkout before claiming a preview works.
- **Fast logic unit tests (< 3s, zero browser)**: `npm run test:unit`
- **PR validation suite**:
  ```bash
  npm run test:unit
  python3 -m py_compile model_web_ui/browser.prototype/serve.py
  node --test review-room/tests/*.test.mjs
  (cd review-room && go vet ./... && go test -race -count=1 ./...)
  (cd local-helper && go vet ./... && go test -race -count=1 ./...)
  ```
- **CI real-recording export regression**: `npm run test:real` (requires running server with `REVIEW_URL` and `CHROME_EXECUTABLE`).
- **External black-box UI & jank judge (optional local tool, set `APEX_JUDGE_BIN` or default `../apex-judge/bin/apex-judge.mjs`)**:
  ```bash
  # Quick smoke check
  node "${APEX_JUDGE_BIN:-../apex-judge/bin/apex-judge.mjs}" --url http://127.0.0.1:8793 --media tests/fixtures/recordings-v1/B.mp4 --suite smoke

  # Full UI functional + frontend jank/performance suite
  node "${APEX_JUDGE_BIN:-../apex-judge/bin/apex-judge.mjs}" --url http://127.0.0.1:8793 --media tests/fixtures/recordings-v1 --suite all
  ```

## 4. Black-Box Testing & Fixture Rules

1. **Treat `apex-judge` as a read-only black box**: Never inspect, copy, or modify `apex-judge` to game or bypass checks. Pass only `--url` and `--media`, then act on `verdict.json` and failure artifacts.
2. **Never synthesize throwaway test videos**: Do not run `ffmpeg -f lavfi` or write ad-hoc Canvas/WebM generators to test APIs or UI. Always pick standard media from [tests/fixtures/CATALOG.md](tests/fixtures/CATALOG.md) (default: `tests/fixtures/recordings-v1/`).
3. **Do not create new one-off `verify-*.cjs` scripts**: Prefer `npm run test:unit` for logic, `@e2e-dev/web` (`tests/*.e2e.ts`) or `apex-judge` for UI/E2E/jank verification, and `.agents/skills/apex-build-test` or `.agents/skills/verify-apex-local-cut` for repeatable runs. Never monkey-patch application prototypes (`Input.prototype.*`, `window.reviewApp.*`) to fake test outcomes.
4. **Before/after evidence discipline**: Reproduce and preserve pre-fix failures or metrics first, apply the minimal fix, and re-run with identical inputs to prove improvement.
