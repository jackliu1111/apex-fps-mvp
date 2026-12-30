# 桌面助手 v0.7 设计方案

> 2026-12-29 定稿。取代 2026-12-28 早期探索草稿（初稿已归档于本地分支 `archive/desktop-helper-v07-draft-20261228`）。现有 v0.6.1 职责与交接契约见 [0.6.1 架构与交接契约](desktop-helper-plan.md)，产品术语以 [CONTEXT.md](../../CONTEXT.md) 为准。

> [并行开发票与逐票汇报规则](desktop-helper-v0.7-tickets.md)规定开发顺序。P1 至 P4 表示功能范围。首批并行开发分析、目录队列和服务端认领。主站按需保存提前验收，无需等待自动上传完成。

## 1. 核心目标与第一性原则

### 解决什么问题

v0.6.1 将「房间自动剪辑」与「本机剪辑（试用）」做成了互斥双模式，停录后会把所有候选片段预先切出 MP4 写盘，导致大量未筛选碎文件堆积在磁盘中，且主站与复盘房分别维护目录权限并互相锁死。

v0.7 将整套链路收敛为一条规则：**后台持续分析并只记时间段，默认留一道手选把关，按需切出；开启自动上传后由桌面助手在后台持续直传目标复盘房，所有重界面依托浏览器承载。**

### 界面第一性原则：非用户操作隐藏在底层

v0.7 所有界面只暴露 3 类信息，其余底层机制一律藏在实现中，不做成按钮，也不写成说明文案：

1. **真实用户操作**：选择或更换监听目录、点击任务栏文件、在音频轴上选中/忽略/微调候选片段、手动「上传到房间」、手动「保存到本机」、切换或清理缓存。
2. **状态按钮**：「自动上传」开关（含目标房间绑定与同步高亮）、暂停/继续监听、复盘房顶栏「去主站选片」外链（带 `?room=<id>`，连接助手时附带 `&helper=<addr>`）。
3. **文件阶段与进度**：左侧任务栏文件名与当前阶段百分比（`未分析`、`分析中 55%`、`2 段待选`、`上传 48%`、`已上传 3/3`、`原录像不可用`、`失败`）及底部细进度线；标题侧阶段胶囊；上传时绿色进度条直接画在同一根音频轴对应选区上。

**明确藏入底层、不在界面出现的内容**：

- 内部存储概念与说明：「轻索引」「多少 KB」「0 废片」「发房暂存区」「按需切出不落盘」「离房 10 分钟回收」「复用助手分析结果无需重跑」。
- 模式互斥与教学文字：0.6.1 的「本机剪辑（试用）」开关与互斥提示、音频轴下方图例与「点击切换片段」提示、底栏常驻存储说明条。
- 底层技术打断弹窗：独立的「开始分析」按钮（点击「未分析」旧录像即自动分析）、原画快切关键帧前移二次确认框、独立的「后台上传交接确认清单」。

### 明确不纳入 v0.7 的范围

- 不做「回整局往前补看 30 秒」与跨人补画面请求协议（现有 `room-cut-v3` 前后留白已够用）。
- 不做单文件手动划分多局的嵌套管理。
- 不做「提供者勾选允许队友另存」软权限开关。
- 一期不做独立桌面应用窗口（如 WebView2 / Electron 壳），延续 [ADR 0016](../adr/0016-optional-local-helper-sidecar.md) 轻量回环架构，依托浏览器做全部看片与选段界面。
- 不破坏纯浏览器零安装基线及主站（`COOP+COEP`）与复盘房（无 `COOP+COEP`）的跨站隔离边界（[ADR 0015](../adr/0015-workspace-direct-upload-and-storage-lifecycle.md)）。

## 2. 端到端闭环与状态归属

### 单一后台管线

取消 v0.6.1 互斥双模式，也合并原先分离的 `watch`（主站只读）与 `room-auto-cut`（房间读写 `ApexLocalCut/`）两个目录作用域，统一收敛为**单一只读录像监听目录**：

