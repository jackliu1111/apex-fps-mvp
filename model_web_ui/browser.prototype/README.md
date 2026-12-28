# 纯浏览器选片工作区

当前主分支只保留这套纯浏览器初版。旧 Python / Electron 实现已转入 [历史归档](../../docs/archive/archive-python-electron.md)。

分析队列与片段复核独立推进。媒体解析、播放、模型推理和选片状态处理均在浏览器执行，静态服务不接收录像上传，也不调用 Python 分析服务。实现依据见 [并行分析与复核方案](../../docs/archive/design/parallel-analysis-review.md) 与 [本地任务清单](../../docs/archive/design/parallel-analysis-review.tasks.md)，真实录像、性能代价及双轴审查见[最新验收记录](../../docs/archive/parallel-analysis-review-validation.md)。

## 启动

正式选片工作区与实时模式统一通过 `model-registry.mjs` 使用浏览器端逐帧模型 EfficientSED（`DEFAULT_MODEL = 'efficientsed'`，40 ms 步距、16 kHz）。EfficientSED 全类别录像外置盘导出实验仍保留在独立入口 [MODEL-LAB.md](MODEL-LAB.md)。

```sh
npm run serve
```

打开 <http://127.0.0.1:8793>，使用支持 WebCodecs 的桌面 Chrome。`npm run serve` 会以 `--port 8793` 调用 `model_web_ui/browser.prototype/serve.py`（直接运行 `python3 model_web_ui/browser.prototype/serve.py` 时默认端口为 `8792`）。纯静态页面与默认模型资产（`vendor/`、`efficientsed/`）已统一归入仓库根目录下的自包含发布目录 [`site/`](../../site)，`serve.py` 默认直接读取 `site/` 与 `site/assets/`，Cloudflare Pages 或服务器从 Git 拉取后可直接将根目录指向 `site/` 部署。需要独立后台预览时使用 `--background`；开发阶段测试实验资产时仍可通过 `--assets /绝对路径` 覆盖资产目录。


## 故障排查：模型清单无法读取（HTTP 404）

页面通过 `/assets/` 从 `--assets` 目录读取模型清单和权重。出现该错误时先确认文件仍在：

```sh
ASSETS=/absolute/path/to/assets   # 与启动命令的 --assets 相同
ls "$ASSETS/efficientsed/model.json" "$ASSETS/efficientsed/fmn10-tf256.onnx" "$ASSETS/efficientsed/frontend.json"
```

文件缺失时按「开发阶段重建资产」重建，或把 `--assets` 指向完整目录。`serve.py` 启动时也会打印缺失清单；默认的 `/private/tmp` 路径被系统清理后就会出现这种状态，页面本身仍可打开。

`download_runtime.py` 只依赖标准库和 `curl`，可用系统 Python 3.9 补回浏览器运行库；模型清单和权重仍需用导出器重建。

## 操作流程

1. **分析页导入录像**：点击「导入录像」或将文件拖入队列区域，可一次导入多份。文件独立准备，就绪后自动排队分析；队列显示实际分析进度，不需要确认音轨。准备失败、停止或重试只影响该文件。模型在「分析设置与运行记录」中选择，按每个任务固定。导入按钮也支持键盘操作。
2. **随时进入复核**：分析继续，后台切换到下一份录像不会切走正在看的原片。播放器按位置解码完整录像，支持未分析区域和连续播放；离开复核页只暂停播放器，返回保持暂停。播放栏提供音量与静音，默认音量 50%，切换录像保留当前页面会话中的设置；调整为非零音量会取消静音。点击「试听选片」或 Shift+Space 从当前活动选片起点播放，到终点自动暂停并停靠；该选片不必勾选导出，但必须已稳定且未排除。手动暂停、寻道或切换录像取消试听，普通播放恢复全片播放。试听音量不改变导出声音。
3. **调整选片**：正式复核页使用上下双时间轴。上方原片轴显示真实抽样画面、播放头与裁边手柄；下方预测轴显示不可变的分析音频波形和候选标记，点击波形可按当前预测视野直接定位；点击下方预测范围后，上方显示约三倍区间时长，让选片占可见轴约三分之一；靠近片头片尾时平移补足上下文，原片不足时显示全片，并显示裁边手柄。整片定位滑杆常驻在原片轴的同一区域，缩放后仍可直接跳到整片任意位置；跳出局部视野时平移视野以显示播放头，保留缩放和选片。也可点击局部轴或拖动播放头定位，不再另设折叠定位区与手输播放秒数入口；「全片」按钮恢复全片视野并保留选片。拖动只预览边界，松手后提交一次修改并定位切点；Esc / pointercancel 取消本次拖动。方向键微调 0.1 秒，Shift 为 1 秒，手柄最短间隔 0.1 秒。删除只排除当前明确选中范围，不改变其他范围、播放位置或视野；支持撤销、重做、显示已排除与逐段恢复。复核页快捷键统一由 window 接管，点击空白或列表后仍可使用；输入框、下拉框、音量滑块、可编辑内容与弹窗保留自己的键盘行为。Space 播放 / 暂停，Shift+Space 试听当前有效选片，[ / ] 切换候选，M 静音 / 恢复，Ctrl/Cmd+Z 撤销，Ctrl/Cmd+Shift+Z 重做。精确切点输入、列表与批量操作收在可展开区域。
自动枪声候选前后各保留 5 秒，再将重叠、相接或间隔不超过 5 秒的范围连锁合并；更长间隔保留分段。分析中等待可合并的后续范围确定后再标为可复核。会话内重新计算候选时，人工决定与已提交批次不变，无需为合并重新跑模型。

