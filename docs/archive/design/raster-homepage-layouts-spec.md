# Apex Local Cut · RASTER/27 合并主页四套架构级布局蓝图（Layout A / B / C / D）

> 文档定位：**RASTER/27 主题保留前提下的 4 套结构级主页布局工程规范**（供 `layout-a`、`layout-b`、`layout-c`、`layout-d` 并行落地）。  
> 架构前提：**Route A 多页同壳、零共享状态**（统一顶栏 `主页 / 本地选片 / 联机复盘 / 模型实验室`，本地选片与联机复盘零共享运行时状态，仅通过工作区手动「传至复盘房」单向交接）。  
> 核心目标：彻底解决现网与初版原型「首屏堆叠窒息、盒子泛滥、视频与霓虹粉边界互撞」的排版缺陷，在 **100% 保留 RASTER/27 视觉基因与像素动效** 的前提下，做出 **第一眼干净、通透、震撼，下页信息清晰完整** 的 4 种截然不同布局架构。

---

## 1. 现网 RASTER/27 页面诊断：主题本身很酷，为什么旧布局显得丑且乱？

逐行核查仓库现网 `site/landing.html`、`site/landing-raster.css`、`site/landing-raster.mjs` 与 `review-room/web/index.html`、`review-room/web/raster.css` 后，问题根本不在 `#F3ACF0` 钠粉或点阵粒子动效，而在于 **5 个具体的排版架构失误**：

| 编号 | 现网代码实证 | 导致的视觉灾难 | 本次 4 套布局的硬性纠偏规则 |
| --- | --- | --- | --- |
| **D1** | `site/landing.html:55–132` 首屏垂直连塞 **6 层水平带**：顶栏 `60px` → `raster-meta-strip` → `landing-hero-canvas`（240px）→ `raster-kpi-row`（4 格竖线框）→ `hero-center`（H1 + 段落 + 白框按钮组）→ `workbench-shell` | 在 `1440×900` 和 `1280×800` 上，**首屏没有任何呼吸留白**；视频窗被视口底边腰斩在 `y ≈ 580px`，呈现极廉价的「半截露头」感。 | 首屏实行 **严格像素预算（Viewport 1 Budget）**。KPI 条、4 色卡片、对比表、38s 实录 **全部逐出首屏下沉至下页**；视频要么完整落于首屏（B），要么作为纯粹下页全幅影院或受控地平线出现（A/C/D），**绝对禁止半截腰斩**。 |
| **D2** | `site/landing-raster.css:471–476` 把 `.workbench-shell` 放进 `.container` 居中盒子，四周被 `#F3ACF0` 钠粉紧密包围 | 亮粉边框贴着高对比 Apex 实机画面触发**同时对比色偏**，让游戏画面发灰发脏，同时显得像“粉底上贴了个黑贴纸”。 | **色彩舞台隔离法则（Surface Band Isolation）**：凡承载真实游戏录像与交互演示的区域，必须通过 **全幅水平色带切换（100vw Ink `#0A0A0A`）** 或 **全高建筑分栏（Ink 右半屏）** 彻底脱离钠粉包围，实机画面四周只能有纯净暗墨 `#0A0A0A`。 |
| **D3** | `site/landing-raster.css:897–931` 与 `review-room/web/raster.css:875–890` 在 `#F3ACF0` 钠粉底上硬贴 **4 块高饱和实心彩色厚框卡**（粉 `#D873B3` / 绿 `#2BA676` / 紫 `#A98BF7` / 蓝 `#2370E8` + `2px solid #0A0A0A`） | 饱和度互相打架，视觉噪音极重，像低精度广告传单，完全破坏了瑞士网格的克制高级感。 | **禁止 4 色大色块卡片墙**。信息与规格一律用 **1px 瑞士发丝线（Hairline Rules）+ 留白 + 位图数字（Bitmap SVG）+ 单色反白** 排布；4 轨语义色仅允许出现在 **数据层**（音频波形层、激光笔/画笔笔迹、状态微点、智能光标拖尾）。 |
| **D4** | `site/landing.html:118–126` 联机复盘仅缩在主按钮旁一颗白色小框（`创建复盘房 / 加入复盘房`）；而 `review-room/web/index.html:45–175` 又完整复制一遍大字 + KPI + 表单 + 4 色卡 | 合并时如果把两套页面原样堆叠，用户既看不懂「本地选片 vs 联机复盘」各自核心优势，也看不懂「零共享状态 + 传至复盘房」的接力逻辑。 | 四套方案各自用**不同的空间拓扑**清晰呈现双工具平权/接力关系，并让**两个真实交互 Demo**（选片波形候选 + 复盘慢放/画笔/激光笔）都得到宽敞、无挤压的展示舞台。 |
| **D5** | 初版原型曾给点阵粒子画布套黑框或过多 `2px` 嵌套线框 | 破坏了原版 `landing-raster.mjs` 最迷人的视觉签名——**黑色像素点阵直接悬浮呼吸在 `#F3ACF0` 钠粉纸面上**。 | 点阵粒子 `<canvas>` **永远直接悬浮于 `#F3ACF0` 钠粉底（`ctx.clearRect` 透明底）**，严禁加黑框、严禁加外边框盒子。 |

---

## 2. 世界级一手布局参考调研（8 大标杆提炼）

以下 8 个一手标杆专门针对 **瑞士网格、高饱和单色底、极简留白比例、非对称排布、双产品门户、以及强色相表面如何优雅过渡到暗黑视频舞台** 进行结构拆解：