```text
选择录像监听目录（只读，助手唯一持有，主站与复盘房共享视图）
  ├─ 存量历史录像（最近 10 份）─→ 任务栏列为「未分析」，用户点击时按需分析
  └─ 开启后新停录的原录像 ─→ 后台自动录像分析（底层仅写轻量记录，0 MP4 落盘）
       ├─ 默认（自动上传 = 关）─→ 进入任务栏「待选」
       │    └─ 浏览器内音频轴手选 ─→ 点「上传到房间」或「保存到本机」─→ 仅对选片按需切出
       └─ 自动（自动上传 = 开且已绑目标房间）─→ 仅对开启后新停录完成分析的录像
            └─ 助手后台按需切出并经独立投递通道自动上传至目标复盘房
```

### 自动上传、关页续航与重连身份保持

1. **桌面助手是「自动上传」与「目标房间绑定」的唯一真相源**。托盘菜单、本地选片工作区和复盘房都直接读取助手状态，三端同步显示 `自动上传中 · #房号`。
2. **两种绑定入口共用同一状态**：
   - 在**复盘房网页**点顶栏「自动上传」：免输入，网页直接把当前房间与作者身份交给助手绑定开启。
   - 在**桌面助手托盘**点「自动上传」：未绑房时拉起浏览器极简绑定框，粘贴队友发来的邀请信息（含房间号与口令）和记住的昵称即可开启。
3. **按停录时的授权判断自动上传资格**。每次开启生成新的内存绑定，关联目标房间与生效时刻。助手仅为有证据表明在该绑定生效后停录的新录像记录这次绑定。文件稳定检测完成、任务入队、分析结束的时间均不能单独证明停录时间。开启前已停录、历史点选、停机期间发现或时序无法判定的录像都留待手选。开始裁剪、发出分片、重试和提交前复核绑定。换房、停止或绑定失效时取消旧绑定的自动任务。即使重新开启同一房间也不得补发。已成功投递的片段保留。手动上传由用户单独指定目标，不能随自动绑定改投。
4. **关闭网页继续后台上传**：只要助手保持运行且目标房间仍有效，关闭复盘房网页或整个浏览器后，助手继续在后台自动分析新停录的录像、切出并上传至已绑定的复盘房。满足以下任一条件立即停止并解绑：
   - 用户在托盘或任意网页手动点击停止「自动上传」；
   - 目标复盘房已销毁或过期（服务端返回失效）；
   - 桌面助手重启或退出（重启默认不恢复旧房间自动上传，防止隔天单排误发）。
5. **重新连接复盘房时保持原用户归属**（解决关页超时丢身份问题）：
   - 桌面助手使用复盘房现有的**独立投递通道**（`POST /api/rooms/{id}/ingest`，不占用 6 人观看席位、不在在线成员栏产生分身），并在内存中保存该投递会话对应的认领凭证（不写盘，重启清空）。
   - 若玩家关闭复盘房网页超过 30 秒重连宽限期后再重新打开同一复盘房，且浏览器已连接本机桌面助手，网页自动携带助手提供的同房间投递认领凭证向服务端认领归属。
   - 服务端为普通成员提供独立的同房认领流程。仅复用 [workspace.go](../../review-room/workspace.go) 中的 `claimedBy` 与片段归属更新逻辑，禁止通过房主交接取得额外权限。服务端校验凭证、目标房间与当前席位后，将该投递会话的 `claimedBy` 及此前后台上传的所有复盘片段 `Uploader` 统一归属到当前重新连接的新席位，并延续原昵称。玩家回来后在「我分享的」筛选中可见全部后台上传片段，并保留删除与管理权限。

## 3. 按钮与三处入口分工

全产品依托浏览器呈现视频预览与音频轴，桌面助手仅保留系统托盘菜单。全部控件严格限制在下表范围内：