4. **调整筛选**：展开候选列表下方的「筛选与选片规则」，用已有预测分数重算，不重复推理。裁边、明确保留和排除持续保留；与人工范围重叠的补充建议默认不选，完全重复的排除结果隐藏。重置人工选片是独立操作；局部视野的起止控制位于「局部视野与切点说明」。
5. **提前提交导出**：范围确定的选片可在分析完成前提交，本批原片、范围、声音和输出设置立即固定。首次提交选择输出目录，当前页面后续批次沿用；更换默认目录不改变已提交任务。导出等待分析释放资源后串行执行，继续修改用于下一批。取消目录选择或权限不可用时保留为「等待输出目录」，可点击「选择目录并继续」恢复剩余片段。重新选择目录不重做已保存片段，每个成片记录实际目录。所有成片流式写入目录，不提供视频下载链接或内存下载回退。建议使用桌面 Chrome/Edge，并通过 HTTPS 或 localhost 打开页面；API 可用不保证编码或写入权限可用。大批次请选择已挂载且空间充足的外接盘目录，浏览器不能自行验证挂载身份。
6. **确认保存结果**：只有写入流成功关闭才显示「已保存」。取消只停止未完成工作；关闭期间取消会等待关闭结果。附加读回检查失败不删除已保存文件，会单独显示检查错误。未完成文件清理失败时会同时显示原始错误、清理错误与遗留位置，重试成功也保留该提示。任务仅在当前页面内保留，刷新或关闭后需重新导入；活动任务（等待目录、排队、运行中）和未提交选片会请求离页提示，失败、取消、已完成的历史记录不单独触发提示。浏览器可限制提示，强制关闭和系统终止不能依靠提示保护。

脉冲与 440 Hz 双音轨合成媒体仅用于自动回归测试，不再作为产品演示。检测优先使用原片默认且可解码的音轨，必要时回退到其他可解码音轨；这个规则不识别哪条是游戏声音。预览和导出始终使用原片默认声音，与检测回退独立。自动准备不逐条扫描整片音轨。

## 会话与身份边界

复核状态仅存于内存，包括选片、波形、播放位置、撤销历史和导出批次。不再读取或写入复核 IndexedDB 与导航 localStorage，也不提供重新关联入口。旧版浏览器记录保持原样，但当前版本不会加载它们。刷新后工作区为空；已实际保存到磁盘的成片不受影响。只读模型与 ONNX Runtime WASM 静态资产通过浏览器 `Cache Storage`（`apex-models-v1`，带 SHA-256 完整性校验）跨刷新缓存，以加速二次加载，详见 [MODEL-CACHE.md](MODEL-CACHE.md)。

同一页面内导入去重使用名称、大小、修改时间以及首/中/尾各至多 64 KiB 的哈希采样，避免重复排队；不是整文件完整性校验。波形复用分析过程中的解码结果，不为画波形再解码一遍；该优化不等于整体视频提取已经更快。

同一页面会话中，素材身份、请求范围、声音及编码设置一致的目录成片，只在相同目录、原文件仍可读取且大小和修改时间一致时复用。复用索引最多保留 128 个成片；释放索引不删除磁盘文件。刷新后不保留批次、复用索引或目录授权。流式写入的待写编码数据上限为 64 MiB，分块为 256 KiB，配置定义在 `export-policy.mjs`；这不是完整成片缓存，也不是浏览器进程、解码器或编码器总内存上限。