| 标杆体系 | 一手设计语言与结构特征 | 直接转化为本项目的 RASTER/27 布局法则 |
| --- | --- | --- |
| **1. Swiss International Typographic Style**（Josef Müller-Brockmann / Armin Hofmann） | 严格 12 列数学网格 + **刻意空置整列作为负空间**（如 1–4 列锚定目录/元信息、5–7 列纯留白、8–12 列大标题）；左对齐非齐行（Flush-left, ragged-right）；用 1px 发丝线替代阴影和卡片边框；首屏维持 **40% 内容 / 60% 负空间** 比例。 | 支撑 **Layout A（瑞士海报巨幕）** 与全部 4 套方案的网格秩序：彻底抛弃“每列填满卡片”的平庸 SaaS 思维，把 `#F3ACF0` 钠粉大片留白本身当成昂贵的建筑材质。 |
| **2. Nothing (`nothing.tech`)** | 标志性点阵显示字体（`NDot`）直接作为页面建筑骨架；整页在纯白/工业灰与纯黑 `#000000` 之间采用**刀切式全幅水平色带切换（Hard-Cut Band Transitions）**；巨量宣言式留白与机械扫描微交互。 | 验证「**浮空点阵字 + 硬切全幅黑底媒体带**」是顶级工业设计语言：钠粉负责品牌冲击与宣言，刀切至 `#0A0A0A` 暗墨后立刻进入安静的实机视频区。 |
| **3. Teenage Engineering (`teenage.engineering`)** | 硬件说明书式瑞士细线规格表、等宽表格式数字（`tabular-nums`）、极端字号反差（微标签 vs 巨型标题），并在洁净平面与吸光纯黑媒体块之间果断切换以突显硬件与波形。 | 支撑 **Layout B & C** 的规格排布与硬件控制感：把 `0 BYTE`、`WEBCODECS`、`0.25×–2×`、`6P SYNC` 做成精密仪器的刻度标尺，而非花哨营销卡片。 |
| **4. Panic / Playdate (`play.date`)** | 高饱和单色（标志性亮黄 `#FFC600`，与本项目 `#F3ACF0` 钠粉在视觉心理学上完全同构）大面积铺陈，但**严格与产品演示中性舞台分带隔离**；短促自信的句号短句标题 + 1-bit 锐利像素图形。 | 证明高饱和荧光底完全可以做出高级质感——关键在于**高饱和区只留给极简排版与 1-bit 点阵图形，视频/屏幕演示则独立分舞台**。 |
| **5. Studio Dumbar & Werkplaats Typografie** | 极端字号对比、外露的清晰结构分割线、高纯度单色整块切片、打破对称的左右非对称体量分配（如 42/58 或 19/81 垂直脊柱），让动态排版直接长在画布上而非关在框里。 | 支撑 **Layout B（42/58 建筑双面屏）** 与 **Layout D（19/81 左侧固定导航脊柱）** 的破格张力。 |
| **6. Figma Dual-Product Homepage (`figma.com`)** | 双产品（Figma Design + FigJam）首屏架构权衡：若强行在首屏塞两个全尺寸交互界面会造成认知过载与画面缩水；**策略一**是用极简 Tab 切换保住单一超大舞台精度，**策略二**是首屏先做清晰双入口分流，下页分章展开两个完整舞台并用接力流串联。 | 精确指导我们的 4 套分化：A/B 采用**单超大舞台双模切换（`mountDualDemo`）**保住首屏/次屏震撼度；C/D 采用**独立双全幅影院章节（`mountClipDemo` + `mountRoomDemo`）**让两个工具各享 100% 宽度。 |
| **7. Linear & DaVinci Resolve / Runway** | 深邃暗墨 `#0A0A0A` 舞台承托高精度媒体与 UI，外框仅用极细低对比 1px 描边；Runway 式全幅暗黑视效地平线提供第一眼“真实运行感”而不干扰文字阅读。 | 支撑 **Layout D 首屏底部暗墨遥测视效带** 以及 4 套方案中所有暗墨影院带的色准隔离。 |
| **8. Ableton & Descript** | 面向音视频创作者的极短动宾句式 + 将波形/时间轴作为第一认知锚点，用真实快捷键（`I / O`、`← / →`、`P`、`B`）直接建立专业工作流信任。 | 支撑 4 套方案中紧贴实机舞台的 **3 步微操作逻辑条（Micro-Workflow Strip）**，让用户一眼看懂怎么用。 |

---

## 3. RASTER/27 不可违背的共同底线与 Prototype Shell 契约

所有 4 位布局开发者（`layout-a`..`layout-d`）必须严格遵守以下共享规范，**不得越界修改共享壳或破坏主题**：

### 3.1 保留的 RASTER/27 视觉与动效 DNA
- **核心三表面色**：钠粉 Sodium `--r-sodium: #F3ACF0`、暗墨 Ink `--r-ink: #0A0A0A`（次暗 `--r-ink-elev: #141417`、`--r-ink-panel: #1A1A1F`）、纯纸白 Paper `--r-paper: #FFFFFF`。
- **电光蓝步进擦除主按钮**：复用 `host.css` 的 `.r-wipe-btn`（`#0A0A0A` 底 `#F3ACF0` 字，悬停 `steps(6)` 从左到右擦除为 `#2370E8` 电光蓝 + 白字）。
- **几何纪律**：全站严格 `0px` 直角、`1px` 瑞士发丝线（大区块分界可用 `2px solid #0A0A0A`）、**零卡通硬阴影、零渐变、零圆角**。
- **浮空点阵粒子画布**：使用 `ctx.mountFloatingDotCanvas(canvas, captionEl, opts)` 直接放在 `#F3ACF0` 钠粉底上，**严禁给画布加黑底或盒子边框**。
- **位图 SVG 字标/数字**：在节点上使用 `data-px-text="01"` 或 `ctx.createBitmapSvg(...)` 并调用 `ctx.hydrateBitmapSlots(root)`。
- **智能光标像素拖尾与步进显现**：在所有视频/深色演示舞台及悬浮交互区加上 `data-suppress-trail` 属性，保证光标只在钠粉/纸白留白区留尾迹、不遮挡视频准星；标题可用 `.reveal-text`。

### 3.2 严格工程与 CSP 纪律
- **文件隔离**：每位 Builder 仅编辑自己的 `site/proto-layouts/layout-<id>.mjs` 和 `site/proto-layouts/layout-<id>.css`，CSS 类名严格加作用域前缀（`.la-*` / `.lb-*` / `.lc-*` / `.ld-*`），绝不污染全局选择器或 `#proto-header` / `#proto-switcher`。
- **零内联样式（CSP 强制）**：严禁在 HTML 模板字符串里写 `style="..."` 属性，严禁插入 `<style>` / `<script>` 标签；动态样式仅通过 CSS 类或 JS `el.style.*` 设置。
- **统一视口基准**：共享顶栏高度 `--proto-header-h: 56px`。因此首屏可用净高度为：
  - `1440×900` 桌面基准：**`844px`**（`calc(100svh - 56px)`）
  - `1280×800` 笔记本基准：**`744px`**（`calc(100svh - 56px)`）
  - 底部悬浮切换器 `#proto-switcher` 固定居中距底约 `18px–24px`（高约 `40px`），**首屏底部交互按钮需保留至少 `56px` 安全净空或置于左右两翼**，避免被切换器遮挡！
- **静态资源相对路径**（相对于 `site/proto-layouts/host.html`）：
  - 工作区：`../index.html` | 模型实验室：`../model-lab.html` | 联机复盘房：`data-room-link="create"` / `data-room-link="join"`（挂载后必调 `ctx.wireRoomLinks(root)`）
  - 视频素材：`../demo-apex-clip.mp4`、`../demo-walkthrough.mp4`、`../demo-filmstrip.jpg`
- **完整清理**：挂载中注册的所有事件监听、IntersectionObserver、定时器均须通过 `ctx.onCleanup(fn)` 或返回的 cleanup 函数释放。

---

## 4. 四套布局横向拓扑对比总览（确保 4 套完全异构）