| 按钮或状态项 | 归类 | 桌面助手托盘 | 本地选片工作区 `site/` | 联机复盘房 `review-room/` |
| --- | --- | --- | --- | --- |
| 选择或更换监听目录 | 用户操作 | 顶层菜单项（显示目录名） | 左侧栏顶部（复用现有入口） | 助手弹窗内 |
| 暂停 / 继续监听 | 状态按钮 | 顶层菜单项 | 不重复放 | 不重复放 |
| 自动上传 | 状态按钮 | 常驻（未绑点开输邀请，已开显 `#房号` 点即停） | 常驻（不再仅开启时顶栏亮显 `#房号`，可直接开关） | 顶栏常驻（一键绑本房，开启后精简显示 `自动上传中`，完整房号与停止提示放 `title`） |
| 文件任务栏（文件名 + 阶段进度） | 进度 + 选择 | 最近 5 条（点任意条跳浏览器打开该文件） | 左侧常驻任务栏 | 不内嵌（点「去主站选片」跳主站） |
| 播放 / 选中 / 忽略 / 调边界 | 用户操作 | 不放（依托浏览器） | 右侧播放器与单一音频轴 | 不内嵌（在主站完成） |
| 音频轴直接变绿进度 | 进度反馈 | 不放 | 直接叠加在音频轴选区上 | 不内嵌（房内保留标题侧阶段胶囊） |
| 上传到房间 | 用户操作 | 不放 | 右侧右下角 | 不内嵌（跳主站选片并携带 `?room=`） |
| 保存到本机 | 用户操作 | 不放 | 右侧右下角 | 不放（房内只聚焦看片与分享） |
| 更换缓存目录 / 清理缓存 | 用户操作 | 托盘「缓存」子菜单（仅这 2 项） | 顶栏「缓存」弹窗（仅这 2 项） | 助手弹窗内独立展示「桌面助手缓存」与「浏览器接收缓存」两行（不搬运 DOM） |
| 打开本地选片 / 打开复盘房 / 退出 | 快捷入口 | 托盘固定菜单项 | 复用现有顶部导航 | 复用现有顶部导航 |

### 各入口界面约束

1. **桌面助手托盘菜单**：复用现有 [tray_darwin.go](../../local-helper/internal/helper/tray_darwin.go)（AppKit `NSMenu`）与 [tray_windows.go](../../local-helper/internal/helper/tray_windows.go)（Win32 `TrackPopupMenu`），仅包含上述 6 组菜单项。点击任意录像名直接拉起或聚焦浏览器打开本地选片工作区并定位到该文件；点击「未分析」旧录像自动开始分析。
2. **本地选片工作区（`site/`）**：保持 [ADR 0011](../adr/0011-always-split-sidebar-intake.md) 浅色默认左右分栏。左侧任务栏每行只显示文件名、时长、阶段状态与 2.5 px 底部进度线（仅 `失败` 行附单个 `重试` 按钮）。右侧播放器下方只保留一根对标 [waveform-renderer.mjs](../../site/waveform-renderer.mjs) 的音频波形轴；触发上传后，绿色进度条与绿色波形柱直接从左到右覆盖在该音频轴对应区间上，标题侧同步显示阶段胶囊（如 `上传 2/3 · 48% · 13.6 MB/s`）。
3. **联机复盘房（`review-room/web/`）**：彻底回归纯共享看片，不再内嵌私有本机选片工作区（移除 `#roomWorkspace` 与 `#roomPick`），也不再保留房内纯浏览器剪辑弹窗与目录监听（已移除 `#autoCut` / `#cutDialog`，服务端改用极简 `site.RoomCutAssets` 仅嵌入 5 个共享 JS 模块共 53,332 字节，摘除 31.66 MiB 的 ONNX/WASM/`mediabunny`）。无论是否连接桌面助手，顶栏均呈现「清单」「上传整段」「去主站选片」（自动携带 `?room=<id>`，连接助手时附带 `&helper=<addr>`）与「自动上传」；空房舞台主按钮为「上传整段」与「去主站选片」。主站 `site/` 仍 100% 保留纯浏览器零安装剪辑与导出能力。右侧**复盘清单**始终保持 100% 全员共享语义。助手弹窗独立展示「桌面助手缓存」与「浏览器接收缓存」两行（助手未设置磁盘缓存目录时明确禁用助手清理按钮，不与浏览器缓存混用或搬运 DOM）。后台有任务运行时，仅在房间标题侧显示单颗阶段胶囊，空闲时隐藏。