新提交的导出默认沿用原视频分辨率与帧时间，不再限制为 720p，也不强制转换成固定帧率；可变帧率保留原节奏。默认输出 MP4（H.264 + AAC），提交按钮旁可改选 WebM（VP8 + Opus）；两者均重新编码，不等于无损。默认视频码率按像素数估算（每像素 0.15 bit × 60 的预算系数，最低 2 Mbps；该系数不会改变输出帧率）。所有批次均选择目录流式写入。不支持原规格的浏览器明确报错，不自动降低尺寸、帧率或改换格式。MP4 使用普通容器、尾部元数据与按位置分块写入，不为 Fast Start 缓存全部媒体；默认 AAC 192 kbps，WebM 沿用 Opus 96 kbps。

`tests/verify-directory-export.cjs` 覆盖不支持目录选择、取消后重试、后续沿用、权限撤销与离页提醒；目录选择器在系统边界被替换为真实 OPFS 目录。`tests/verify-session-lifecycle.cjs` 另外验证真实录像导出、文件读回及会话清空。OPFS 验证使用浏览器真实写入流，但不等于原生系统目录窗口或用户磁盘目录的验收。

原生验收另使用 `tests/native-directory-acceptance.html` 和 `tests/serve-native-directory.py`，保持系统选择器、Chrome 授权和磁盘操作真实，仅在独立验收页延迟写入、关闭与下一片段权限检查以稳定复现取消时机。2026-10-30 已通过 macOS Chrome 原生选择/取消、撤销授权后等待、拒绝授权、重新选择目录恢复及磁盘文件独立读回；正式产品页面也完成取消与换目录恢复的 MP4 保存。重跑步骤与证据见[ADR 0006 验收记录](../../docs/archive/review/adr6-directory-export-validation-20261030.md)。该验收页只用于本机测试，服务仅监听回环地址；Edge、外接卷拔插和操作系统 ACL 失效仍未验证。

`tests/verify-source-export.cjs` 使用真实浏览器编码短小的合成样本，读回验证 MP4 的 H.264 + AAC 编码，以及 3840×2160 / 60 fps、1920×1080 / 29.97 fps 及可变帧率的尺寸、帧数和逐帧时间戳。使用与下方浏览器验证相同的环境变量运行；该检查不代表长时间 4K 游戏实录的吞吐或画质验收。

页面保留高级分析计时与 JSON 报告。原先的片段转码预览、音轨确认和全局忙碌锁已由独立任务流程替代。播放器画面、请求范围和实际导出范围是不同对象，不承诺逐帧精确切点。

## 浏览器流程验证

先启动静态服务，然后指定本地已有 Playwright 与 Chrome：

```sh
PLAYWRIGHT_MODULE=/path/to/playwright CHROME_EXECUTABLE=/path/to/chrome \
  REVIEW_URL=http://127.0.0.1:8793 \
  node model_web_ui/browser.prototype/tests/verify-review-browser.cjs
```

同样的环境变量也可运行 `tests/verify-review-fixes.cjs`，覆盖单文件身份读取失败／慢读取、目录选择竞态与取消、批量选择，以及实际 WebCodecs 输出中的目录配额失败和逐片段状态恢复。故障只注入浏览器文件读取与目录接口边界，测试使用小型合成媒体；临时目录在验证后删除。

该检查使用真实 WebCodecs 与默认模型 EfficientSED：验证自动分析、完整原片复核、重复导入去重、人工裁边、候选更新期间的输入焦点、提前提交固定批次并实际导出、离页暂停与返回，以及刷新后工作区清空。长录像播放、资源竞争、最终 4 MiB 读取调优和已修复审查问题见[最新验收记录](../../docs/archive/parallel-analysis-review-validation.md)，合成样本不替代性能验收。

EfficientSED 接入与分层波形时间轴回归可使用 `tests/verify-efficientsed-timeline.cjs`（支持 Playwright `PLAYWRIGHT_MODULE` + `REVIEW_URL`，无 Playwright 时可由 `CDP_HARNESS=/tmp/cdp-harness.mjs` 驱动）与 Node 单元对照 `tests/efficientsed-frontend.test.mjs`：

```sh
ASSETS_DIR=/path/to/assets SAMPLE_PATH=/path/to/sample-combat.mp4 \
  node model_web_ui/browser.prototype/tests/verify-efficientsed-timeline.cjs

ASSETS_DIR=/path/to/assets node --test model_web_ui/browser.prototype/tests/efficientsed-frontend.test.mjs
```