| 维度 | **Layout A：瑞士海报巨幕**<br>`Swiss Poster Monolith` | **Layout B：非对称建筑双面屏**<br>`Architectural Split Diaphragm` | **Layout C：双生平权硬件控制台**<br>`Dual-Gateway Hardware Console` | **Layout D：瑞士目录索引流**<br>`Editorial Sticky Index Stream` |
| --- | --- | --- | --- | --- |
| **核心结构范式** | **全屏纯粹海报 → 刀切暗墨单舞台** | **左 42% 钠粉 / 右 58% 暗墨全高分屏** | **上点阵标头 + 下 50/50 粉白双生大门** | **暗墨顶栏 + 左 260px 固定目录脊柱 + 右展廊流** |
| **顶栏表面** | `sodium` (`#F3ACF0`) | `sodium` (`#F3ACF0`) | `sodium` (`#F3ACF0`) | **`ink` (`#0A0A0A`)** |
| **首屏视觉第一主角** | 超大浮空点阵字 + ~55% 钠粉呼吸空间 | 左钠粉宣言与模式开关 + **右实时暗墨交互舞台** | 居中点阵字 + 左右双门（左粉 `01` / 右白 `02`） | 左固定索引脊柱 + 右海报宣言与底部暗墨实机地平线 |
| **首屏是否含真实视频** | **否**（极净海报，零干扰；滚 1 屏即全幅暗墨影院） | **是（100% 完整可交互 `mountDualDemo`）** | **否**（首屏专注 1 秒双路径分流；下页两座全幅暗墨影院） | **是（底部纯暗墨遥测视效地平线预览，完整交互台在 Ch01/02）** |
| **双 Demo 组织方式** | VP2 全幅暗墨单舞台 `mountDualDemo`（顶部双 Tab 切换） | VP1 右半屏全高暗墨 `mountDualDemo`（左栏联动切换） | VP2 全幅 `mountClipDemo` + VP4 全幅 `mountRoomDemo`（独立不挤压） | Ch01 全幅 `mountClipDemo` + Ch02 全幅 `mountRoomDemo`（左脊柱一键直跳） |
| **核心表面节奏** | `Sodium → Ink → Paper → Sodium` | `[Sodium \| Ink] → Paper → Ink → Sodium` | `Sodium/[Sodium\|Paper] → Ink → Paper → Ink → Sodium` | `Ink顶 + [Sodium脊 \| Sodium/Ink → Ink → Ink → Paper → Sodium]` |
| **最打动哪类审美** | 极致干净、美术馆海报级震撼留白 | 零滚动既见 RASTER 灵魂又见真机操作 | 双工具完全平权，老玩家打开一秒进工具 | 顶级设计年鉴/杂志目录结构，长页浏览零迷路 |

---

## 5. Layout A 蓝图：`SWISS POSTER MONOLITH`（瑞士海报巨幕）

> 归属：`layout-a`（`site/proto-layouts/layout-a.mjs` + `site/proto-layouts/layout-a.css`）  
> 切换器展示名：`A · 瑞士海报巨幕`

### 5.1 布局概念与灵感来源
- **一手灵感**：Josef Müller-Brockmann 瑞士展览海报（大面积纯色负空间 + 底部发丝线锚定排印） × **Nothing.tech** 硬切全幅黑底媒体带 × **Figma** 单一大舞台双模切换器。
- **与其他 3 套的本质区别**：Layout A 是唯一把 **整个首屏（100svh - 56px）彻底净化为一张零杂音瑞士动态海报** 的方案。它敢于把 KPI 网格、视频窗口、功能列表全部请出首屏，让 `#F3ACF0` 钠粉 + 浮空黑色像素点阵成为第一眼的绝对震撼；随后在第二屏以 2px 黑线刀切入 **100vw 纯暗墨影院**，用最大画幅呈现双模可交互实机工作台。

### 5.2 首屏视口预算与线框几何（`1440×900` = `844px` | `1280×800` = `744px`）
- **负空间占比目标**：**52%–58%** 为纯净 `#F3ACF0` 钠粉呼吸留白。
- **保留在首屏的元素（仅 4 件）**：
  1. 极微单行坐标眉标（左 `APEX LOCAL CUT` / 右 `LOCAL WORKSPACE × 6P REVIEW ROOM`）— `32px`。
  2. 巨幅浮空点阵粒子画布（无边框、无黑盒，垂直居中于海报上中区）+ 1 行微弱索引提示 — 占首屏高度 `~44%`（1440×900 约 `370px` 含上下呼吸留白；1280×800 约 `310px`）。
  3. 1 条贯穿容器的 `1px solid #0A0A0A` 瑞士地平线。
  4. 底部非对称 **7 : 5** 宣言与双入口锚定栏（`~210px` 含底部安全距 `64px` 避让悬浮切换器）：
     - 左 7 列：单句大标题 H1（`clamp(32px, 3.6vw, 52px)`，`line-height: 1.08`，`-0.03em`）+ 1 行极短双功能释义（不超过 36 字）。
     - 右 5 列：并排双主操作（`进入本地选片` `.r-wipe-btn` + `创建复盘房` 1px 描边 + 轻文字链 `加入口令房`）及右下角向下滚动引导 `↓ 01 实机双模交互台`。
- **刻意剔除出首屏的内容**：4 格 KPI 条、视频播放器、38s 操作录屏、本地 vs 云端对比表、4 大能力卡。

```text
+---------------------------------------------------------------------------------+
| [LOCAL/CUT]         主页    本地选片    联机复盘    模型实验室     [动效:开] [打开工作区] | 56px (sodium)
+---------------------------------------------------------------------------------+
|  APEX LOCAL CUT · RASTER/27                        0 BYTE LOCAL × 6P SYNC ROOM  | ~40px (padding-top: 24px)
|                                                                                 |
|                         (  纯 净 钠 粉 负 空 间  )                                 |
|                                                                                 |
|              ████████  ██████  ███████ ██   ██                                  | ~300–350px
|              ██    ██  ██   ██ ██       ██ ██      ← 浮空黑色点阵粒子（无框）       |  (含大量留白)
|              ████████  ██████  █████     ███                                    |
|              ██    ██  ██      ██       ██ ██                                   |
|                                                                                 |
|              01 / APEX — 悬停微散 · 点击切换词组                                   |
|---------------------------------------------------------------------------------| <- 1px #0A0A0A 瑞士横线
|  Cols 1–7 (左对齐非齐行)                        |  Cols 8–12 (右翼双入口)         |
|  本地识别枪声秒剪，                             |  [ 进入本地选片工作区 → ] (黑→蓝) | ~210px
|  与队友同帧画笔复盘。                           |  [ 创建复盘房 ]  [ 凭口令加入 ]    | (底留 64px 避让
|  原盘 0 字节留在本机，精选片段一键单向传至复盘房。|              ↓ 实机双模交互演示  |  底部悬浮切换器)
+---------------------------------------------------------------------------------+
============================== 2px #0A0A0A 硬切入 VP2 ==============================
```

### 5.3 跨带表面过渡编排（Surface Choreography）
1. **Band 1 — Poster Hero (`#F3ACF0` Sodium)**：全幅高留白海报，顶栏 `ctx.setHeaderSurface('sodium')`。
2. **Band 2 — Full-Bleed Cinema Dual Stage (`#0A0A0A` Ink, `100vw`)**：`border-top: 2px solid #0A0A0A`，纯暗墨铺满左右屏幕边缘，**零钠粉贴边**。
3. **Band 3 — Handoff Pipeline & Spec Ledger (`#FFFFFF` Paper, `100vw`)**：`border-top: 2px solid #0A0A0A`，纸白底 + 1px 黑线建筑网格，零花哨色块，呈现接力逻辑与双工具规格。
4. **Band 4 — Real Walkthrough & Local-vs-Cloud Closing (`#F3ACF0` Sodium, `100vw`)**：回归钠粉收束，内嵌暗墨 38s 实录影框 + 1px 细线对比表 + 极简收尾双入口。