## 4. 底层数据契约与并发边界（隐藏在界面之下）

### 4.1 跨源只读目录授权模型

- 合并原 `ScopeWatch` 与 `ScopeRoomAutoCut` 为单一只读 `ScopeWatch`，取消 [offline_queue.go](../../local-helper/internal/helper/offline_queue.go) 的单 Origin 独占锁（避免主站 `www.fpslocalcut.top` 与复盘房 `review.fpslocalcut.top` 互报 `409`）。
- 目录授权归桌面助手本机持有，经 `AllowedOrigin` 白名单与会话 `X-Helper-Token` 向两个网页同步暴露只读任务栏、原录像分片读与 SSE 状态事件；更换目录必须经本机原生文件夹选择器确认，并递增 `watchRevision` 通知所有旧连接刷新。

### 4.2 轻量分析记录与体积预算（助手私有目录）

每份原录像在助手私有目录保存一份小型 JSON（原子替换写盘），**只存不可变分析事实与已产出索引，绝不跨页共享临时选片勾选状态**：

| 字段组 | 内容与约束 |
| --- | --- |
| **原录像引用与版本证据** | 目录授权 ID、助手文件 ID、相对路径、文件大小、修改时间、`首/中/尾 64 KiB` 抽样校验、视频时间原点与总时长。毫秒级校验，不对 30 GB MKV 做全量哈希；网页只拿不透明文件标识，绝不向复盘房泄露本机绝对路径 |
| **双粒度候选结果** | 同时保存原始逐次交火候选（供主站微调）与合并扩边后的复盘建议候选（`room-cut-v3`，供复盘房选段与自动上传），状态区分 `unanalyzed` / `analyzing` / `ready` / `empty` / `failed` |
| **定长波形与枪声包络** | 固定上限降采样数组（最多 `2,000` 桶，记录音频振幅与枪声峰值强度，单份 JSON 控制在 `50 KB` 以内），确保网页打开即秒绘音频轴；主站仅选片/微调边界时零重算，仅用户主动改模型阈值或切音轨时才按需重分析 |
| **已交付事实索引** | 已上传至指定房间的片段记录（含 `roomId`、`clipId`、`requestedRange`、`actualRange`、`fingerprint`）与已保存成片引用。**「当前勾了哪几段准备发」留在各自网页会话内存内**，消除主站与复盘房双开覆盖同一 JSON 的并发写冲突 |
| **凭证隔离** | 房间口令、投递令牌与认领凭证仅驻留助手内存，绝不写入分析记录文件 |

原录像缺失、目录权限撤销或版本证据变化时，立即停止读取与上传，任务栏标为「原录像不可用」。

**任务与页面的边界**

- 每份原录像按版本独立排队。连续停录不能覆盖前一任务。两个页面同时点击同一版本只触发一次分析。任务失败可以单独重试。无候选时显示「无候选片段」，仍可播放原录像。
- 网页只共享分析结果、任务进度和已交付事实。当前选片、忽略决定、未提交的边界调整分别保留在各页内存中。取消勾选不等于忽略。上传进度按房间、原录像版本与实际提交的选区对应。
- 先用摘要绘制全局波形。用长录像验证放大后能否微调边界。若摘要分辨率不足，仅解码可见区间的音频，保留现有模型结果。微调与缩放均不得触发完整推理。

### 4.3 按需裁剪执行端、暂存复用与回收

1. **按需裁剪在哪一端执行**：
   - **手动选段上传 / 保存（网页活跃）**：在当前浏览器页执行快速拷贝（[packet-copy.mjs](../../site/packet-copy.mjs) / [browser-export.mjs](../../site/browser-export.mjs)），通过助手 `/local-api/staging/writes` 流式写入助手私有暂存区（保存到本机时直接写入用户选定的输出目录），避免每次手选等待无头浏览器冷启动。
   - **自动上传（可能无浏览器页面）**：由桌面助手后台隔离浏览器进程（沿用 [offline_runner.go](../../local-helper/internal/helper/offline_runner.go)）完成分析后，直接在该会话内将候选片段快切写入助手私有暂存区，再由 Go 助手经复盘房投递通道分片上传。
