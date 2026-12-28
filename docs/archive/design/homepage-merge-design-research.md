# Apex Local Cut 合并主页 UI/UX 与视觉架构调研报告

> 调研日期：2026-12-18  
> 调研目标：为「本地枪声选片工作区（0 字节上传、音频 SED 时间轴）」与「多人联机同步复盘房（最多 6 人、帧级同步、0.25×–2× 慢放、激光笔与暂停画笔、P2P）」合并主页提供**基于一手官方产品标杆**的视觉系统与信息架构方案，彻底解决首版原型「丑、脏、乱、与实机画面冲突」的问题。

---

## 1. 诚实复盘：为什么现版页面与首版原型显得「丑且廉价」？

结合对仓库现有代码（`site/landing.html`、`site/landing-raster.css`、`review-room/web/index.html`、`review-room/web/raster.css`、`site/landing-prototype.*`）以及实际工作区样式（`site/style.css`、`site/tactical-theme.css`、`review-room/web/room.css`）的核查，首版原型和现版 `RASTER/27` 主题的审美失败源于 **4 个客观结构性缺陷**，而非单纯的排版微调问题：

1. **全屏高饱和霓虹粉（`#F3ACF0`）破坏视频观感（同时对比效应 / Chromatic Clash）**
   - 现版 `landing-raster.css`、`review-room/web/raster.css` 与首版 `landing-prototype.css` 都把整页 `body` 和顶栏铺满高饱和荧光粉 `--r-sodium: #F3ACF0`。
   - 依据广电与后期审片领域的色彩科学标准（ITU-R BT.500 / BT.2035 中性环境光规范、Blackmagic DaVinci Resolve 的 *"Use Gray Background for UI"* 设计原则，以及 Apple Human Interface Guidelines 对沉浸式媒体「UI 必须退后（recede）」的要求），**强色相背景会触发人眼的「同时对比（Simultaneous Contrast）」效应**：高饱和洋红/粉底会迫使视觉系统把相邻 Apex 实机画面中的暗部和中性灰偏色成发绿/发脏，并与游戏内原本就极其浓烈的护甲特效、击杀播报、枪口火光剧烈打架。
   - 本次调研的 **14 个标杆产品中，没有任何一个**在真实视频/游戏画面周围使用全屏粉/荧光色背景。
2. **粗暴的粗黑线框与多色装饰过度抢戏（Brutalist Chrome Noise）**
   - `landing-prototype.css` 全局强制 `border-radius: 0`，在顶栏、按钮、卡片、区块分隔上堆砌 `2px solid #0A0A0A` 硬黑框与 `4px 4px 0 #0A0A0A` 偏移投影，同时混用 7 种高饱和强调色（粉 `#F3ACF0`、电蓝 `#2370E8`、绿 `#2BA676`、紫 `#A98BF7`、珊瑚 `#FF5A5A`、薄荷 `#22C98A`、金 `#FBBF24`）。
   - 更致命的是首屏正中放了一块 180–290px 高的黑底点阵粒子画布（`#landing-hero-canvas` 拼出 "APEX"），把最珍贵的首屏视觉重心耗费在玩具感的粒子字上，而不是让**真实 16:9 Apex 交火画面 + 波形/画笔**成为绝对主角。
3. **首屏信息密度失控，四个变体本质是「同皮换壳」**
   - 首版原型 A/B/C/D 全部套用同一套粉黑粗框视觉，导致切换变体时用户看到的依然是“一堆粉底黑框盒子”，看不出真正的审美跃升。同时首屏堆叠了顶栏、meta 条、大字粒子、eyebrow、H1、副标题、多颗硬框按钮，缺乏呼吸感与主次层级。