### 5.4 双交互 Demo 与操作逻辑编排
- **Band 2 暗墨全幅影院**：
  - 顶缘设置极简瑞士 2 栏切换顶条（非胶囊圆角，严格 `1px` 分割线）：
    - `[ 01 / 本地枪声选片 · 0 BYTE WEBCODECS ]`
    - `[ 02 / 联机同步复盘 · 6P 慢放 / 激光笔 / 画笔 ]`
  - 舞台主体挂载 `ctx.mountDualDemo(stageEl, { initialMode: 'clip' })`，并在切换顶条时同步调用 `dualHandle.setMode(...)`（同时监听内部切换保持双向同步）。
  - 舞台正下方紧贴一条 **3 格暗墨等宽操作逻辑带（Micro-Workflow Strip）**，随当前 Tab 实时切换文案：
    - 选片态：`01 拖入几十 GB 原盘（边扫边看）` → `02 4 层声波定位 · I/O 精调切点` → `03 原画批量直写目录 或 传至复盘房`
    - 复盘态：`01 创建房间分享链接与口令` → `02 全员同步 0.25×–2× 慢放与 ←/→ 逐帧` → `03 P 实时激光笔 · B 暂停帧双人画笔`
- **Band 3 纸白接力图与优势账本**：
  - 上半部：横向 4 节点瑞士发丝线流程图（`[本地选片 · 100% 离线]` ── `手动点击「传至复盘房」` ──▶ `[联机复盘房 · 离房/6h 自动清理]`），明确标注 **Route A 零共享状态边界**。
  - 下半部：4 列瑞士规格标尺（利用 `data-px-text` 渲染 `0 BYTE`、`4 LAYERS`、`6P SYNC`、`P2P LIMIT` 黑色位图 SVG，**纯白底黑线无彩色底**）+ 双栏对比优势清单（左列本地选片核心优势，右列联机复盘核心优势，各 3 条）。

### 5.5 逐区块落地清单（给 `layout-a` Builder）
- **前缀**：`.la-*`，调用 `ctx.setHeaderSurface('sodium')`。
- **Hero Canvas**：`ctx.mountFloatingDotCanvas(canvas, caption, { phrases: [{ desktop: 'APEX', mobile: ['APEX'], caption: '01 / APEX — 本地枪声选片与联机同步复盘' }, { desktop: 'LOCAL/CUT', mobile: ['LOCAL/', 'CUT'], caption: '02 / LOCAL/CUT — 几十 GB 原盘 0 字节流式直读' }, { desktop: 'TEAM/SYNC', mobile: ['TEAM/', 'SYNC'], caption: '03 / TEAM/SYNC — 6 人帧级慢放、激光笔与暂停画笔' }], align: 'center' })`。
- **Band 2**：`<section id="la-stage" class="la-cinema" data-suppress-trail>` 挂载 `ctx.mountDualDemo(...)`；顶条点击锚点 `#la-stage` 平滑滚动。
- **Band 3**：`<section class="la-paper">` 含接力流程图 + 4 格位图数字标尺 + 2 栏优势账本。
- **Band 4**：`<section class="la-walkthrough">` 内含 `../demo-walkthrough.mp4`（加 `data-suppress-trail`）与 3 个可点击跳秒步骤（`2s` / `13s` / `25s`）+ 精简本地 vs 云端 4 行细线表 + 底部双 CTA。
- **响应式**：`< 960px` 时首屏底部 7:5 栏折为单列，点阵画布切换为 `aspect-ratio: 31/12`；Band 3 的 4 格标尺折为 2×2。

---

## 6. Layout B 蓝图：`ARCHITECTURAL SPLIT DIAPHRAGM`（非对称建筑双面屏）

> 归属：`layout-b`（`site/proto-layouts/layout-b.mjs` + `site/proto-layouts/layout-b.css`）  
> 切换器展示名：`B · 非对称建筑双面屏`

### 6.1 布局概念与灵感来源
- **一手灵感**：**Teenage Engineering** 左数据/右黑底仪器舞台 × **Studio Dumbar** 42:58 断裂式非对称竖切 × **Descript / Linear** 零滚动即见真机交互舞台。
- **与其他 3 套的本质区别**：Layout B 是唯一 **在首屏（零滚动）同时给出「RASTER/27 钠粉浮空点阵灵魂」与「100% 完整未裁切的暗墨实机交互演示台」** 的方案！它用一条贯穿首屏全高的 `2px solid #0A0A0A` 垂直子午线，将视口硬切为 **左 42% 纯净钠粉宣言控制栏** 与 **右 58% 纯暗墨影院舞台**——钠粉与游戏画面分庭抗礼、零互相侵染，用户打开网页第 0.5 秒就能左手切模式、右手直接拖波形和点画笔。

### 6.2 首屏视口预算与线框几何（`1440×900` = `844px` | `1280×800` = `744px`）
- **宏观网格**：`grid-template-columns: minmax(420px, 42fr) minmax(560px, 58fr)`，`min-height: calc(100svh - 56px)`。
- **左半屏（42%，约 `604px @ 1440` / `538px @ 1280`，`#F3ACF0` 钠粉，负空间占比 ~45%）**：
  - 顶部区（`~130px`）：左对齐浮空点阵粒子画布（`align: 'left'`，直接浮在钠粉上，无黑盒，`APEX` / `CUT` / `SYNC`）+ 极细单行标签。
  - 中部宣言区（靠大量上下留白呼吸，`~220px`）：紧凑左对齐 H1（`clamp(28px, 2.6vw, 40px)`，2 行：`本地秒剪枪声` / `联机同帧复盘`）+ 1 句 28 字副标。
  - 底部模式控制台与发射舱（以 `1px solid #0A0A0A` 顶线隔开，`~250px`，底留 `68px` 净空避让居中切换器）：
    - 2 颗等宽大号瑞士模式切换片（点击实时驱动右半屏暗墨舞台 `dualDemo.setMode('clip' | 'room')`）：
      - `01 本地枪声选片`（激活态黑底钠粉字）
      - `02 多人联机复盘`
    - 1 行 3 项随模式切换的等宽微优势（如 `0 BYTE 上传 · 4 层声波 · 目录直写` ↔ `6 人同步 · 0.25× 慢放 · P 激光 / B 画笔`）。
    - 直达主按钮组：选片态显示 `[ 进入本地选片工作区 → ]` + 轻链 `创建复盘房`；复盘态显示 `[ 创建复盘房 → ]` + `[ 加入房间 ]` + 轻链 `进入本地选片`（两个入口永远一触即达）。
- **右半屏（58%，约 `836px @ 1440` / `742px @ 1280`，`#0A0A0A` 纯暗墨，`data-suppress-trail`）**：
  - 全高纯黑舞台，垂直居中承载 `ctx.mountDualDemo(stageEl, { initialMode: 'clip', compact: true })`。
  - 通过精确控制舞台内边距（`padding: clamp(16px, 2.2vh, 28px) clamp(20px, 2.4vw, 36px)`），确保 `16:9` 视频 + 选片波形候选或复盘慢放/画笔工具条在 `1280×800`（高 744px）下也能 **100% 完整展示、零滚动裁剪**！