`verify-efficientsed-timeline.cjs` 覆盖：参考波形与 PyTorch 概率对照（`maxError < 1e-4`）、自定义注册模型经真实 `inference-worker.js` 边界推理、默认 EfficientSED 单次解码（`decoderPasses === 1`）、`#player-overview-distribution` 与 4 组无 `softmax` 分层画布渲染、40 ms 金字塔缩放平移及播放/寻道 `toDataURL()` 不变性、`#waveform-group-toggles` 开关隔离、`#source-hover` 时间与 4 组原始分数、裁边/排除与 OPFS 目录导出、1440×900 / 1280×800 零滚动与刷新清空。未传 `SAMPLE_PATH` 或设 `SYNTHETIC=1` 时自动使用合成媒体。

## 开发阶段重建资产

以下仅是开发者转换和打包步骤，不是网站用户的安装步骤。开发依赖单独列于 [`scripts/requirements-browser-export.txt`](../../scripts/requirements-browser-export.txt)，不再通过旧 Python 服务的 `pyproject.toml` 安装。当前项目已全面迁移至 EfficientSED（导出步骤见 [MODEL-LAB.md](MODEL-LAB.md) 与 `export_efficientsed.py`）；旧版 BEATs 与 EfficientAT 导出器及资产已移除。

`download_runtime.py` 只依赖标准库和 `curl`，可用系统 Python 3.9 补回浏览器运行库：

```sh
python3 model_web_ui/browser.prototype/download_runtime.py --assets site/assets
```

重建后用 `python3 model_web_ui/browser.prototype/serve.py --assets /path/to/assets` 指向新资产。

## 范围与限制

- 当前通过 WASM CPU 运行，未接 WebGPU；并发等待与吞吐以验收记录中的真实测量及其覆盖范围为准。
- 不读取整份视频进内存，不保留完整导出 Blob 等待下载。目录写入队列有独立容量边界；任意浏览器、配额和长时间后台生命周期仍不在验收保证内。
- 音频重采样和多声道混音由浏览器完成，尚未证明与 FFmpeg 全链路数值一致。模型合成基准对照不能替代真实录像验证；在未建立人工标注真值集前，不宣称 Apex 识别准确率或召回率。
- 分析内存中只保留枪声两类原始分数（用于候选派生与会话内调参重算）以及当前会话的四组（枪声、语音、音乐、冲击／碎裂；脚步预测过多，已从展示层移除）展示分数与多级金字塔缓存，均不跨刷新持久化；不实现已归档 Python 服务的完整 447 类预测存档或分析断点续算。视觉展示层对 `<= 80 ms` 同组内部断点做纯展示连接（`>= 0.2` 截断、低振幅枪声 `4 CSS px` 最小顶边指示），不改写原始分数、悬停原值、候选判定或人工复核决定。人工复核记录可独立在当前会话中编辑与撤销。
- 格式支持取决于浏览器与 Mediabunny；不支持的解码／编码会显示失败。MP4 和 WebM 重编码均不保证原视频质量；声音沿用原片默认音轨，声画边界仍需人工复核。
- 候选不代表本人开枪、命中或击杀；分析自动音轨策略与默认声音保留规则见上文。

当前工作区实测范围和结论见[最新验收记录](../../docs/archive/parallel-analysis-review-validation.md)；此前模型与解码实验、时间边界问题见历史记录 [CAPTURE.md](../../docs/archive/prototype/CAPTURE.md)。

上游参考：[ONNX Runtime Web](https://onnxruntime.ai/docs/tutorials/web/)、[Mediabunny](https://mediabunny.dev/guide/converting-media-files)。运行库许可证与静态资产一同下载。

## 历史实验与演进记录

2026 年 10 月的早期顺序解码对比、EfficientAT / BEATs 阶段计时口径、初版收敛及 ADR 0007 验收细节已归档，不再作为当前主线操作说明：

- 解码与模型基准历史：[CAPTURE.md](../../docs/archive/prototype/CAPTURE.md)
- 初版收敛与实验清理：[初版收敛记录](../../docs/archive/initial-release-cleanup.md)
- 视觉规范与双时间轴现状：[DESIGN.md](../../docs/design/DESIGN.md)
- 选片勾选与排除解耦（[ADR 0007](../../docs/adr/0007-decouple-clip-selection-from-exclusion.md)）验收：[ADR 0007 验收记录](../../docs/archive/review/adr7-selection-exclusion-validation-20261030.md)
