# Apex Local Cut

[English](README.md) | 简体中文

**告别手动翻找几个小时的录像：从 Apex Legends 游戏长视频中自动定位枪声候选，看着原片自由剪切，直接导出成片。**

![阶段：初版](https://img.shields.io/badge/status-MVP-orange)
![处理位置：浏览器本机](https://img.shields.io/badge/processing-浏览器本地-blue)
![推荐环境：Chrome / Edge](https://img.shields.io/badge/browser-桌面Chrome_Edge-success)
[![开源协议：AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

> 💡 **提示**：自动识别定位的是**待复核的枪声候选片段**（包含本人、队友或附近的交火声音），不等于已确认的本人击杀或高光时刻。最终哪些精彩镜头值得保留，由你决定！

---

## 📺 快速上手视频演示

> *视频演示了导入、分析、复核、调整切点与导出。录制时使用旧版四组声音图层，成片写入浏览器私有目录（OPFS），未展示系统文件夹选择器。*

[![Apex Local Cut 操作演示](docs/assets/demo-preview.gif)](docs/assets/demo-walkthrough.mp4)

> 💡 **提示**：点击上方动态演示图可查看 [高清 MP4 完整视频](docs/assets/demo-walkthrough.mp4)（38 秒，1440×900，25fps；2026-11-18 更新）。完整视频分镜脚本与录制指引参见 [docs/video-script.md](docs/video-script.md)。

---

## 在线直接体验

使用桌面版 Chrome 或 Edge 即可开始本地选片或联机复盘，无需安装客户端。

- **[打开统一产品主页 / 本地选片工作区](https://www.fpslocalcut.top/)**（统一主页 `landing.html` 聚合本地选片、联机复盘与模型实验室入口）
- **[打开联机复盘房](https://review.fpslocalcut.top/)**

点击「导入视频」选择原录像，或设置只读的录像监听目录。录像分析、片段复核和导出都在本机完成。想和队友分享时，选好片段再点「传至复盘房」。

## 联机复盘与自动剪辑

在[复盘房](https://review.fpslocalcut.top/)可以同步观看、倍速慢放、逐帧步进，用激光笔（按 `P` 开关）实时指向画面，暂停后用画笔（`B`）标注，并通过播放器底部的常驻快捷键栏快速查看常用键位（按 `?` 打开完整列表）。

点「自动剪辑」→「剪辑已有录像」，可先在本机预览并勾选后再确认分享。想让下一局停录后自动分享，可开启房间目录监听。新成片会自动保存并发给当前房间，可能包含语音，开启前请核对目录和成员。

看片和选片用浏览器即可。想关页后继续传片，先按[桌面助手 0.6.1 使用说明](local-helper/README.md)连接 Windows x64 或 Apple 芯片 Mac 版助手。房间监听已自动分享的成片可交给助手上传，看到「可以关闭复盘页」再关。另行开启的「本机剪辑（试用）」只保存新成片，不自动分享。

[三人复盘与自动剪辑指南](docs/review/room-auto-cut-guide.md)介绍如何用样片试播、切换监听模式、管理后台上传和清理缓存。

---

## ✨ 为什么使用它？

- ⚡ **边分析边选片，无需死等**  
  几个小时的长视频不用等整片扫描完毕。导入后后台自动分析，枪声候选实时浮现；你可以立即点进片段观看原片，甚至能随时跳转到尚未分析的任意区域。
- 🎯 **单行主时间轴，看着原片调切点**
  - **主时间轴**：叠加原片波形、候选范围、播放头与裁边手柄，支持拖动调整起止时间与键盘 0.1 秒精调。
  - **五组声音图层与全片概览**　查看枪声、手雷／爆炸、语音、音乐、冲击／碎裂的预测分数，通过播放器下方的概览条定位完整录像。
  - **一键试听**：按 `Shift + Space` 即可仅试听当前选片区间，到期自动暂停，确认无误再导出。
- 🔒 **本地选片无需上传原录像**
  浏览器通过 WebCodecs 解码，在本机运行声音模型。工作区直传通过服务器中转。房间内分享支持队友直连和服务器中转。
- 📁 **直接保存到指定本地文件夹**  
  支持逐片段直接导出为 **MP4**（H.264 + AAC）或 **WebM**。点击导出并选择输出文件夹后，生成成片直接写入硬盘，无需繁琐地逐个点击下载。
- 🔄 **支持多文件排队与批量操作**  
  支持一次拖入多场录像顺序排队分析；支持撤销/重做（`Ctrl/Cmd + Z`）、排除多余片段、以及根据需要添加自定义时间段。

---

## 🛠️ 三步搞定剪辑

| 步骤 | 界面操作 | 结果与说明 |
| :--- | :--- | :--- |
| **1. 导入录像** | 拖拽文件到页面或点击「导入视频」 | 支持 `.mp4`、`.mkv`、`.mov`、`.webm` 等常见格式；多文件自动排队。 |
| **2. 复核与微调** | 点击候选片段，播放原录像预览前后画面 | 拖动时间轴两端手柄调整范围。取消勾选可保留候选但不导出，点击「排除」可移出候选列表。 |
| **3. 提交导出** | 选择格式（MP4/WebM），点击「提交选片导出」 | 首次选择电脑本地保存文件夹；成片自动切段保存，期间可继续调整下一批。 |

---

## ⌨️ 常用快捷键

在复核页面任意位置均可直接使用快捷键：

| 快捷键 | 功能说明 |
| :--- | :--- |
| <kbd>Space</kbd> | 播放 / 暂停当前录像 |
| <kbd>Shift</kbd> + <kbd>Space</kbd> | **试听选片**（仅播放当前选片片段，播放至终点自动暂停） |
| <kbd>[</kbd> / <kbd>]</kbd> | 快速跳转至上一个 / 下一个候选片段 |
| <kbd>←</kbd> / <kbd>→</kbd> | 微调时间轴切点（每次 0.1 秒；按住 <kbd>Shift</kbd> 为 1 秒） |
| <kbd>Del</kbd> / <kbd>Backspace</kbd> | 排除当前选中的候选片段 |
| <kbd>Ctrl/Cmd</kbd> + <kbd>Z</kbd> | 撤销上一步操作 |
| <kbd>Ctrl/Cmd</kbd> + <kbd>Shift</kbd> + <kbd>Z</kbd> | 重做上一步操作 |
| <kbd>M</kbd> | 静音 / 恢复声音 |

---

## ⚠️ 使用须知与常见问题

### 常见疑问

- **Q: 几十 GB 的长录像会撑爆浏览器内存吗？**  
  不会。系统采用流式分块解封装与按需解码技术，不会将整个大文件一口气读入内存，低配电脑也能流畅处理长录像。
- **Q: 为什么有些激烈交火没有被自动标出？**  
  声音模型目前主要针对枪声频段特征进行筛选。如果交火距离过远、声音被极大的背景音乐或人声语音掩盖，预测分数可能会低于默认阈值。你可以随时展开「筛选与选片规则」调低阈值重新计算，或点击「添加手动范围」自行圈选。
- **Q: 刷新页面后，我刚才圈选的片段还在吗？**  
  **不在。** 为最大程度保护本地存储安全性与纯粹性，复核状态与波形目前仅存在于当前浏览器的内存中。**在刷新或关闭网页前，请务必先提交导出并确认成片已写入磁盘。**
- **Q: 为什么提示需要选择输出目录？**  
  为了避免剪出十几个精彩片段后需要手动点十几次“保存下载”，系统使用 Chrome 原生目录授权功能，直接将视频一个个存入你指定的文件夹。

### 当前限制

1. **环境限制**：依赖现代 WebCodecs、WebAssembly 与本地文件系统 API，目前**仅推荐桌面版 Google Chrome 与 Microsoft Edge**（不支持手机端浏览器及部分旧版浏览器）。
2. **导出特性**　本地选片工作区导出 MP4/WebM 时会重新编码。复盘房自动剪辑对兼容的 H.264 + AAC MP4 优先保留原画。
3. **声音轨**：自动优先分析原片默认音频轨，导出成片保留原片默认声音。

---

## 开发者与本地运行

如果你希望自行从源码启动本地静态服务，或参与模型与时间轴优化开发：

### 快速本地启动与 Git 部署

仓库根目录下的 `site/` 是完整的自包含静态发布目录（已内置统一主页 `landing.html`、工作区前端代码、`_headers` 跨域安全响应头配置以及 `site/assets/` 模型与运行库资产）：

```bash
git clone https://github.com/jackliu1111/apex-fps-mvp.git
cd apex-fps-mvp

# 启动本地静态服务（默认监听 8793 端口）
npm run serve
```

打开 `http://127.0.0.1:8793` 访问本地选片工作区，或打开 `http://127.0.0.1:8793/landing.html` 访问统一主页。直接运行 `python3 model_web_ui/browser.prototype/serve.py` 且不传 `--port` 时默认监听 `8792` 端口。

- **Cloudflare Pages 部署**：连接 Git 仓库后，**Build command（构建命令）留空**，将发布目录（Root / Build output directory）设为 `site` 即可自动部署。
- **自有服务器部署（Nginx / Caddy）**：在服务器上直接 `git pull`，将站点根目录指向 `site/`，并按 `site/_headers` 配置 `Cross-Origin-Opener-Policy: same-origin` 与 `Cross-Origin-Embedder-Policy: require-corp` 响应头即可。

更多技术实现与架构说明请参阅下表：

| 专题模块 | 入口链接 | 说明 |
| :--- | :--- | :--- |
| **浏览器工作区指南** | [browser.prototype/README.md](model_web_ui/browser.prototype/README.md) | 深入操作流程、开发阶段资产转换与模型重建说明 |
| **联机复盘房** | [review-room/README.md](review-room/README.md) | 单二进制 Go 复盘服务、直连/中转协议与部署说明 |
| **桌面助手 0.6.1** | [local-helper/README.md](local-helper/README.md) | 可选 Windows/Mac 桌面助手安装、后台上传与本机剪辑 |
| **视频分镜与录制指南** | [docs/video-script.md](docs/video-script.md) | 当前操作流程、录制命令与 OPFS 演示边界 |
| **概念术语与边界** | [CONTEXT.md](CONTEXT.md) | 候选、人工决定、请求范围与导出批次的规范定义 |
| **时间轴与交互设计** | [docs/design/DESIGN.md](docs/design/DESIGN.md) | 当前工作区视觉规范与单行时间轴架构 |
| **目录直接导出 ADR** | [ADR 0006](docs/adr/0006-directory-only-export.md) | 浏览器原生目录直接写入与取消保存机制 |
| **选片与排除解耦 ADR** | [ADR 0007](docs/adr/0007-decouple-clip-selection-from-exclusion.md) | 勾选状态与人工排除解耦的设计考量 |

---

## 📄 开源许可证与第三方致谢

本项目采用 **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)** 协议开源。

### 第三方模型与核心依赖致谢
- **[EfficientSED](https://github.com/theMoro/EfficientSED)**：本项目 40ms 逐帧声音事件与枪声检测模型架构及预训练权重来源于 EfficientSED，采用宽松的 [MIT 许可证](https://github.com/theMoro/EfficientSED/blob/main/LICENSE)；所用 AudioSet 标签类别遵循 [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/)。
- **[Mediabunny](https://github.com/Vanilagy/mediabunny)**：纯前端音视频解复用与多轨道打包封装工具，采用 [Mozilla Public License 2.0 (MPL-2.0)](https://github.com/Vanilagy/mediabunny/blob/main/LICENSE)。
- **[ONNX Runtime Web](https://github.com/microsoft/onnxruntime)**：微软官方浏览器端 WebAssembly / WebGPU 推理运行时，采用 [MIT 许可证](https://github.com/microsoft/onnxruntime/blob/main/LICENSE)。

完整的第三方版权声明与说明参见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

*Apex Local Cut · 本地选片工作区*