```text
+---------------------------------------------------------------------------------+
| [LOCAL/CUT]         主页    本地选片    联机复盘    模型实验室     [动效:开] [打开工作区] | 56px (sodium)
+---------------------------------+-----------------------------------------------+
|  LEFT 42% (#F3ACF0 SODIUM)      |  RIGHT 58% (#0A0A0A PURE INK CINEMA STAGE)    |
|  padding: 28px 32px 68px        |  border-left: 2px solid #0A0A0A               |
|                                 |  data-suppress-trail                          |
|  █████ ████  █████ █   █        |                                               |
|  █   █ █   █ █      █ █  (无框) |  +-----------------------------------------+  |
|  █████ ████  ████    █          |  |  [CLIP MODE / ROOM MODE LIVE STAGE]     |  |
|  01 / APEX · 点击切换           |  |                                         |  |
|                                 |  |        16:9 真实 Apex 交火实机录像       |  |
|      ( 充足钠粉呼吸留白 )         |  |      (纯净暗墨承托，零霓虹粉干扰)        |  |
|                                 |  |                                         |  |
|  本地秒剪枪声，                  |  +-----------------------------------------+  |
|  联机同帧复盘。                  |  | 播放 / 候选波形时间轴  或  慢放/画笔/激光 |  |
|  原盘留本机，片段按需传房。       |  +-----------------------------------------+  |
|                                 |                                               |
|---------------------------------|  [交互提示: 点击左侧 01/02 或上方开关实时切换]   |
|  [ 01 本地枪声选片 ] [ 02 联机 ] |                                               |
|  0 BYTE · 4 层声波 · 批量直写    |                                               |
|  [ 进入本地选片工作区 → ]  建房  |                                               |
+---------------------------------+-----------------------------------------------+
============================== 2px #0A0A0A 硬切入 VP2 ==============================
```

### 6.3 跨带表面过渡编排（Surface Choreography）
1. **Band 1 — Split Diaphragm (`[Left #F3ACF0 | Right #0A0A0A]`)**：首屏即形成强烈黑白粉建筑切面；顶栏用 `ctx.setHeaderSurface('sodium')`。
2. **Band 2 — Dual-Track Operating Logic (`#FFFFFF` Paper, `100vw`)**：从首屏的激烈双面切入纯粹纸白，让阅读双工具操作步骤与快捷键（`I/O`、`Shift+Space`、`←/→`、`P`、`B`）极其轻松。
3. **Band 3 — One-Way Relay & 38s Real Walkthrough (`#0A0A0A` Ink, `100vw`)**：全幅暗墨带承托 `../demo-walkthrough.mp4` 实录与「本地 → 传至复盘房 → 6 人同步」单向接力图，视频继续享受纯黑舞台。
4. **Band 4 — Local vs Cloud Hairline Matrix (`#F3ACF0` Sodium, `100vw`)**：回归钠粉，使用 1px 黑线无框表格对比本地浏览器 vs 云端剪辑站，底部双入口收尾。

### 6.4 双交互 Demo 与操作逻辑编排
- **首屏联动双模体验**：左半屏模式按钮与右半屏 `mountDualDemo` 双向绑定。默认展示 `clip`（真实枪声波形 + 3 候选跳点 + 保留/跳过切换），点击 `02 多人联机复盘` 后右半屏瞬间切入 `room`（`0.5×` 慢放 + 小林/小北 SVG 暂停画笔 + 逐帧 `F-xxxx` + 悬停渐变激光笔）。
- **Band 2 纸白双轨操作逻辑**：严格 12 列双轨对称但带序号层级：
  - 左轨 `TRACK 01 / LOCAL WORKSPACE`：大号位图 `0 BYTE` + `4 LAYERS` → 3 步操作（1 拖入整局多片排队 → 2 声波峰值自动标点 + `I/O` 微调 → 3 授权目录直写或点「传至复盘房」）。
  - 右轨 `TRACK 02 / ONLINE REVIEW ROOM`：大号位图 `6P SYNC` + `0.25X-2X` → 3 步操作（1 建房生成链接与口令 → 2 全员同步变速与 `←/→` 逐帧 → 3 `P` 激光笔标位 · `B` 暂停帧画笔讨论 + 本机限速防抢带宽）。

### 6.5 逐区块落地清单（给 `layout-b` Builder）
- **前缀**：`.lb-*`，调用 `ctx.setHeaderSurface('sodium')`。
- **Hero Split**：`<section class="lb-split">`，左 `.lb-pane-left`，右 `.lb-pane-right`（带 `data-suppress-trail`）。
- **左屏点阵画布**：`ctx.mountFloatingDotCanvas(canvas, caption, { align: 'left', phrases: [...] })`，画布高度受控 `height: clamp(86px, 12vh, 124px)` 确保 1280×800 绝不撑爆左侧高度。
- **右屏舞台**：`ctx.mountDualDemo(stageHost, { initialMode: 'clip', onModeChange: syncLeftDeck })`（若 widget 无回调则同步监听切换器点击或由左控驱动 `handle.setMode`）。
- **Band 2–4**：Band 2 纸白双轨操作逻辑与键盘键帽表（`.lb-kbd` 纯 1px 方框等宽字）；Band 3 暗墨 `../demo-walkthrough.mp4` 38s 实录（点击步骤条跳至 `2s / 13s / 25s`）+ 上方单向交接标尺；Band 4 钠粉本地 vs 云端细线表 + 双 CTA。
- **响应式**：`< 1080px` 时首屏转为上下单列（左钠粉控台在上，右暗墨舞台在下，且右舞台仍为全幅 `100vw` 暗墨，保持无粉边隔离）。

---

## 7. Layout C 蓝图：`DUAL-GATEWAY HARDWARE CONSOLE`（双生平权硬件控制台）

> 归属：`layout-c`（`site/proto-layouts/layout-c.mjs` + `site/proto-layouts/layout-c.css`）  
> 切换器展示名：`C · 双生平权控制台`

### 7.1 布局概念与灵感来源
- **一手灵感**：**Teenage Engineering** 硬件面板规格哲学 × **Panic Playdate (`play.date`)** 双表面故事切分 × **Figma Dual-Product Equality Hub**（首屏零切换成本双入口分流 + 下页两大独立全幅影院章节）。
- **与其他 3 套的本质区别**：
  1. Layout A/B 把两个交互 Demo 合并在同一个 Tab 舞台里，而 **Layout C 让两个独立产品彻底平权、绝不共用一个缩小框**：首屏以一条 1px 竖线把下半屏分成 **左钠粉 `01 / 本地枪声选片`** 与 **右纯纸白 `02 / 多人联机复盘`** 两扇等大建筑大门（零卡片外框、零阴影、靠色面反差天然划分零共享状态边界！）。
  2. 下页分别开辟 **两座 100vw 全幅暗墨独立影院章节**（VP2 专属 `mountClipDemo`、VP4 专属 `mountRoomDemo`），中间由 VP3 纯纸白「单向传至复盘房协议带」优雅隔开——每个 Demo 都拥有毫无妥协的完整宽度和沉浸呼吸感。

