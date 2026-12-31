# 桌面助手 v0.7 开发与验收

2026-12-29，本地测试版。以[产品设计](desktop-helper-v0.7.md)确定行为，按[开发票](desktop-helper-v0.7-tickets.md)逐票集成。自动上传默认关闭。未推送、创建 PR、发布或部署。

## 架构纠偏更新（2026-12-29 · 复盘房回归纯看片）

在第五轮实测之后，按架构审计第一批收敛调整了三端职责边界（以下第五轮及历史实测记录原样保留）：

- **复盘房不再内嵌 `#roomWorkspace` / `#roomPick`，并移除 `#cutDialog` / `#autoCut` 纯浏览器房内剪辑**：2026-12-29 拍板移除复盘房内纯浏览器 AI 剪辑弹窗与目录监听（`auto-cut*.mjs`、`manual-cut*.mjs`），避免浏览器目录/前台权限打断；无论是否连助手，顶栏均呈现「清单」「上传整段」「去主站选片」（带 `?room=<id>`，连助手时附带 `&helper=<addr>`）与「自动上传」，空房主 CTA 为「上传整段」与「去主站选片」。复盘房静态资源嵌入拆分为极简 `site.RoomCutAssets`（5 个模块，53,332 字节），移除 31.66 MiB 的重复 ONNX/WASM/`mediabunny`；`review-room` 二进制由 47,667,058 字节降至 14,147,154 字节（−31.97 MiB）。主站 `site/` 与 `local-helper` 的 `site.CutAssets` 100% 完好保留。
- **主站常驻「自动上传」开关，房内文案精简**：复盘房 `#roomAutoUpload` 开启后仅显示「自动上传中」（完整 16 位房号与停止提示放在 `title` / `aria-label`），并在首次绑定同步完成前禁用以消除静默吞点击竞态。
- **独立双行缓存展示**：废除 `#browserCachePanel` 跨 `<dialog>` 搬运 DOM，`#localHelperDialog` 诚实分列「桌面助手缓存」与「浏览器接收缓存」（未设置助手缓存目录时禁用助手清理按钮），`#cacheDialog` 独立可用。
- **统一能力判断与定时器/重连清理**：复盘房统一 `getHelperMode` 能力判定，消除仅带 `recording-watch` 缺 `staging` 时的死胡同；清理 `room-updates.mjs` 轮询定时器与 `clips.mjs` 重复重连入口。

## 直接体验

