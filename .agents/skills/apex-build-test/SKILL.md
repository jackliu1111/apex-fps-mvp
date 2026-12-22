---
name: apex-build-test
description: 对 Apex Local Cut 当前工作区做本地构建和回归测试。用于验证主站选片、复盘房自动剪辑、原画样本一致性，或生成可回看的浏览器测试视频和实际成片。
---

# Apex 构建与测试

在仓库根目录检查 git status 和大文件规则。默认只用 site/demo-apex-clip.mp4。确认 Node、npm、Go、Python 3、Chrome、FFmpeg、FFprobe 和 npm 依赖可用。录屏还需要 Playwright 的 FFmpeg，可用 node_modules/.bin/playwright-core install ffmpeg 安装。

运行 `python3 .agents/skills/apex-build-test/scripts/run.py`。默认在 ~/Movies/ApexLocalCut 下新建独立目录。传入目录参数可指定其他输出父目录。只运行本地测试，不部署。主站由仓库静态服务提供，复盘房从当前源码编译并绑定回环地址。

检查 report.json 和各阶段日志。失败时保留证据并定位具体步骤。修复后重新运行。检查 workflow.mp4 中的阶段、计时和播放，核对 clip.mp4 的音视频样本校验结果。录屏无声，目录选择由浏览器私有存储替代，模型请求有意延迟以观察计时。不要把录屏时间当作性能基准。

交付两个视频和报告的绝对路径、大小、测试结果和未覆盖项。实际成片保留原音，画质判断以成片和原始样本比对为准。Windows、私人录像、线上服务和跨设备网络需单独验收。