### 7.2 首屏视口预算与线框几何（`1440×900` = `844px` | `1280×800` = `744px`）
- **宏观垂直比例**：首屏 `min-height: calc(100svh - 56px)`，用 `display: grid; grid-template-rows: 40fr 60fr;` 严格切为上下两带：
  - **上带 Masthead（40% 高度，约 `338px @ 1440` / `298px @ 1280`，`#F3ACF0` 钠粉，负空间 ~55%）**：
    - 居中浮空黑色点阵粒子画布（无边框、无黑盒，高度约 `clamp(110px, 19vh, 175px)`，词组 `APEX/CUT` → `LOCAL` → `ROOM`）。
    - 下方仅 1 行克制副标（`单机本地秒剪 · 6 人帧级复盘 · 双工作区零共享状态`）。
  - **下带 Twin Gateways（60% 高度，约 `506px @ 1440` / `446px @ 1280`，`border-top: 2px solid #0A0A0A`）**：
    - `grid-template-columns: 1fr 1fr`，中间仅 1 条 `1px solid #0A0A0A` 竖直发丝线，**严禁外加卡片 margin 盒子**：
    - **左门（`#F3ACF0` 钠粉延伸面）**：
      - 顶角超大位图数字 `01`（`data-px-text="01"`）+ 英文标号 `LOCAL WORKSPACE / OFFLINE`
      - 标题 `本地枪声选片工作区` + 1 句核心优势（`几十 GB 原盘 0 字节上传，4 层音频模型自动标出交火并批量直写本地目录。`）
      - 3 枚发丝线技术标签（`0 BYTE` / `WEBCODECS` / `LOCAL FS`）
      - 底部动作行：`[ 进入本地选片 → ]`（`.r-wipe-btn`）+ 锚点链 `试玩选片交互台 ↓`
    - **右门（`#FFFFFF` 纯纸白反差面）**：
      - 顶角超大位图数字 `02`（`data-px-text="02"`）+ 英文标号 `ONLINE REVIEW ROOM / 6P SYNC`
      - 标题 `多人联机同步复盘房` + 1 句核心优势（`最多 6 人帧级同屏回看，0.25× 慢放、激光笔与暂停画笔，P2P 限速防抢游戏带宽。`）
      - 3 枚发丝线技术标签（`6P SYNC` / `0.25×–2×` / `P2P + RELAY`）
      - 底部动作行：`[ 创建复盘房 → ]`（`.r-wipe-btn`）+ `[ 加入房间 ]`（1px 描边）+ 锚点链 `试玩复盘交互台 ↓`
    - 底部左右两门各自预留 `64px` 内边距避让悬浮切换器。

```text
+---------------------------------------------------------------------------------+
| [LOCAL/CUT]         主页    本地选片    联机复盘    模型实验室     [动效:开] [打开工作区] | 56px (sodium)
+---------------------------------------------------------------------------------+
|                                  (#F3ACF0 SODIUM)                               |
|                ████████  ██████  ███████ ██   ██    /    ██████ ██   ██ ██████  | ~40% VP1
|                ██    ██  ██   ██ ██       ██ ██    /    ██      ██   ██   ██    |  (大量留白)
|                ████████  ██████  █████     ███    /     ██      ██   ██   ██    |
|                01 / APEX/CUT — 浏览器原生 FPS 选片与复盘双工作台 · 点击切换       |
+========================================+========================================+ <- 2px #0A0A0A
|  GATEWAY 01 (#F3ACF0 SODIUM)           |  GATEWAY 02 (#FFFFFF PURE PAPER)       |
|  [01]             LOCAL / 100% OFFLINE |  [02]               ONLINE / UP TO 6P  |
|                                        |                                        |
|  本地枪声选片工作区                      |  多人联机同步复盘房                    | ~60% VP1
|  几十 GB 原盘 0 字节上传，AI 音频时间轴 |  最多 6 人帧级同步回看，0.25× 慢放、    | (无外框卡片，
|  自动标出交火并批量原画直写硬盘。       |  激光笔与暂停画笔，P2P 限速免打扰。     |  靠粉/白大面
|                                        |                                        |  直截区分)
|  [0 BYTE] [4-LAYER SED] [LOCAL FS]     |  [6P SYNC] [0.25×–2×] [P / B OVERLAY]  |
|                                        |                                        |
|  [ 进入本地选片 → ]    试玩选片演示 ↓   |  [ 创建复盘房 → ] [加入]  试玩复盘 ↓    | (底留 64px)
+----------------------------------------+----------------------------------------+
============================== 2px #0A0A0A 硬切入 VP2 ==============================
```

### 7.3 跨带表面过渡编排（Surface Choreography）
1. **Band 1 — Masthead + Twin Gateways (`Sodium` → `[Sodium | Paper]`)**：顶栏 `ctx.setHeaderSurface('sodium')`；粉/白左右对切在视觉上直接隐喻“离线本机 vs 联机房间”的零状态隔离。
2. **Band 2 — Chapter 01 Cinema (`#0A0A0A` Ink, `100vw`)**：全幅纯暗墨专属舞台，挂载 `ctx.mountClipDemo()`。
3. **Band 3 — Architectural Bridge & Local-vs-Cloud (`#FFFFFF` Paper, `100vw`)**：纯纸白插曲带，清晰交代「工作区手动点击 `传至复盘房` → 仅传选中片段」单向边界，以及本地 vs 云端 1px 细线对比表。
4. **Band 4 — Chapter 02 Cinema (`#0A0A0A` Ink, `100vw`)**：第二座全幅纯暗墨专属舞台，挂载 `ctx.mountRoomDemo()`。
5. **Band 5 — Real Walkthrough & Hardware Spec Ledger (`#F3ACF0` Sodium, `100vw`)**：收束带，38s 实录视频（暗墨内框）+ 4 列硬件说明书式位图规格账本（纯钠粉底 + 1px 黑线，无彩色卡片）+ 双出口。

### 7.4 双交互 Demo 与操作逻辑编排
- **Chapter 01（`#lc-clip-chapter`，纯暗墨）**：
  - 顶部瑞士章节标头：位图 `01` + `本地枪声选片实机台` + 右侧直达按钮 `打开完整本地工作区 →`。
  - 主舞台：`ctx.mountClipDemo(clipHost)` 全宽 1320px 展开，让 16:9 画面、候选列表、缩略图胶片轨与 4 层声波条获得最宽裕的空间。
  - 底部 3 列等宽暗墨操作逻辑条：`STEP 01 拖入整局原盘（边扫边看）` | `STEP 02 声波峰值聚焦 · I/O 0.1s 微调` | `STEP 03 目录批量直写 或 传至复盘房`。