4. **门户页与真实工作区存在严重视觉断层（Aesthetic Whiplash）**
   - 仓库里真正干活的两个工作区底色其实非常克制、干净：本地选片工作区（`site/style.css` + `tactical-theme.css`）是纯净浅灰白工作台（`#f7f8fa` / `#ffffff` / `#18181b` / `16px` 圆角）；复盘房经典版（`review-room/web/room.css`）同样是克制浅灰白（`#fcfcfd` / `#ffffff` / `#191b22` / `18px` 圆角），进房后的黑底影院模式则以视频为中心。
   - 门户页硬套霓虹粉野兽派（或经典版像素动漫闪星），用户一点「进入工作区」立刻跳进完全不同的设计世界，廉价感倍增。

---

## 2. 一手标杆调研（三类 14 个官方产品与标准）

### A 类：游戏自动选片与电竞多人 VOD 复盘标杆

| 产品 | 一手官方来源 | 首屏结构与视频呈现 | 值得 Apex Local Cut 借鉴的关键设计 |
| --- | --- | --- | --- |
| **Insights.gg** | [insights.gg](https://insights.gg/) | 深色电竞中性画布，突出「团队实时同步回放 + 画面涂鸦/战术标注 + 时间戳评论」的实机演示。 | **最贴近我们复盘房形态的竞品**：强调「全员同步跳转 + 画面实时画笔 + 事件标记」，界面外框极暗、克制，让游戏画面与彩色战术笔迹形成唯一高对比焦点。 |
| **Medal.tv** | [medal.tv](https://medal.tv/) | 深色主基调，首屏非对称分栏：左侧短促大字价值主张 + 主 CTA，右侧直接展示高帧率 1080p/4K 实机剪辑循环与桌面端界面实拍。 | 不靠抽象插画，直接用**高帧率实机片段 + 极简播放/剪辑界面**建立信任；文案极短、直击核心动作（录、剪、发）。 |
| **SteelSeries GG / Moments** | [steelseries.com/gg/moments](https://steelseries.com/gg/moments) | 暗灰模块化生态中枢，展示 GG 套件下的多模块分工（Moments 剪片 / Sonar 音频等），核心视觉是**带游戏事件标记点的剪辑时间轴**。 | 证明「多模块工具合集」可以在同一品牌下保持轻量清晰；时间轴上的事件节点（对应我们的枪声峰值）是游戏选片工具最具辨识度的视觉符号。 |
| **Outplayed (Overwolf)** | [outplayed.tv](https://outplayed.tv/) / [overwolf.com](https://www.overwolf.com/app/Overwolf-Outplayed) | 深灰工业实用风，首屏展示真实桌面端 UI 截图：视频窗 + 底部事件标记时间轴 + 多片段列表，并辅以支持游戏数等硬指标。 | 建立「可靠本地工具」的工程信任感：真实时间轴与列表结构直接可见，但用低饱和深灰容器承托，不与游戏画面争色。 |
| **Allstar.gg** | [allstar.gg](https://allstar.gg/) | 深底配少量高饱和紫/品红点缀，首屏强调极低门槛（直接输入 SteamID / 查战绩），右侧配 16:9 与 9:16 实机高亮成片。 | 交互上降低首屏决策摩擦；视觉上仅把高亮色留给 CTA 与关键状态，底色保持深暗。 |
| **Powder.gg** | [powder.gg](https://powder.gg/) | 暗黑卡片布局，强调「长录屏/直播 VOD → 自动切片成片」的 AI 转化流程，配硬件/本地 NPU 性能背书。 | 把「长录屏自动找高光」的输入→输出过程可视化，比纯文字罗列参数更直观。 |

> 补充参考：仓库已有记录 [visual-motion-ui-exploration.md](./visual-motion-ui-exploration.md) 中分析的 **ALGS 官网**（[algs.ea.com/en](https://algs.ea.com/en)）同样验证了「展示区有张力、信息区保持安静黑底、强调色严格受控」的规律。

### B 类：高质感视频协作与帧级审片标杆

| 产品 | 一手官方来源 | 视觉系统与审片体验亮点 | 值得借鉴的设计规律 |
| --- | --- | --- | --- |
| **Frame.io V4**（Vapor 设计系统） | [frame.io](https://frame.io/) / [frame.io/v4](https://frame.io/v4) | 业内最高水准的视频审片 UI：全局冷近黑（`#090A18`），面板采用阶梯暗灰（`#12131D` → `#161722` → `#1D1F2C`），视频舞台槽降为纯黑 `#000000` 保证色准；仅用极细低透明度分隔线（~5%–8% 亮度）；单一品牌强调色（靛蓝 `#5B53FF` / 交互蓝 `#6199F6`）。 | **直接命中我们的两大功能**：区间评论（对应选片区间）、帧级定位、画面手绘标注（对应暂停画笔）。证明「顶级审片感 = 阶梯中性暗灰 + 极细 1px 描边 + 纯黑视频槽 + 克制单强调色」。 |
| **Descript** | [descript.com](https://www.descript.com/) | 明亮清爽与暗黑双模式可选，首屏极简大标题 + 真实产品交互演示视频，突出「把视频编辑变得像改文档一样直觉」与团队时间轴批注协作。 | 首屏只讲一个最清晰的认知锚点，并立刻用真实操作画面印证；协作功能以时间轴锚点形式自然呈现，不堆砌功能表。 |
| **Loom** | [loom.com](https://www.loom.com/) | 浅色极简 SaaS 典范：高留白浅底、深藏青/近黑粗标题、圆润高对比主 CTA，以及带清晰播放按钮与真实界面语境的视频演示框。 | 证明**浅色编辑风一样可以承载视频产品**——前提是底色纯净无干扰（白/浅灰），通过干净的投影与圆角画框把视频托举出来。 |
| **Replay.io** | [replay.io](https://www.replay.io/) | 面向专业用户的「时间旅行」录屏调试工具，首屏直接嵌入高精度的视频回放 + 时间轴 Scrubber 预览，一眼看懂逐帧回溯价值。 | 针对偏硬核/极客向用户（FPS 玩家也类似），把「时间轴可拖、可逐帧」作为首屏核心互动比营销空话有效 10 倍。 |

### C 类：双产品/多模式门户架构与顶级工艺标杆

| 产品 / 标准 | 一手官方来源 | 多模式组织与顶级视觉工艺 | 值得借鉴的架构与审美规则 |
| --- | --- | --- | --- |
| **Linear** | [linear.app](https://linear.app/) | 近黑画布（`#08090A`）+ 精细表面阶梯（`#0F1011` / `#141516` / `#18191A`）+ 1px 极细半透明白边（`rgba(255,255,255,0.06–0.08)`）+ 负字距紧致标题 + 单一主强调色 + LCH 感知均匀配色。 | 「高级感」的核心来源：**去掉粗黑线框与廉价投影，改用微妙的明度阶梯 + 1px 发丝线 + 精准字距 + 克制微光**。 |
| **Figma**（Design + FigJam + Dev Mode） | [figma.com](https://www.figma.com/) | 经典的 **Hub-and-Spoke（中枢-分支）多产品门户**：顶栏按产品清晰分流，首屏用统一叙事串联多个工具，页面下方展示**跨工具接力流**（如 FigJam 构思 → Design 设计 → Dev Mode 交付）。 | 完美解答「两个独立工作区怎么合在一个主页又不混淆状态」：**顶栏平级分流 + 首屏双轨入口 + 下半屏讲清「本地选片 → 一键直传复盘房」的接力关系**。 |
| **Raycast** | [raycast.com](https://www.raycast.com/) | 极简暗色工艺：高对比白字、克制微弱红粉光晕、紧致快捷短句（*"Fast. Think in milliseconds."*）+ 键盘快捷键徽章融入 UI 演示。 | 非常适合 Apex 硬核玩家群体：把 `I / O` 裁点、`← / →` 逐帧、`P` 激光笔、`B` 画笔以精致键盘键帽微标签呈现，瞬间拉满专业感。 |
| **Runway** | [runwayml.com](https://runwayml.com/) | 纯黑/深炭底色 + **全出血无边框动态视频英雄画幅** + 电影字幕感超大紧致标题（line-height `~1.0`，负字距）+ 无多余 UI 边框干扰。 | 「首屏震撼感」的终极范式：让真实视频本身撑满视觉，UI 界面退隐为极轻量浮层与排版。 |
| **DaVinci Resolve** | [blackmagicdesign.com/products/davinciresolve](https://www.blackmagicdesign.com/products/davinciresolve) | 工业暗色影院风 + 多工作页（剪辑/调色/音频/协作）一体化呈现；官方偏好设置明确提供中性灰背景以消除色偏。 | 验证专业视频软件对「中性低饱和外围界面」的绝对共识，以及「单机本地剪辑 + 多人协作」同属一条后期流水线的定位方式。 |
| **Vercel** | [vercel.com](https://vercel.com/) | 极致纯净的瑞士单色白底（`#FFFFFF`/`#FAFAFA`）+ 极淡 4% 黑结构网格线 + 实心黑主按钮配描边次按钮 + 巨量留白。 | 与我们现有的 `site/style.css`（纯白/浅灰/黑胶囊按钮）血脉同源，是最容易实现「门户 ↔ 工作区零割裂」的浅色标杆。 |
| **CapCut** | [capcut.com](https://www.capcut.com/) | 明快直给的动作导向首屏，多端入口清晰，直接把工具能力做成可一眼看懂的即时展示。 | 提醒我们首屏 CTA 必须直给、无歧义，不能让用户猜「点哪个按钮去剪片、点哪个去建房」。 |
| **Apple HIG & ITU/SMPTE** | [Apple HIG Dark Mode](https://developer.apple.com/design/human-interface-guidelines/dark-mode) | 明确指出媒体沉浸场景下 UI 必须退后（recede）；中性灰/暗灰外围可防止视觉疲劳与同时对比偏色。 | 为彻底弃用 `#F3ACF0` 全屏荧光粉底色提供客观科学依据。 |

---

## 3. 提炼出的 4 条核心设计共识（无论选哪套方向都必须遵守）

1. **中性画布绝对优先，把色彩权还给 Apex 实机画面**：整页底色只用**纯净暗夜中性灰**或**纯净纸白/浅冷灰**；禁用全屏高饱和彩底、禁用 `border-radius: 0 !important` 粗黑框、禁用 7 色大杂烩。全局品牌强调色严格控制在 **1 种主色 + 语义色仅用于数据层**（枪声峰值珊瑚红、选区电蓝、队友画笔/在线绿）。
2. **真实 16:9 实机录像直接站 C 位，彻底删掉点阵粒子字玩具框**：利用项目里已有的真实素材（`demo-apex-clip.mp4` 14 秒交火实录、`demo-walkthrough.mp4` 38 秒工作流实录、`replay-poster.jpg` 与双人画笔路径），在首屏直接展示可交互的真实画面。
3. **顶栏与路由：多页同壳、零共享状态（Route A）**：统一简洁顶栏（高度 `56px–60px`）：`Brand` | `主页` · `本地选片` · `联机复盘` · `模型实验室` | 右侧双入口操作或语言切换。本地选片指向 `index.html`（纯离线 0 上传），联机复盘通过 `review-room-links.mjs` 打开独立复盘房，隐私边界与状态隔离清晰明了。
4. **首屏极简、下方渐进披露（Progressive Disclosure）**：首屏只完成 3 件事——① 一句话听懂两个能力是什么，② 立即看到震撼的实机交互视觉，③ 1 秒点进「本地选片」或「联机复盘」。长文对比（本地 vs 云端）、38 秒操作实录、4 大细节能力卡片、网络 P2P 隐私说明全部优雅下沉到第二、三屏。

---

## 4. 四个经过实战检验的视觉 + 布局方向（可直接拍板做 Prototype v2）

下面 4 套方案各有明确的一手标杆出处，均给出**可直接落地的色板阶梯、字号比例、首屏构图、双模式 Demo 交互与上下屏节奏**：

---

### 方向一：暗夜后期审片台（Dark Cinema Studio）
> **标杆血统**：Frame.io V4（Vapor） × Linear × DaVinci Resolve

- **视觉气质**：专业影视级暗黑剪辑与审片仪，沉静、精密、极具「高级工具感」，对 FPS 高对比实机画面最友好。
- **色彩与表面阶梯**：
  - Page Ground：`#090A0D`（深曜石近黑，非刺眼纯黑）
  - Surface 1（卡片/导航浮层）：`#111318`
  - Surface 2（悬停/控件底）：`#181B22`
  - Video Stage Well（视频承托槽）：`#000000`（保证实机色准）
  - Border：`1px solid rgba(255, 255, 255, 0.08)`（悬停 `0.16`），圆角体系 `14px`（外框）/ `10px`（内卡）/ `8px`（控件）
  - Text：主文 `#F4F5F7`，次文 `#9CA3AF`，微标签 `#6B7280`
  - Accent：主按钮用纯净雪白 `#F8FAFC`（黑字 `#090A0D`）保证极致高级感；唯一冷蓝点缀 `#3B82F6`（激活态/选区），数据语义色仅用于波形枪声 `#F43F5E` 与联机在线 `#10B981`。
- **排版比例**：
  - H1：`clamp(34px, 4.4vw, 56px)`，字重 `700`，行高 `1.08`，字距 `-0.03em`
  - Lead：`17px` / 行高 `1.55` / 限宽 `54ch`
  - Meta / Timecode / 键帽：`12px–13px` `JetBrains Mono` 等宽数字（`tabular-nums`）
- **首屏构图与实机视频位置**：
  - 居中极简头部（仅占首屏上方 ~28% 高度）：单行微徽章（`0 字节本地选片 · 最多 6 人 P2P 同步复盘`）→ 1 句核心 H1 → 1 行简短副标题 → 双主操作按钮（实心白 `进入本地选片` + 1px 描边透明 `创建 / 加入复盘房`）。
  - 首屏核心 65% 面积：一块 `1160px` 宽的**一体化影院级交互舞台**（顶部极细高光折射边 + 极淡冷色环境光晕）。舞台顶部居中悬浮分段胶囊开关：`[ 本地枪声选片 ]` | `[ 多人同步复盘 ]`。
    - 切到 **本地选片**：真实播放 `demo-apex-clip.mp4`，底部是高精音频波形 + 枪声峰值红点 + 3 个可点选候选区间（点击即跳点试听，支持拖入自己的 MP4/MKV 本地预览）。
    - 切到 **多人复盘**：同一 16:9 舞台平滑切入慢放 0.5× 演示 + 实时 SVG 双人暂停画笔路径（小林/小北色标）+ 模拟激光笔余晖 + `← / →` 逐帧键帽提示。
- **下方渐进披露节奏**：
  - 第 2 屏：**两条工作流如何接力**（Figma 式流程条：`本地 30GB 原盘秒开 → 枪声自动标出候选 → 一键直写硬盘 或 直传复盘房 → 6 人同步慢放画笔讨论`）。
  - 第 3 屏：切换式深度展示（含 38 秒真实工作流录屏 `demo-walkthrough.mp4` + 本地 vs 云端数据对比表）。
  - 第 4 屏：2×2 精致暗色 Bento 细节网格（WebCodecs 分块流、4 层音频 SED、P2P 限速防抢带宽、离房自动清理）。

---

### 方向二：极简白底工作室（Editorial Light Studio）
> **标杆血统**：Vercel × Loom × 现有本地工作区（`site/style.css` & `room.css`）原生延伸

- **视觉气质**：像美术馆画册与苹果官网般通透、轻盈、零攻击性；与现有的本地工作区和经典复盘房视觉 **100% 无缝衔接**，点击进入应用零割裂。
- **色彩与表面阶梯**：
  - Page Ground：`#FAFAFB`（极浅冷纸白）+ 极淡结构背景点/网格（`rgba(15, 17, 21, 0.035)`）
  - Surface：`#FFFFFF`（纯白浮卡），低层填充 `#F3F4F6`
  - Video Bezel（深色实机画框）：`#0D0F12`（圆角 `18px`，配多层柔影 `0 24px 64px -16px rgba(15,17,21,0.18), 0 2px 6px rgba(15,17,21,0.06)`，让暗黑视频在白纸上如投影般立体浮起）
  - Border：`1px solid rgba(15, 17, 21, 0.08)`
  - Text：主墨 `#111318`，次文 `#525866`，淡字 `#8A92A3`
  - Accent：主按钮实心深墨胶囊 `#18181B`（与 `site/style.css` 的 `button.primary` 完全一致），次按钮纯白 1px 细边胶囊；局部功能强调色仅用钴蓝 `#2563EB`（选区/复盘激活）与信号红 `#E11D48`（枪声峰值）。
- **排版比例**：
  - H1：`clamp(34px, 4.2vw, 54px)`，字重 `750`，行高 `1.12`，字距 `-0.03em`
  - 章节标题 H2：`clamp(24px, 2.6vw, 34px)`，字重 `700`
  - 正文：`15px–16px`，高留白（Section 间距 `88px–112px`）
- **首屏构图与实机视频位置**：
  - 左文右画或上文下画的瑞士网格构图：上方极净留白 + 精准中文大标题 + 左右并列主次 CTA + 简短信任注脚（`免注册 · 原片不上传 · 支持 MP4 / MKV / MOV`）。
  - 下方托举一个深色圆角影院框（内嵌双模式切换：选片波形态 / 复盘画笔态），右侧可收放精简信息条（3 条候选或 3 个复盘场景快捷点）。
- **下方渐进披露节奏**：
  - 第 2 屏：白底双栏视觉章节——**01 本地枪声快剪**（左操作录屏、右 3 步精简说明）与 **02 队友同步复盘**（左画笔/慢放演示、右 3 步说明 + 快捷建房/加入入口）。
  - 第 3 屏：极简对比表（本地浏览器 vs 传统云端剪辑站）+ 隐私承诺单卡（`原片全程留本机` 与 `复盘仅传手动选中片段，空闲 6 小时自动销毁` 并列呈现）。

---

### 方向三：电影级全幅实机首屏（Full-Bleed Atmospheric Reel）
> **标杆血统**：Runway × ALGS 赛事转播包装 × SteelSeries Moments

- **视觉气质**：**第一眼最具视觉冲击力与电竞热血感**。彻底去掉“网页盒子”的束缚，让真实 Apex 交火实机画面像电影预告片/赛事转播画面一样铺满首屏。
- **色彩与表面阶梯**：
  - Page Ground：`#0A0B0E`
  - Hero Backdrop：真实 `demo-apex-clip.mp4` 以全出血宽幅铺开（`min-height: 86svh`），上方叠加精细双向影院暗角遮罩（左侧与底部平滑渐变至 `rgba(10,11,14,0.92)`，确保文字对比度 > 10:1，同时右上与中心区域完全通透展示交火画面）
  - Translucent HUD Glass：`rgba(16, 18, 24, 0.68)` + `backdrop-filter: blur(14px)` + `1px solid rgba(255,255,255,0.12)`
  - Accent：克制的赛事级朱红 `#EF4444`（仅用于极小实况圆点、播放头细线与枪声脉冲条）+ 纯白高对比主按钮 `#FFFFFF`。
- **排版比例**：
  - H1：`clamp(40px, 5.6vw, 72px)`，紧致海报感（行高 `1.04`，字距 `-0.035em`），放在首屏左下黄金视觉区
  - 实时悬浮时间码 / 音频波形条贴在首屏最底边缘，像专业监视器底部的低存在感 OSD（不遮挡准星与游戏 HUD）。
- **首屏构图与实机视频位置**：
  - 顶栏极轻（透明底，滚动后变为暗色毛玻璃）。
  - 首屏全幅运行实机画面；右下角有一颗极精致的玻璃胶囊切换器：`[ 01 枪声自动选片演示 ]` / `[ 02 队友同帧画笔演示 ]` + 静音按钮。切换为 02 时，画面慢放至 `0.5×` 并在画面中优雅浮现双人战术路线标注与激光笔轨迹。
  - 首屏左下角直接给出清晰双按钮：`开始本地选片`（实心白） + `打开联机复盘房`（毛玻璃细边） + 轻量文字链 `拖入本地录像试看 ↓`。
- **下方渐进披露节奏**：
  - 向下滚动立刻告别全幅画面，进入**绝对安静的暗灰信息区**（严格遵循 ALGS「展示区丰富、信息区安静」原则）：
    - 第 2 屏：可动手操作的工作台实景预览（保留完整 16:9 非裁切播放器 + 真实可拖拽波形时间轴，支持用户拖入本地文件试看）。
    - 第 3 屏：双产品能力精简矩阵（左列「本地选片」、右列「联机复盘」，各 3 条核心规格，无废话）。

---

### 方向四：双生工具平权中枢（Dual-Hub Split Portal）
> **标杆血统**：Figma 多产品门户 × Raycast × Outplayed

- **视觉气质**：理性、高效、结构美感极强；专门为**两个完全平权、高频回访的独立工具**设计，一进首页不用找标签页，左右一眼分流。
- **色彩与表面阶梯**：
  - Page Ground：`#0C0E13`（深石板暗底）
  - Portal Card Surface：`#13161F`（悬停抬升至 `#181C27` + 极细顶部色光边）
  - Inner Stage：`#07080B`
  - Border：`1px solid rgba(255, 255, 255, 0.08)`，圆角 `16px`
  - Dual Subtle Accents（仅用于各自卡片顶部 1px 微光、标签与主 CTA 悬停，绝不铺满背景）：
    - 左轨「本地枪声选片」：理性电蓝 `#3B82F6`
    - 右轨「多人联机复盘」：协作翡翠绿 `#10B981`
- **排版比例**：
  - 顶部精炼单行总纲 H1：`clamp(28px, 3.2vw, 42px)`（仅占顶部 `~110px` 高度，把 75% 首屏空间全部让给双生交互门户卡！）
  - 卡片标题：`22px–24px`，字重 `700`；技术指标微标签：`12px` 等宽字。
- **首屏构图与实机视频位置**：
  - 桌面端首屏直接呈现 **50% / 50% 双生高质感视频门户卡**：
    - **左卡 · 本地枪声选片**：内嵌干净的 16:9 实机录像 + 紧凑音频枪声波形条（悬停或点击即可交互试听候选片段）+ 3 个极简核心指标（`0 字节上传` · `几十 GB 秒开` · `批量直写硬盘`）+ 主按钮 `进入本地选片工作区`。
    - **右卡 · 多人联机复盘**：内嵌干净的 16:9 实机慢放画面 + 悬浮双人画笔轨迹与 `0.5× SYNC · 6P` 状态胶囊 + 3 个极简指标（`帧级同步` · `激光笔 / 画笔` · `P2P 直连限速`）+ 主按钮 `创建复盘房` 与次操作 `凭口令加入`。
  - 两张卡片之间有一条极精致的轻量视觉连接提示（`选片完成后，可一键直传复盘房 →`），把两个隔离的工作区在用户心智中自然闭环。
- **下方渐进披露节奏**：
  - 第 2 屏：可展开的「沉浸单舞台实机体验区」（给想先试用拖入本地录像、或想看 38 秒完整流程录屏的新访客）。
  - 第 3 屏：架构与隐私透明度面板（明确说明「两套系统状态零共享、全片留本机、复盘房离房自动清理」）。

---

## 5. 四套方向横向速览对比表（供直接拍板）

| 维度 | 方向一：暗夜后期审片台 | 方向二：极简白底工作室 | 方向三：电影级全幅实机首屏 | 方向四：双生工具平权中枢 |
| --- | --- | --- | --- | --- |
| **核心标杆** | Frame.io V4 × Linear × DaVinci | Vercel × Loom × 现有工作区 | Runway × ALGS × SteelSeries | Figma × Raycast × Outplayed |
| **底色基调** | 深曜石暗灰 `#090A0D` | 纯净纸白 `#FAFAFB` + 暗黑画框 | 深炭黑 `#0A0B0E` + 全幅视频 | 深石板灰 `#0C0E13` |
| **第一眼震撼感** | ★★★★☆（精密高级） | ★★★★☆（通透干净） | ★★★★★（电影级最炸裂） | ★★★★☆（清晰利落） |
| **双功能发现效率** | ★★★★☆（顶栏双 CTA + 舞台双 Tab） | ★★★★☆（双 CTA + 下屏双章） | ★★★☆☆（右下角切换演示） | ★★★★★（首屏 50/50 零切换直达） |
| **与现有工作区衔接度** | ★★★★☆（极契合复盘暗色影院） | ★★★★★（与 `site/index.html` 100% 同源） | ★★★★☆（品牌入口强张力，下屏趋静） | ★★★★☆（双卡视觉清晰隔离） |
| **实机画面完整度** | 100% 完整 16:9 无裁切 | 100% 完整 16:9 无裁切 | 首屏氛围全幅 + 第 2 屏完整 16:9 | 双 16:9 完整无裁切 |
| **最适合的产品定位** | 偏「专业电竞视频后期工作站」 | 偏「轻量克制工具 + 无缝进入工作区」 | 偏「第一眼拉满记忆点的品牌门户」 | 偏「老用户高频直达双工具入口」 |

### 推荐收敛建议（供拍板参考）
- 如果最看重**「第一眼就要高级、干净、让游戏画面本身发光」**，优先在 **方向一（暗夜后期审片台）** 与 **方向三（电影级全幅实机首屏）** 中二选一（甚至可在原型 v2 中将方向一作为稳健主推、方向三作为高冲击对比）。
- 如果最看重**「两个独立工具平权直达、老玩家打开一秒进选片或建房」**，选 **方向四（双生工具平权中枢）**。
- 如果最看重**「和当前纯白本地工作区 `site/index.html` 完全无缝一体、白天观感最轻盈」**，选 **方向二（极简白底工作室）**。

---

## 6. 参考来源清单（Primary Sources）

1. Insights.gg — Official Esports VOD Review Platform: https://insights.gg/
2. Medal.tv — Official Gaming Clipping Platform: https://medal.tv/
3. SteelSeries GG & Moments — Official Product Pages: https://steelseries.com/gg , https://steelseries.com/gg/moments
4. Outplayed by Overwolf — Official Product Pages: https://outplayed.tv/ , https://www.overwolf.com/app/Overwolf-Outplayed
5. Allstar.gg — Official Gaming Highlights Platform: https://allstar.gg/
6. Powder.gg — Official AI Gaming Clipping Platform: https://powder.gg/
7. Frame.io V4 (Vapor Design System) — Official Product & Review Architecture: https://frame.io/ , https://frame.io/v4
8. Descript — Official Video Editing & Collaboration Homepage: https://www.descript.com/
9. Loom — Official Async Video Messaging Homepage: https://www.loom.com/
10. Replay.io — Official Time-Travel Debugging Homepage: https://www.replay.io/
11. Linear — Official Product & Design System: https://linear.app/
12. Figma — Multi-Product Suite Homepage (Design, FigJam, Dev Mode): https://www.figma.com/
13. Raycast — Official Homepage: https://www.raycast.com/
14. Runway — Official Cinematic Video Platform Homepage: https://runwayml.com/
15. Blackmagic Design DaVinci Resolve — Official Product & Neutral UI Reference: https://www.blackmagicdesign.com/products/davinciresolve
16. Vercel — Official Editorial Monochrome Design Reference: https://vercel.com/
17. CapCut — Official Video Editor Homepage: https://www.capcut.com/
18. Apple Human Interface Guidelines — Dark Mode & Immersive Media Principles: https://developer.apple.com/design/human-interface-guidelines/dark-mode
19. ALGS Official Site (referenced via internal design log `docs/design/visual-motion-ui-exploration.md`): https://algs.ea.com/en
