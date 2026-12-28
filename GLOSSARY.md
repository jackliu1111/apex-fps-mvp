# Apex Local Cut 术语入口

本仓库的产品领域术语统一维护在 [CONTEXT.md](CONTEXT.md)。本文件仅保留导航入口，不再维护第二套定义。

导出行为的决定和实施状态见 [ADR 0006](docs/adr/0006-directory-only-export.md)及[核查与决策记录](docs/archive/review/main-audit-export-decisions-20261030.md)。
选片勾选与排除决定的领域解耦见 [ADR 0007](docs/adr/0007-decouple-clip-selection-from-exclusion.md)。
独立实时伴随模式、实时伴随代理与目录原片升格见 [ADR 0008](docs/adr/0008-live-proxy-and-directory-conform.md)（部分被 ADR 0009 取代）。
录像库、自动接入与纯音频对局监听见 [ADR 0009](docs/adr/0009-recording-library-auto-intake.md)（部分被 ADR 0010 与 ADR 0012 取代）。
录像库与片段复核合并为左右分栏的本地选片工作区见 [ADR 0010](docs/adr/0010-split-library-review-workspace.md)（部分被 ADR 0011 取代）。
常驻分栏选片工作区与录像库侧栏接入控制见 [ADR 0011](docs/adr/0011-always-split-sidebar-intake.md)（已接受，部分被 ADR 0012 取代）。
实时音频分析与自动离线分析收归录像监听目录及移除虚拟声卡输入见 [ADR 0012](docs/adr/0012-watch-folder-subordinate-analysis.md)（已接受）。
独立单机 Go 联机复盘房与原画分片流水中转见 [ADR 0013](docs/adr/0013-online-review-room.md)（已接受，部分存储与回收条款由 ADR 0015 修订）。
上传期间共同编排复盘清单见 [ADR 0014](docs/adr/0014-review-arrangement.md)（已被 ADR 0017 取代）。
本地选片工作区直传复盘房、双侧传输流控与 30 GB 中转缓存回收/一键补传见 [ADR 0015](docs/adr/0015-workspace-direct-upload-and-storage-lifecycle.md)（已接受）。
可选桌面助手（原称本地伴生助手）、回环安全模型与纯浏览器基线共存见 [ADR 0016](docs/adr/0016-optional-local-helper-sidecar.md)（已接受）。
复盘房的录像入口、席位重连、平铺清单、按发现时间分局与滚动发布见 [ADR 0017](docs/adr/0017-review-room-continuity.md)（已接受，取代 ADR 0014）。