- **Chapter 02（`#lc-room-chapter`，纯暗墨）**：
  - 顶部瑞士章节标头：位图 `02` + `多人联机复盘实机台` + 右侧直达按钮 `立即创建复盘房 →`。
  - 主舞台：`ctx.mountRoomDemo(roomHost)` 全宽 1320px 展开，直接可交互试玩 `1× / 0.5×` 慢放、小林/小北暂停画笔、逐帧 `← -1f / +1f →`、及武装激光笔在画面上划出衰减光轨。
  - 底部 3 列等宽暗墨操作逻辑条：`STEP 01 建房复制邀请链接与口令` | `STEP 02 全员同步变速与逐帧步进` | `STEP 03 按 P 激光笔 · 按 B 暂停画笔 · 本机限速`。

### 7.5 逐区块落地清单（给 `layout-c` Builder）
- **前缀**：`.lc-*`，调用 `ctx.setHeaderSurface('sodium')`。
- **Hero**：`<section class="lc-hero">` 内分 `.lc-masthead`（40%）与 `.lc-gateways`（60%，左 `.lc-gate--local` 钠粉，右 `.lc-gate--room` 纯纸白），左/右门的「试玩演示 ↓」分别平滑滚动至 `#lc-clip-chapter` 和 `#lc-room-chapter`。
- **Band 2 & Band 4**：分别带 `data-suppress-trail`，各自独立调用 `ctx.mountClipDemo(...)` 与 `ctx.mountRoomDemo(...)`（绝不使用缩小的并排双播放器！）。
- **Band 3**：纸白「单向接力图 + 零共享状态隐私契约（本地全片 0 上传 / 复盘房离房或空闲 6 小时自动清理）」+ 本地 vs 云端细线对比表。
- **Band 5**：钠粉底 `../demo-walkthrough.mp4` 38s 实录（带 `data-suppress-trail` 和 3 个跳秒按钮）+ 4 列硬件位图规格（`0 BYTE` / `WEBCODECS` / `6P SYNC` / `6H PURGE`）。
- **响应式**：`< 960px` 时 Twin Gateways 转为上下堆叠（上钠粉门、下纸白门，以 `2px` 黑线分割）。

---

## 8. Layout D 蓝图：`EDITORIAL STICKY INDEX & CINEMA STREAM`（瑞士目录索引流）

> 归属：`layout-d`（`site/proto-layouts/layout-d.mjs` + `site/proto-layouts/layout-d.css`）  
> 切换器展示名：`D · 瑞士目录索引流`

### 8.1 布局概念与灵感来源
- **一手灵感**：瑞士建筑设计年鉴 **Sticky Index 长期导航脊柱** × **Studio Dumbar / Werkplaats Typografie** 非对称 `19 : 81` 垂直分栏 × **Runway / ALGS** 首屏底部暗墨遥测视效地平线。
- **与其他 3 套的本质区别**：
  1. **全局拓扑彻底颠覆**：不再是从头到尾千篇一律的居中横条堆叠，而是采用 **暗墨顶栏（`ctx.setHeaderSurface('ink')`）+ 左侧固定 260px 钠粉目录脊柱（Sticky Spine）+ 右侧 81% 沉浸式章节展廊流**。
  2. 无论用户滚动到哪一章，左手边永远有一根极简干净的瑞士目录与常驻双发射按钮（`进入本地选片` / `创建复盘房`），并用实时 `IntersectionObserver` Scrollspy 驱动左侧黑底高亮指示条。
  3. 首屏右侧采用「上 58% 极净钠粉点阵宣言 + 下 42% 暗墨实机遥测视效地平线」的双层海报构图——在 `1440×900` 和 `1280×800` 上 100% 严丝合缝，第一眼就同时拥有海报级呼吸感与真实 Apex 交火动态背书。

### 8.2 首屏视口预算与线框几何（`1440×900` = `844px` | `1280×800` = `744px`）
- **顶栏表面**：`ctx.setHeaderSurface('ink')`（黑底钠粉标与白字导航，第一眼立刻与 A/B/C 拉开气质差！）。
- **宏观骨架**：`grid-template-columns: 260px minmax(0, 1fr)`。
  - **左侧 Sticky Spine（`260px`，`#F3ACF0` 钠粉，`position: sticky; top: 56px; height: calc(100svh - 56px); border-right: 2px solid #0A0A0A`）**：
    - 顶部品牌索引槽（`padding: 20px`）：位图 SVG `APEX/27` + 微注 `DUAL WORKBENCH`。
    - 中部章节目录（垂直留白充裕，5 项 1px 分隔目录，激活项自动切换为 `#0A0A0A` 黑底 `#F3ACF0` 钠粉字）：
      - `00 / 概览与入口`
      - `01 / 本地枪声选片`
      - `02 / 联机同步复盘`
      - `03 / 接力与实录`
      - `04 / 本地 vs 云端`
    - 底部常驻双入口舱（固定贴底，预留轻量安全距）：
      - `[ 进入本地选片 → ]`（`.r-wipe-btn`，满宽）
      - `[ 创建复盘房 ]` + `[ 加入 ]`（1px 黑框双格，满宽）
  - **右侧展廊 — Chapter 00 首屏（占 100% 首屏净高 `calc(100svh - 56px)`，垂直分成上 58% / 下 42%）**：
    - **上区（58% 高度，约 `488px @ 1440` / `430px @ 1280`，`#F3ACF0` 钠粉，大量右侧与上下负空间）**：
      - 左对齐浮空黑色点阵粒子画布（`align: 'left'`，高度 `clamp(110px, 18vh, 170px)`，无黑盒无边框，右侧刻意保留 25% 纯净钠粉负空间形成经典瑞士不对称张力）。
      - 紧致大标题 H1（`clamp(28px, 3vw, 44px)`）：`本地识别枪声秒剪，队友同帧画笔复盘。`
      - 1 行双列微摘要（左 `01 本地选片：0 字节上传 · 4 层声波 · 目录直写` | 右 `02 联机复盘：6 人同步 · 0.25× 慢放 · 激光/画笔`）。
    - **下区（42% 高度，约 `356px @ 1440` / `314px @ 1280`，`#0A0A0A` 纯暗墨，`border-top: 2px solid #0A0A0A`，`data-suppress-trail`）**：
      - 沉浸式 **暗墨实机遥测视效带（Cinema Horizon Strip）**：左侧/主体为干净的 `../demo-apex-clip.mp4` 静音循环实机视窗（完整 16:9 或干净黑边嵌入，不裁准星，底为纯黑），右侧为 1 列瑞士等宽遥测读数（模拟实时信号节奏：`SIGNAL // 0 BYTE LOCAL`、`PEAK // GUNSHOT SED`、`SYNC // 0.5× + BRUSH`）与 2 颗直跳下一章的暗墨步进锚点按钮：`[ ↓ 01 体验本地选片台 ]`、`[ ↓ 02 体验联机复盘台 ]`（底留 `56px` 避让居中悬浮切换器）。