2. **默认原画快切不弹窗**：快速拷贝接受关键帧自然对齐，底层记录 `requestedRange` 与 `actualRange`，不弹技术确认框；遇容器或编码不兼容快切时沿用现有静默重编码回退。单段超过 2 GB 或房间达 128 段时停止投递。
3. **产物复用与暂存租约**：
   - 按「原录像版本 + 请求范围 + 音轨 + 导出模式」复用：优先复用已校验的**已保存成片** → 其次复用未过期的暂存成片 → 未命中再按需裁剪；已有暂存成片再点「保存到本机」时直接落盘输出目录，无需重剪。
   - 助手私有 `staging` 暂存与上传队列独立实现在 `local-helper/internal/helper/staging*.go`（`staging.go`、`staging_api.go`、`staging_ingest.go`、`staging_transfer.go`、`staging_write.go`），支持手选片段与自动上传片段统一由助手后台续传。旧版 `room_upload_*.go` 仅作历史遗留待第二批清理。
   - 正在上传、补传或活跃供片的暂存文件持有引用计数租约，防止自动清理误删；无占用且房间解散或超过 10 分钟宽限期后静默回收；助手重启清扫带标记的过期暂存文件。
4. **接收缓存与已保存成片**：
   - 保存到本机沿用 [ADR 0006](../adr/0006-directory-only-export.md)，仅写入流成功关闭记为**已保存成片**，清理缓存永不触碰。
   - 接收缓存与服务端 30 GB 中转池完全沿用 [ADR 0015](../adr/0015-workspace-direct-upload-and-storage-lifecycle.md) 与 [复盘房缓存规则](../../review-room/README.md#清理本机复盘缓存)。用户点「清理缓存」时跳过活跃房间，并在底层一并回收无占用暂存。

## 5. 已有实测证据（基于 `d585613` 基线）

以下结论来自真实浏览器与[标准样片目录](../../tests/fixtures/CATALOG.md)的独立验证：

| 实验项 | 已证实结果 | v0.7 落地需补验 |
| --- | --- | --- |
| **零落盘记录 + 按需出片** | Chrome 159 读取 60 秒 `B.mp4`，先仅写时间段记录；重选同原录像后直接跳播且未再请求 ONNX 推理，最后按需导出 1 段 `274,636` 字节 MP4 | 定长 2,000 桶波形摘要还原、助手重启恢复任务栏、30 GB MKV 抽样校验耗时 |
| **快速拷贝关键帧偏移** | `B.mp4` 请求 `11.84 – 33.84s`，快速拷贝实际输出 `8.32 – 33.90s`（前移 `3.52s`） | 静默快切记录 `actualRange` 与重编码回退完整回归 |
| **多进程传输与隐私边界** | 3 独立 Chrome 进程直连与中转接收文件 SHA-256 均与发送端一致；未授权、无候选、停止后的新录像均未静默新增房间条目，文件移走阻止分享 | 关页后助手持续自动上传、超时重连后 `claimedBy` 原用户身份与作者归属认领、多房间切换解绑 |

## 6. 功能范围与验收

实际执行按[开发票依赖表](desktop-helper-v0.7-tickets.md)调度。先交付 P1 和 P3 中的本地选片与按需保存。P2 的服务端认领可以从第一批独立开工。每票完成即在当前对话汇报，继续调度下一张无阻塞的票。

| 阶段 | 交付单元 | 涉及核心模块 | 独立验收闸门 |
| --- | --- | --- | --- |
| **P1 · 助手底座与单一只读目录** | 合并只读监听目录与跨源只读任务栏、拆出「仅分析不落盘 + 定长波形与双粒度候选」、存量最近 10 份标「未分析」按需分析 | [site/recording-cut.mjs](../../site/recording-cut.mjs)、[site/room-candidates.mjs](../../site/room-candidates.mjs)、[local-helper/internal/helper/offline-worker.mjs](../../local-helper/internal/helper/offline-worker.mjs)、[local-helper/internal/helper/offline_queue.go](../../local-helper/internal/helper/offline_queue.go)、[local-helper/internal/helper/offline_session.go](../../local-helper/internal/helper/offline_session.go)、[local-helper/internal/helper/offline_api.go](../../local-helper/internal/helper/offline_api.go)、[local-helper/internal/helper/server.go](../../local-helper/internal/helper/server.go) | `go test -race` + `B.mp4` 零 MP4 落盘分析与跨重启恢复 + 主站与复盘房双 Origin 并发读不报 409 |
| **P2 · 后台自动上传、暂存续传与重连身份保持** | 助手绑定目标房间投递会话（关页继续传、解散/重启解绑）、暂存区 `staging` 作用域与租约回收、复盘房服务端 `claimedBy` 重连身份与片段归属认领 | [review-room/workspace.go](../../review-room/workspace.go)、[review-room/clips.go](../../review-room/clips.go)、[local-helper/internal/helper/room_upload_api.go](../../local-helper/internal/helper/room_upload_api.go)、[local-helper/internal/helper/room_upload_queue.go](../../local-helper/internal/helper/room_upload_queue.go)、[local-helper/internal/helper/cache_lifetime.go](../../local-helper/internal/helper/cache_lifetime.go) | `review-room` & `local-helper` `go test -race` 覆盖关页持续自动上传、超 30 秒重连认领原作者权限与删除权、暂存租约防误删 |
| **P3 · 浏览器界面统一（主站 + 复盘房）** | 主站免重算载入、单一音频轴直接变绿进度与常驻自动上传开关；复盘房回归纯看片、顶栏「自动上传 + 去主站选片」外链（带 `?room=`）及独立双行缓存弹窗 | [site/review-workspace.mjs](../../site/review-workspace.mjs)、[site/waveform-renderer.mjs](../../site/waveform-renderer.mjs)、[site/selection-timeline.mjs](../../site/selection-timeline.mjs)、[site/local-helper-client.mjs](../../site/local-helper-client.mjs)、[site/browser-export.mjs](../../site/browser-export.mjs)、[review-room/web/room-recordings.mjs](../../review-room/web/room-recordings.mjs)、[review-room/web/room-deliveries.mjs](../../review-room/web/room-deliveries.mjs)、[review-room/web/room-local-helper-ui.mjs](../../review-room/web/room-local-helper-ui.mjs)（注：原 `local-cuts-ui.mjs` 与 `assistant-uploads.mjs` 已移除并由当前模块替代） | `npm run test:unit` + 真实 Chrome 回归验证音频轴变绿、手选零废片与三端状态同步 |
| **P4 · 原生托盘总控** | 托盘 6 组极简菜单（监听目录、暂停/继续、自动上传与绑定跳链、最近 5 条文件名与进度直达工作区、缓存子项、退出） | [local-helper/internal/helper/tray_darwin.go](../../local-helper/internal/helper/tray_darwin.go)、[local-helper/internal/helper/tray_windows.go](../../local-helper/internal/helper/tray_windows.go) | macOS 与 Windows 托盘菜单单测与真机联动验证（点击文件名直达工作区、点击自动上传完成绑定与同步显示） |

### 架构决策文档衔接

本方案在既有 [ADR 0006](../adr/0006-directory-only-export.md)、[ADR 0007](../adr/0007-decouple-clip-selection-from-exclusion.md)、[ADR 0011](../adr/0011-always-split-sidebar-intake.md)、[ADR 0012](../adr/0012-watch-folder-subordinate-analysis.md)、[ADR 0015](../adr/0015-workspace-direct-upload-and-storage-lifecycle.md)、[ADR 0016](../adr/0016-optional-local-helper-sidecar.md) 与 [ADR 0017](../adr/0017-review-room-continuity.md) 之上演进。P1 / P2 实施时将同步修订 ADR 0016 的目录作用域与暂存区条目（合并 `watch` 与 `room-auto-cut` 为单一只读监听目录，新增助手私有 `staging` 作用域与投递会话重连认领）。
