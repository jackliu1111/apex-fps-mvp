# AutoClip 怎样找游戏高光，Apex Local Cut 可以借鉴什么

调研日期为 2026-12-01。本文核对了 AutoClip 提交 `30d9246` 的 Studio 游戏高光入口、模型请求、筛选规则、测试和作者公开的运行记录。本次没有调用视觉服务或用 Apex 录像测模型准确率。[AutoClip 源码快照](https://github.com/zhouxiaoka/autoclip/tree/30d9246a806d1f01b95bedca8548c36260bed4f0)

**AutoClip 用有时间戳的解说或画面提名事件，再用画面证据和规则决定留哪一段。** 最接近 FPS 击杀识别的实现，是从候选的有序画面读取本玩家 HUD 的累计淘汰数，再校验同一局内的数值变化。精彩操作还可以通过可见的操作与结果、翻盘、达成目标、技术演示等证据提名。这个机制能解释为什么一个片段被保留，但没有给出 Apex 逐次击倒、击杀的实测准确率。[游戏复核提示及数据结构](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L352-L429)、[核验和排序规则](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L514-L559)

## 哪个模型看到哪些材料

### 解说丰富的回放

自动规划在适用条件下先检查已有字幕覆盖率，必要时检查分散在全片的五个 10 秒语音活动窗口。走游戏解说路线时，读取或生成带时间的 SRT，按时间与文字量分块，让文本模型给出关键操作、随后的反应、事件类别、得分和原句。代码校验两个时间锚点、原句是否出现在附近字幕，并把剩余时长按 60% 放在操作前、40% 放在反应后。事后复述还有单独的起点调整。模型提名按结果和分数排序，过度重叠的候选去重。自动模式、时长、降级状态和发送原片帧的权限等条件满足时，再取画面复核。显式字幕路线可以只用文字产生草稿。[自动规划](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/planning.py#L394-L411)、[语音活动检查](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L62-L79)、[任务分派](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/jobs.py#L2937-L2953)、[解说提名](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L982-L1048)、[时间锚点与补充复核](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L1065-L1123)

### 常规视觉扫描

这条视觉入口接受 1 秒至 2 小时的素材。FFmpeg 按已知时间取 JPEG，默认宽 640 像素。请求交替放入原片时间文字和图片。初扫间隔为 `max(2 秒, 原片时长 / 60)`，最多 60 帧。对游戏可用音量变化调整部分采样位置。视觉语言模型返回起止秒数、可见依据、类型和观看价值，代码筛掉明确标为菜单、独立领奖和加载的候选。对首选再密采最多 25 帧复核边界，游戏路线另做结果复核，最多保留 6 条。可配置不同视觉模型，环境配置中的 Seed 型号只是一个默认值。[抽帧与请求内容](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/intelligence.py#L525-L567)、[候选过滤与粗扫](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/intelligence.py#L596-L677)、[游戏结果复核](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/intelligence.py#L701-L735)、[模型配置](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/vision_settings.py#L76-L124)

### 采样会过稀的长游戏回放

对游戏，当上述初扫间隔超过 `min(12 秒, 目标片长 / 2)` 时转入分章路线，章数为 `min(6, ceil(原片秒数 / 420))`。每章均匀取 48 帧，允许向前章借一段上下文。模型每章最多提名两个有变化前后帧号的事件，程序还可从可读的 HUD 目标变化补充提名。先把前后帧之间的中点作为候选中心，再用候选内 8 帧确认结果。因而长片中的短促动作有可能完全落入粗扫间隙。[分章触发条件](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/intelligence.py#L624-L634)、[分章、定位与复核](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L782-L870)

游戏音频的另一项用途是查找突然变响的时间，优先在附近核对“最后一个操作、随后的结果、人的反应”。这条路径计算混音的 RMS，也会用语音活动判断解说。实际视觉请求传的是时间戳和图像，所以爆炸、队友惊呼或自己喊了一声都还需要其他证据。[音量变化候选](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L96-L147)、[操作与反应的独立核对](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L173-L228)、[视觉输入](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/intelligence.py#L525-L567)

## 击杀与精彩操作怎样形成判断

1. **复核一段操作。** 模型一次最多看三组候选，每组 8 帧。对长片提名，它能重新看到触发提名的前后帧。对解说提名，它还能收到同期字幕，分别说明画面上发生了什么。程序要求整局获胜有归属于本玩家的最终结果，暂时领先、他人的排名、画面里的人突然庆祝都不足以单独证实夺冠。[复核提示和采样](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L352-L388)、[候选分组及证据帧](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L432-L469)
2. **读取本人淘汰数。** 在启用画面复核的游戏解说分支，若文字提名得到画面支持，程序可读取同局 8 帧上的本人累计淘汰数。校验要求至少三个有效非负整数、读数不下降、首尾至少增加 2，并且有三个不同读数，或首尾读数各至少重复两次。局部读数只增加 1 或缺失且有淘汰线索时，还可能让模型定位 HUD 区域、裁剪放大后再读，OCR 这一步仍可调用视觉模型。源码测试中的 `5, 5, 5, 5, 6, 6, 7, 7` 通过，跨局重置、只涨 1、单帧跳到 82 均未通过。它确认的是该区间内累计淘汰数净增，无法给出每次击倒的精确时刻。其他候选也可以由明确的事件前后证据入选。本次从上游源码独立运行了判定函数，7 组现有测试数据均得到预期结果。[数值规则及补读条件](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L297-L349)、[局部拼图读数](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L654-L692)、[执行分支](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L514-L559)、[七组测试数据](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/tests/test_game_highlights.py#L530-L554)
3. **把事实与观看价值分开。** 除了累计数，自动解说画面复核还接受 `recovery`、`streak`、`elimination`、`milestone` 等有序前后帧支持的判断。演示和意外反应还要找得到同期解说原句。看清最终胜利、前三名次、多次淘汰或有效连击，会进入不同优先级。模型判断和规则仍依赖采样所见，精彩程度也要结合观众偏好。[细分类型与提示](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L396-L429)、[排序和降级](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_highlights.py#L514-L573)
4. **剪成片。** 有了原片时间段，通常能直接生成单镜头草稿。短镜头可以补邻近上下文或与同一事件的其他镜头组合。模型用镜头编号提出拼接方案，程序校验编号、复用、先后关系、间隔与总长。常规独立阈值为 15 秒并受目标时长约束，没有合适组合时，满足 8 秒回退下限的短片也可独立保留。渲染时 FFmpeg 按草稿的原片起点和时长切出每个镜头。[游戏剪辑时长和上下文](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_edits.py#L8-L26)、[成片校验](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/game_edits.py#L68-L110)、[接入视觉高光任务](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/jobs.py#L2998-L3022)、[按起点和时长渲染](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/backend/services/studio/render.py#L486-L511)

## 上游实测暴露的局限

上游记录了一段约 348 秒的跑酷视频。初扫 60 帧，第二轮 25 帧，从约 294.6–311.8 秒提取出矿车避险和计量完成提示。另一次历史试验对两段《俄罗斯方块》回放自动选路，一段的 5 个候选全都错过预先标记的第一名结算，另一段虽从 38:30.15 保留了主播反应，开头棋盘却已经冻结，缺了最后一手操作。两次记录分别说明流程可以工作，以及只抓到“结果画面”仍会剪掉精彩动作。它们覆盖的游戏、模型与代码版本都限制了对当前 Apex 表现的推断。[跑酷视觉扫描运行记录](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/docs/evidence/visual-scan-validation-20260927.json)、[上游自动选路实测](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/docs/OBS_POST_STREAM_DESIGN.md#L13-L17)、[同一回放指定路线的对照](https://github.com/zhouxiaoka/autoclip/blob/30d9246a806d1f01b95bedca8548c36260bed4f0/docs/OBS_POST_STREAM_DESIGN.md#L70-L79)

## Apex Local Cut 现有的候选从哪里来

当前浏览器主线使用 EfficientSED。它在 16 kHz 音频上以 10 秒为窗口、5 秒为步长推理，每 40 毫秒得到一组声音类别分数。生成枪声候选时只取 `Gunshot, gunfire` 和 `Machine gun` 两类，各自做三帧中值平滑，只要一类超过阈值就进入事件区间。每段事件前后各留 5 秒，扩展后的区间相隔不超过 5 秒就合并。一段候选因此可以容纳连续几轮交火。[模型配置](../site/model-registry.mjs#L1-L18)、[区间生成](../site/browser-analysis.mjs#L11-L42)、[合并条件](../site/candidate-ranges.mjs#L1-L14)

声音可以来自本人、队友、敌人或远处交火。当前流程把区间交给用户在原录像里复核，允许调整边界和决定是否保留。人工保留表达的是剪辑选择，无法直接当作“本人击杀”的标注。项目也明确承诺视频解码、分析和导出在本机完成。[领域术语](../CONTEXT.md#L13-L29)、[首版检测范围](adr/0001-audio-model-first.md#L6-L10)、[本地处理约定](../README_zh.md#L28-L34)

项目封存的旧版做过伤害数字定位和识别，历史记录指出长录像处理慢、关键帧可能漏掉短暂变化，单帧 OCR 误读也会产生错误候选。这给候选内取样、多帧核对和关注漏检留下了直接的对照经验。[旧版范围与已知问题](archive/archive-version0.md#L24-L36)

> 后续补充（PR #132）：主线波形时间轴已将声音展示层升级为 5 组，在枪声、语音、音乐和冲击／碎裂之外新增手雷／爆炸（`Explosion`、`Boom`、`Artillery fire`）与枪声同置于前景顶边融合展示，详见 [`site/lab-display-groups.mjs`](../site/lab-display-groups.mjs)。

## 视觉证据能否让玩家更快找到自己的击倒

建议先做一次离线对照。给相同的枪声候选，比较现有的音频候选顺序、用本地 HUD 文本和规则重排、在相同材料上加视觉语言模型重排三组结果。先用本人击倒和本人淘汰这两类可核实的结果验证增益，再让玩家单独评价一段操作值不值得剪。分别记录每组找到的事件，以及玩家愿意保留的片段。

| 实验环节 | 具体做法 |
| --- | --- |
| 准备输入 | 从候选对应的原录像取带时间戳的前后连续画面，保留全画面和原始分辨率的 HUD 局部。可先稀疏采样，在击倒提示、淘汰提示或击杀信息变化附近加密。短暂提示可能落在两次采样之间，须把这一类漏判单列。 |
| 约束输出 | 每条判断给出原片时间、事件类别、归属和支持它的帧号或文字，例如“画面出现本人击倒提示”。分别允许“观察到击倒、归属不明”和“只看到交火”。全局击杀栏可能是其他人的战果，伤害数字只表明发生了伤害。多人击倒按事件分别记时，同一条 HUD 提示跨帧出现只算一次。 |
| 保留剪辑上下文 | 用事件时间把播放头带到证据附近，候选仍可播放交火前的铺垫和结果出现后的反应。重排和证据先服务人工复核，首轮在本机处理有权使用的录像。 |
| 准备真值 | 选不同对局，覆盖本人击倒、淘汰、只有伤害、队友击倒、观战、远处交火，按整局分开调试与评测。除音频候选外，另抽完整时间区间逐一标注，其中的安静片段也保留。只评候选内会漏算第一阶段错过的高光。 |
| 衡量收益 | 先数人工标注的本人事件有多少落在音频候选内，再对各方案比较击倒/淘汰的精确率、召回率、每次排前 5 的候选里有几条值得剪、每小时录像要花多少分钟复核。另记视觉推理耗时及每小时调用成本。 |

项目里的一分钟真实样本适合做第一条输入输出检查。样本记录已人工确认第 19 秒附近出现开火、命中伤害和受击提示。逐事件真值仍需另做标注。可以先检查模型能否准确说出画面里有哪些证据，并在证据不足时保留不确定性。[样本记录](archive/real-combat-sample.md#L19-L21)