```text
+=================================================================================+
| [LOCAL/CUT]         主页    本地选片    联机复盘    模型实验室     [动效:开] [打开工作区] | 56px (INK #0A0A0A!)
+====================+============================================================+
| STICKY SPINE 260px | RIGHT EXHIBITION STREAM (~81% width)                       |
| (#F3ACF0 SODIUM)   |                                                            |
|                    |  CHAPTER 00 · UPPER MANIFESTO (~58% VP1, #F3ACF0 SODIUM)   |
|  [APEX/27]         |                                                            |
|  DUAL WORKBENCH    |  ███████ ██████  ███████ ██   ██         ( 右侧 25% 留白 )  |
|--------------------|  ██   ██ ██   ██ ██       ██ ██          ( 浮空点阵无框 )   |
| > 00 / 概览与入口   |  ███████ ██████  █████     ███                             |
|   01 / 本地枪声选片 |  01 / APEX — 悬停微散 · 点击切换词组                        |
|   02 / 联机同步复盘 |                                                            |
|   03 / 接力与实录   |  本地识别枪声秒剪，队友同帧画笔复盘。                        |
|   04 / 本地 vs 云端 |  01 本地：0 上传·4 层声波·直写  |  02 复盘：6 人·慢放·画笔   |
|                    +============================================================+ <- 2px #0A0A0A
|  ( 脊柱留白呼吸 )   |  CHAPTER 00 · LOWER CINEMA HORIZON (~42% VP1, #0A0A0A INK)|
|                    |  +-----------------------------+  LIVE TELEMETRY // 14.1S  |
|                    |  |                             |  01 CLIP  : 4-LAYER SED   |
|                    |  |   demo-apex-clip.mp4 (实机)  |  02 ROOM  : 6P + BRUSH    |
|--------------------|  |   (纯黑承托，零霓虹粉干扰)    |  [ ↓ 01 体验选片交互台 ]   |
| [ 进入本地选片 → ] |  +-----------------------------+  [ ↓ 02 体验复盘交互台 ]   |
| [ 创建房 ] [ 加入 ] |                                          (底留 56px 净空)  |
+====================+============================================================+
```

### 8.3 跨带表面过渡编排（Surface Choreography）
- **固定层**：顶栏 `#0A0A0A` Ink；左侧 Spine 恒定 `#F3ACF0` Sodium（与右侧暗墨、纸白章节形成永不疲倦的高级反差）。
- **右侧展廊章节节奏**：
  1. **Ch 00（首屏）**：上 `#F3ACF0` Sodium + 下 `#0A0A0A` Ink Horizon。
  2. **Ch 01（`#ld-ch-01`）**：纯 `#0A0A0A` Ink — 本地枪声选片完整交互台（`mountClipDemo`）。
  3. **Ch 02（`#ld-ch-02`）**：纯 `#141417` / `#0A0A0A` Ink（顶部 `1px solid rgba(243,172,240,0.35)` 发丝分隔）— 联机同步复盘完整交互台（`mountRoomDemo`）。
  4. **Ch 03（`#ld-ch-03`）**：纯 `#FFFFFF` Paper — 单向「传至复盘房」接力流程 + 38s 真实操作录屏（`../demo-walkthrough.mp4` 置于暗墨内框）。
  5. **Ch 04（`#ld-ch-04`）**：纯 `#F3ACF0` Sodium — 本地 vs 云端细线对比矩阵 + 4 格位图规格标尺 + 收尾。

### 8.4 双交互 Demo 与操作逻辑编排
- **Ch 01（`#ld-ch-01`，暗墨）**：
  - 瑞士章头：位图 `01` + `LOCAL GUNSHOT CLIPPING` + 右侧核心优势 tags（`0 BYTE` · `WEBCODECS` · `LOCAL FS`）。
  - 主舞台：`ctx.mountClipDemo(clipEl)`。
  - 底部横向 3 步操作逻辑带 + 快捷键提示（`I / O` 裁点、`Shift+Space` 试听选片）。
- **Ch 02（`#ld-ch-02`，暗墨）**：
  - 瑞士章头：位图 `02` + `MULTIPLAYER REVIEW ROOM` + 右侧核心优势 tags（`6P SYNC` · `0.25×–2×` · `P2P LIMIT`）。
  - 主舞台：`ctx.mountRoomDemo(roomEl)`。
  - 底部横向 3 步操作逻辑带 + 快捷键提示（`← / →` 逐帧、`P` 激光笔、`B` 暂停画笔）。
- **Scrollspy 同步**：使用 `IntersectionObserver`（通过 `ctx.onCleanup` 断开）监听 Ch 00–04，自动更新左侧 Spine 当前激活章节，点击左侧目录项平滑滚至对应章节。

### 8.5 逐区块落地清单（给 `layout-d` Builder）
- **前缀**：`.ld-*`，**必须调用 `ctx.setHeaderSurface('ink')`**（并在 cleanup 时不需要手动复原，由 `host.mjs` 切换布局时重置或下一布局设置；为稳妥也可在 cleanup 中恢复默认 `'sodium'`）。
- **整体容器**：`<div class="ld-book"><aside class="ld-spine">...</aside><div class="ld-stream">...</div></div>`。
- **首屏下区视效视频**：`<video class="ld-horizon-video" src="../demo-apex-clip.mp4" muted loop autoplay playsinline preload="auto"></video>`，右侧配真实等宽动态时间码读数（监听 `timeupdate` 更新 `00:04.2 / 00:14.1`），加 `data-suppress-trail`。
- **Ch 01 & Ch 02**：均带 `data-suppress-trail`，分别独立挂载 `ctx.mountClipDemo(...)` 与 `ctx.mountRoomDemo(...)`。
- **Ch 03**：纯纸白带，单向接力流程图（明确标注零共享状态）+ `../demo-walkthrough.mp4` 暗墨视窗与 3 步可点跳秒条。
- **Ch 04**：钠粉带，4 行本地 vs 云端 1px 发丝线对比表 + 4 格位图数字规格。
- **响应式**：`< 1024px` 时 `.ld-book` 转为单列，`.ld-spine` 折叠为紧贴顶栏下方的 `44px` 高水平滚动瑞士目录条（隐藏底部重复大按钮，保留目录快速跳转），首屏上下区自然纵向展开。

---

## 9. 四个布局共同验收红线（QA Checklist）

所有 4 个布局完成后，验收人员（`layout-a`..`layout-d` 及最终审查）必须逐条核验：
1. **第一眼呼吸感与零裁切**：在 `1440×900` 与 `1280×800` 下，首屏没有任何“被底边腰斩一半的视频窗或卡片”；钠粉区拥有明显的瑞士负空间呼吸感；底部居中 `#proto-switcher` 不遮挡任何主按钮或关键文字。
2. **点阵画布纯净度**：4 套方案的浮空点阵粒子画布全部直接画在 `#F3ACF0` 钠粉底上，**0 个黑盒外框**，悬停粒子微散、点击切换词组正常。
3. **暗墨舞台色准隔离**：所有 16:9 Apex 实机视频与交互 Demo 均坐落在 `#0A0A0A` 纯暗墨大带或全高暗墨分屏内，四周无高饱和粉边贴脸干扰。
4. **双功能与操作逻辑完整**：4 套方案均清楚展示「本地枪声选片」与「多人联机复盘」各自核心优势、真实可玩的双交互 Demo、以及「零共享状态 + 传至复盘房」单向接力逻辑。
5. **零违规样式与零报错**：0 条内联 `style="..."` 属性（严格通过 CSP），0 个控制台报错，0 个 404 资源，切回其他布局时旧事件监听与观察器完整清理无泄漏。