- [打开本地选片](http://127.0.0.1:8793/?helper=127.0.0.1:18795&recording=b180fff87f28337de45bd73eec20f526) 可查看「实战演示」「B.mp4」与无候选的 C。[进入隔离复盘房](http://127.0.0.1:18811/?helper=127.0.0.1:18795) 后可建临时房间。
- [第五轮改动与复验](file:///Volumes/EXTERNALUSB/codex-artifacts/apex-fps-mvp/v07-20261229-0954/round5/复验与改动.html) 可拖动对比单侧波形。第五轮证据均相对[本轮目录](file:///Volumes/EXTERNALUSB/codex-artifacts/apex-fps-mvp/v07-20261229-0954/round5/)，历史部分的路径相对其上一级。
- Mac 上双击任务目录的 `打开桌面助手.command`，会检查 EXTERNALUSB 并挂载 `lab.sparsebundle`。预览应用在 `/Volumes/ApexV07Lab/root/desktop/Apex 桌面助手.app`。使用配套脚本以沿用测试端口 18795 和隔离配置。原录像、已保存成片、缓存分处 `/Volumes/ApexV07Lab/root/preview5/` 下的 `Recordings`、`Exports`、`Cache`。
- Windows 体验先在 Mac 双击 `连接Windows预览.command` 并保持连接。Windows 打开 `E:\codex-artifacts\apex-fps-mvp\v07-20261229-0954\round5\artifacts\Launch-Preview.cmd`。同目录下是 Windows x64 测试程序。端口 18797 与原助手分开。B 和实战演示可直接选片，C 无候选，A 可点选分析。通过启动脚本连续两次启动后状态不变，见 `final/windows9/preview.log`。
- 无需重复手验。若要体验，拖动实战演示的起点，在房内点「选择片段」，核对独立边界后点「返回播放」。

## 第五轮定向复验

按第四轮实际反馈复开 04、05、08、09、10。起点是上轮本地未提交快照 `5372913dfeba459d555fd4e25d13b048b4066186`。不改变候选规则、采样、观看席位和中转池容量。

### 输入与基线

- 首次沿用仓库默认样片后，从 `tests/fixtures/recordings-v1/README.md` 确认画面含生成的帧号。已停止使用并排除早期结果，以下只计真实游戏画面。仓库样片未改写。
- 采用 `site/demo-apex-clip.mp4`、外接卷三局实战各截取 60 秒的 A/B/C 和 27,479,046,091 字节的 4K 原录像。A/B/C 的来源、偏移和校验值见 `real/manifest.log`。实战演示的校验值见 `home/demo/results.txt`，长录像的版本检查与操作见 `final/long9/info.log`、`final/long9/run.log`。测试副本 `/Volumes/ApexV07Lab/round5/current/src` 的样片目录指向 `/Volumes/ApexV07Lab/round5/real`，服务 8793 使用项目工作树。
- 在修复前后独立分析同一组 A/B/C，三份分析对象逐项相同，包括每份各 1,200 个波形与枪声桶。A 为 47.16 至 60 秒，B 为 11.80 至 41.04 秒，C 无候选。见 `real/compare/run.log` 与最终包的 `final/queue9/identical.log`。测试中的 B 参考范围取自同一真实文件的修复前结果。

### 组件复用与去重

第四轮的 `site/recording-axis.mjs` 另写了以中线为基准的 `drawWave`。旧主站 `selection-timeline.mjs` 使用按事件层绘制的 `paintLayeredWaveform`，模块还依赖主站翻译。助手拿到的是分析摘要。改为由主站传入翻译，助手把摘要转换为原有渲染器的输入，放大时只读取可见区间的音频。房间原有的多人播放条没有音频绘制。

| 共同能力 | 复用位置与独立部分 |
| --- | --- |
| 波形 | 纯浏览器和两站助手共用 `site/waveform-renderer.mjs` 与 `audio-peaks.mjs`，删除镜像绘制和重复峰值计算。保留枪声层和绿色发送进度。1×、8× 主站和房间的镜像列均变为 0，贴底有效列分别为 576/576、376/376。主站选片区取消旧主题覆盖后，两端普通波形均为 `#7b8391`。见 `baseline/pixels.json`、`final/colors-after/pixels.json` 和 `review/ui/candidate9/palette.md`。 |
| 时间轴与播放 | `timeline-scale.mjs` 统一指针坐标、缩放、平移、刻度和游标。`source-player.mjs` 与 `player-controls.mjs` 供主站原入口和两站选片使用。保留纯浏览器手动划段、事件分层与 0.04 秒最短视窗，助手最短 1 秒。房间共同播放有独立的多人时钟。 |
| 列表、提示和弹层 | `recording-list.mjs` 统一原录像行复用与焦点。房内分享卡保留作者、顺序和删除权限。`ui-feedback.mjs` 统一提示、阶段、遮罩点击与清理反馈。835×610 的无效时间提示不再挡住上传按钮，5 个点全部可点击。见 `final/notice/`、`review/ui/final-check.md`。 |
| 时间、上传与按钮 | `media-time.mjs` 统一时长、范围与解析，保留房间毫秒级同步和墙钟时间。`recording-workspace.css` 共用按钮样式，`recording-delivery.mjs` 统一进度、速度与补传。绿色对应提交的区间和发送端进度，含在途字节。完成前上限 99%，房间确认完成后显示 100%。 |

### 复开票与依赖

| 票号 | 依赖 | 状态与实测 | 证据 | 手验 |
| --- | --- | --- | --- | --- |
| V07-04 | 01、02 | PASS。最终包全新 HOME 4.881 秒、登录 HOME 6.074 秒完成同段实战分析，各 282 个波形点。临时目录受限能看到检查权限的指引，重启可重试。三局连续停录、空结果、撤权、恢复后两站共读均通过，零预剪辑。 | `home/demo/results.txt`、`final/home9/`、`final/env9/`、`final/queue9/` | 无需 |
| V07-05 | 04 | PASS。两次重选、三次冲突取消及双重故障验证通过。六次明确的提交冲突 409 均无额外 DELETE。长录像放大 1024 倍，10 毫秒微调与拖动不重新推理。B 手选区间 12.00–41.04 秒，只生成一份 11.392–41.067 秒的成片，音视频起点相差 8 毫秒。 | `final/long9/`、`final/workspace9/av.log`、`final/save9/` | 无需 |
| V07-08 | 05、07 | PASS。Mac 上四个 Chrome、Windows 上四个 Edge 独立测试。Chrome 与 Edge 的发送页退出时分别已发 2,568,972 和 2,437,902 字节，两端均收齐 5,438,634 字节，分别解码 31 与 32 帧及音频。另测跨机投递与重连。 | `final/room-palette9/`、`final/windows9/palette.log`、`final/cross9/` | 无需 |
| V07-09 | 07 | PASS。AppKit 与 Win32 菜单命令触发真实播放，两站同步状态。目录别名只改测试期望，保留生产只读保护。 | `paths/acceptance.tsv`、`final/mac-special9/run.log`、`final/windows9/tray.log` | 无需 |
| V07-10 | 08、09 | PASS。指南和 ADR 0017 区分纯浏览器「选择片段」后「剪辑已有录像」与连接助手后的本地选片入口。 | `final/site-final9/run.log`、`final/room-node-final9/run.log`、`final/ports9-final.log`、`final/blackbox9/` | 无需 |

### 第四轮问题与追加复验

- P0-05。旧助手在独立 HOME 保持 0%，本轮外接卷复现耗时 105.967 秒，启动握手限时 90 秒。macOS 后台 Chrome 线程 152/152 次取样都在等待钥匙串交互。单独改用基本密码存储仍失败。仅给 macOS 的一次性后台配置传入 `--use-mock-keychain`。不修改常用浏览器或系统钥匙串。任务保留脱敏错误码，分别提示浏览器启动超时、临时目录无权写入、分析中退出和原录像不可读。见 `home/demo/` 内的 `isolated-before.log`、`stock-stack.log`、`timeout.log` 和 `profile.log`。
- P1-09。失败回包告知会话是否已结束。网页只在状态未知时按会话 ID 清理一次，允许连续重选或取消。改名中的回收通过创建目录句柄和文件身份确认所属。提交或中断同时遇目录权限被撤销时，保留原始错误，只显示当次输出目录的短名和本次临时文件名。重选或重试成功后仍可在任务栏查看，关闭提示不删除任何文件。提醒不跨页面持久化。见 `save/before/browser.log`、`final/renamed/`、`final/cleanup-before/`、`final/cleanup-after/` 与 `final/retain-before/`。
- TMPDIR。原始 `/var` 和 `/tmp` 别名下各有 14 项用例因目录被判只读而失败。改前使用 `/private/tmp` 和实战 B 时没有只读错误，另有 8 项失败。旧上传夹具绑定了帧号样片的指纹、659,726 字节和固定限速。现按实战样片计算指纹、逐字节比对重传内容，并按文件大小维持约 40 秒的限速场景。规范化夹具断言后，3 组各 14 个原用例和 9 个目录保护用例均通过。未改大小写别名、`os.SameFile` 和写入中改绑的拒写策略。复盘房另有 3 项中转容量测试因换片提前碰到配额，现按实战样片大小计算测试上限，保留真实 507 拒绝与回收断言，生产容量未改。见 `paths/acceptance.tsv`、`paths/resolved-real-before.log`、`paths/fixture-fingerprints.log`、`real/first-matrix/run.tsv`、`final/room-quota/run.log`。
- 口径。修正 `room-auto-cut-guide.md` 和 ADR 0017 的按钮名、纯浏览器入口、助手入口和关页条件。本节以第五轮真实输入的证据为准，以下首次集成记录独立保留。

### 本轮回归

- 刷新 8793 的主站、18811 的测试房间与 18795 的助手。首次比对发现房间内嵌的是上一版脚本和样式。重建后比对 17 个共享文件、主站入口和 8 个房间文件均一致。独立复核扩大到 40 个两站共享文件加 15 个入口资源，95/95 份响应逐字节相同，主题重置后另查 8793 和入口样式，再核对两站所有 17 个共享文件。见 `review/ui/candidate9/bytes.json` 与 `review/ui/candidate9/palette.json`。下载的 macOS 与 Windows 包和本轮构建逐字节相同。见 `build/candidate9.log`、`build/room9.log`、`final/ports9-final.log`。
- 主站 `npm run test:unit` 454 项、房间 `node --test tests/*.test.mjs` 186 项，全部通过。Windows 原生 `go test -count=1 ./...` 109 项通过，11 项条件跳过，`go vet ./...` 通过。另跑 Win32、Edge 和打包程序托盘测试。证据见 `final/site-final9/`、`final/room-node-final9/` 与 `final/windows9/`。
- macOS 无手设 `TMPDIR`（系统 `/var/folders/…/T/`）、`/tmp/apex-round5.cBxypUDs` 和 `/private/tmp/apex-round5.cBxypUDs` 三组。后两条路径对应同一目录。构建缓存及编译器临时文件置于外接测试卷，测试进程未从 shell 继承 `GOTMPDIR`。助手每组执行 `go test -count=1 ./...` 和 `go test -race -count=1 ./...`，六次每次 111 项通过、7 项条件跳过、零失败。浏览器和环境相关六项另在 Mac 实测，Windows 专用项在真机通过。复盘房 Go 普通和竞态各 159 项通过。两个模块各自执行 `go vet ./...` 均通过。详见 `final/go9/run.tsv` 及同目录日志。
- 新增的清理提示按 ADR 0006 独立保留。旧版本遇到真实写入权限撤销后，重试成功会覆盖警告，未重试则 6.5 秒后消失。现已实测两种情况可以手动关闭。见 `review/fixes/retained.md`、`final/retain-after/`。补测目录短名见 `final/name-before/`、`final/name-after/`。最终包 `final/save9/conflictCleanup-retained.png` 同时保留旧目录「Busy1」的临时文件提醒和新目录的保存成功状态。
- 外接盘并发跑浏览器与 Go 竞态测试期间，候选 8 的保存回归有一次在等待播放就绪时达到 120 秒上限。相同样片和时限下串行重跑 10/10 通过，未调大超时。最终包十条路径也全部通过。见 `final/save-10/run.log`、`final/save8-serial/run.log` 和 `final/save9/run.log`。
- 授权检查。先停录后开启、稳定期才开启、手动分析历史、分析中关闭、换房、原房重开、重启重试和销毁房间均无登记和上传请求。符合当前授权的新停录仅一次投递，另一房间无片段。原生助手在关闭测试浏览器后独立上传，135 秒后重回房间仍可认领和删除。另测两房并发、撤回后下一局、重连保留边界。见 `final/auto-matrix9/`、`final/auto-edges9/`、`final/auto9/`、`final/two-rooms9/` 和 `final/reconnect9/`。
- 升级检查。用 0.6.1 建立已保存成片及清单，连续两次启动 0.7，所有文件与清单保持原样。旧目录授权、旧写接口与自动上传绑定没有恢复。见 `final/upgrade9/run.log`。

- 纯浏览器。在实战副本执行 `APEX_REAL_ONLY=1 npm run test:real`，跳过原测试里的分析替身，三局均由原有模型分析。暂停帧核对 492 次，零异常。手动选段导出 WebM 4.26 秒、429,889 字节，关闭写入后回读匹配原录像和区间。见 `final/real9/run.log`。
- 黑盒验收。三份实战 `apex-judge --suite all` 功能 12/12、SMOOTH。单独全套运行的交互 P95 为 64 毫秒。同一批输入再做配对 A/B，改前和改后各 12/12、SMOOTH，交互 P95 均为 48 毫秒，拖动 P95 均为 16.7 毫秒，最长阻塞 0 毫秒，播放停顿 0 次。有效帧率 16.0 与 15.8。未据此推断提速。见 `real/before/judge-all.log`、`final/blackbox9/judge-all.log` 和 `final/blackbox9/ab/comparison.log`。
- 单片告警。仅用同一实战 B 跑 `--suite smoke`，两版各三次功能均 7/7，每次各记录一次停顿，均为 WARN。改前最长间隔为 312.4 至 315.1 毫秒，改后为 316.1 至 319.7 毫秒。详见 `final/blackbox9/paired-smoke/comparison.tsv`。另用 Chrome 从头连续播放该文件 60 秒，按刷新帧只读记录播放器实际绘制的画面时间。两版均观察到 1,800 个画面时间，最长更新间隔分别为 55.4 和 67.6 毫秒，无页面错误。该观察未复现单片冒烟的停顿，不能据此推断其成因或消除告警。见 `final/blackbox9/continuous/run.log`。

### 验证边界

- macOS 27.2.1 arm64、Chrome 159、Go 1.27.5。Windows 11 Pro 真机、Edge 159、Go 1.27.1，缓存、测试数据和安装包位于 E 盘。Windows 使用 Session 0 的真实菜单命令，未在交互桌面手点通知区。Mac 包仅本机签名，未经公证。
- 目录选择用隔离目录回调。导出走真实写入、提交、同名保护、回读和播放。Windows 拒绝对占用目录改名，改用句柄持有期改绑和释放后改名验证。POSIX 权限用例在 Mac 实测。未破坏真实输入，损坏映射和十分钟无响应码由逻辑回归覆盖。
- 双机使用单独 SSH 隧道从 Windows 助手连接 Mac 测试房间，Mac 端普通测试浏览器在停录前已退出。接收播放解码 36 帧及音频，1,288,850 字节，摘要匹配。发送页关闭后 38.304 秒已重连播放，认领恢复作者和删除权限，未占额外席位，重启绑定失效。见 `final/cross9/run.log` 与 `received.decode.log`。未接触生产服务。

## 历史记录 · 首次集成

以下保留当时输入、验收状态与包大小。第四轮提出的问题和新样片复测以上方第五轮记录为准，历史数据不计入本轮通过数。

### 基线与分工

集成工作树 `/Users/jackliu/apex-fps-mvp`，分支 `codex/desktop-helper-v07`，起点 `d5856133022ed93fa971b44a027e351bbebd6380`。主 Agent 与 3 个 Worker 并行，首批 01、02、03。按依赖分批接续，独立工作树和索引。主 Agent 接通共享入口、检查改动并复验。工作树快照保留在外接测试卷。两份原有未跟踪文档保持原样。

Chrome 159 实开原型并操作三个入口，见 `prototype/`。0.6.1 处理 B.mp4 会预先生成 274,636 字节 MP4，另一站读目录返回 409。基线主站 405 项、房间网页 179 项、两个 Go 竞态测试和 7 项冒烟通过。见 `baseline/`、`decisions.tsv`。

### 验收清单

| 票号 | 依赖 | 状态 | 实际结果 | 主要证据 | 手验 |
| --- | --- | --- | --- | --- | --- |
| V07-01 | 无 | PASS | B 逐次交火与复盘建议均为 11.84 至 33.84 秒。波形和枪声各 1,200 桶。分析不打开输出目录，无新增 MP4 | `evidence/01/` | 无需 |
| V07-02 | 无 | PASS | 13 份历史只列最近 10 份。A/B/C 各排一次。两站读取 206，替换后 409。更换目录和重授权使旧授权失效 | `evidence/02/history.log`、`evidence/02/guard-mac.log` | 无需 |
| V07-03 | 无 | PASS | 超时 32 秒后普通成员认领三条。错凭证及跨房被拒，房主不变，成员 2 人。中转池满时新上传返回 507，已有两份传完 | `evidence/03/real-claim.log`、`evidence/03/storage-recheck.log` | 无需 |
| V07-04 | 01、02 | PASS | A/B/C 分析后零 MP4，B 记录 14,840 字节，C 无候选。重启复用、损坏重试、撤权拒读通过。旧成片与清单保留，旧授权不恢复 | `evidence/04/real-queue.log`、`d04/upgrade.log` | 无需 |
| V07-05 | 04 | PASS | 4K 39 分 54 秒原录像有 22/19 段候选，记录 24,702 字节。放大 1,024 倍和微调 0.01 秒无推理。B 只存一段，双轨各 25.58 秒，起点相差约 13 毫秒 | `evidence/05/long-ui.log`、`evidence/05/av.json`、`evidence/05/release-final/` | 可选，裁边手感 |
| V07-06 | 01 | PASS | 已保存成片优先，暂存另存复用，失败可重试。上传、补传与供片中的文件保留。清理不动原录像和已保存成片 | `evidence/06/real-output.log`、`cacheguard/final-race.log`、`evidence/10/cache-1.log` | 无需 |
| V07-07 | 03、04、06 | PASS | 先停录、稳定中开启、手点历史、分析中关闭、换房、同房重开、重启、销房均零误发。有效新 B 只发一份。检查 18 项凭证未落盘 | `evidence/07/authorization-final.log`、`evidence/10/auto-credentials-final.log` | 无需 |
| V07-08 | 05、07 | PASS | 主站改到 0.80 秒，房间仍是 0.25 秒。发送端退出时已发 2,477,223 字节，助手传完 5,438,634 字节。接收端解码 142 帧及音频。手选上传、另存、过期认领、自删和切房均通过 | `evidence/10/walkthrough.json`、`evidence/08/share-final.log`、`evidence/08/room-throughput/` | 可选，波形进度 |
| V07-09 | 07 | PASS | AppKit 和 Win32 托盘菜单实际触发浏览器定位 B，刷新仅分析一次。托盘停止后两页同步。暂停、缓存、退出及重复启动已测 | `evidence/09/appkit-final.log`、`evidence/09/win-tray-final.log` | 可选，通知区操作 |
| V07-10 | 08、09 | PASS | 纯浏览器、跨机投递、升级、三端、包下载和整体验收通过。已更新 ADR 0016/0017、术语、设计沿革、使用指南与 CI 场景 | `evidence/10/`，详见下文 | 无需 |

### 复开与修复

- 02、06 修复同名替换、目录别名、授权证据丢失和缓存根目录被替换。切换目录不破坏在用租约。见 `evidence/02/alias-before.log`、`evidence/02/alias-final.log`、`cacheguard/before.log`、`cacheguard/final-race.log`。
- 03 修复排队等候超过 30 秒导致补传被拒的问题。投递独立续期，回收过期空占位，保留已有字节。四项三轮通过。见 `evidence/03/lifecycle-before.log`、`relay10/lifecycle-after.log`。
- 05、07 修复旧页面接管、历史时长缺漏、输出目录失效和旧录像改名误判。第 11 份历史录像改名、改时间均未误发。见 `handoff05/`、`duration05/`、`evidence/05/output-after.log`、`evidence/09/win-eligibility-after.log`。
- 08 修复超时后删除、切换房间进度、助手重连与房内速度统计。单房双房各切换五次，补传字节和实际速度一致。见 `multi08/two-rooms-after.log`、`evidence/08/room-ack/`、`evidence/08/reconnect-after.log`、`evidence/08/speed-after.log`。阶段日志索引保存在 `evidence/10/before-final-progress.md`。

### 最终验证与边界

- macOS 27.2.1、Chrome 159.0.8154.113。主站 453 项，房间网页 186 项。两个 Go 模块的 vet 和竞态测试通过。A/B/C 校验及 8793 工作树核对通过。冒烟 7/7，全量 12/12，INP P95 48 毫秒，拖动 P95 16.7 毫秒，零停顿。真实导出与 4 项浏览器端到端场景通过。见 `evidence/10/` 下的 `*-release.log`、`judge-release.json`、`v07-release-e2e.log`、`build-test.log`。
- 复盘房直传、临时断线、媒体恢复、缓存与版本切换均通过，见 `evidence/10/room-baseline/`、`presence-fixed.log`、`room-regression/` 和 `independent/`。CI 配置已在本地检查，未触发远端任务。
- Windows 11 Pro 10.0.26300、Edge 159.0.4402.78。真机默认测试 107 项通过、8 项跳过，其中 4 项另启实测通过。余下 4 项是只读 POSIX 权限、两项 Windows 不允许的占用中目录改名、仅 Mac 有的长 MKV，均在 Mac 验证。见 `evidence/09/` 下的 `win-all-final.log`、`win-optins.log`、`win-autoroom-retest.log`、`win-tray-final.log`。
- 同机多进程分别使用四个 Chrome、四个 Edge。见 `evidence/08/room-throughput/`、`evidence/09/win-room-throughput.log`。两台真机另经 SSH 回环转发，Windows 助手在普通浏览器退出后向 Mac 隔离房间投递，收发 274,636 字节摘要一致。Mac Chrome 播放解码 36 帧并检测到音频。离线超过 30 秒后重新认领、自删成功。见 `evidence/10/dual/cli07/run-final.log` 和同目录 `received.mp4`。
- 托盘调用系统菜单命令，目录选择使用隔离测试回调。未在 Windows 用户桌面手点通知区。Mac 测试包仅本机签名，未经公证。未连接实际用户房间或运营服务器。未改动系统网络。
- 最终测试包在 `/Volumes/ApexV07Lab/root/desktop/`，Mac arm64 ZIP 为 25,370,865 字节，Windows x64 EXE 为 42,235,392 字节。补丁、原始输入副本和校验值在 `evidence/10/`。补丁基于上述起点，已在独立索引试还原，不含两份原有未跟踪输入文档。
