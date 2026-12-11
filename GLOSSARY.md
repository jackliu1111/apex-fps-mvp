# Apex Local Cut 术语入口

本仓库的产品领域术语统一维护在 [CONTEXT.md](CONTEXT.md)。本文件仅保留导航入口，不再维护第二套定义。

导出行为的决定和实施状态见 [ADR 0006](docs/adr/0006-directory-only-export.md)及[核查与决策记录](docs/review/main-audit-export-decisions-20261030.md)。
选片勾选与排除决定的领域解耦见 [ADR 0007](docs/adr/0007-decouple-clip-selection-from-exclusion.md)。
独立实时伴随模式、实时伴随代理与目录原片升格见 [ADR 0008](docs/adr/0008-live-proxy-and-directory-conform.md)。
录像库、自动接入与纯音频对局监听见 [ADR 0009](docs/adr/0009-recording-library-auto-intake.md)（已接受，部分取代 ADR 0008）。
录像库与片段复核合并为左右分栏的本地选片工作区见 [ADR 0010](docs/adr/0010-split-library-review-workspace.md)（已接受，部分取代 ADR 0009）。
常驻分栏选片工作区与录像库侧栏接入控制见 [ADR 0011](docs/adr/0011-always-split-sidebar-intake.md)（已接受，部分被 ADR 0012 取代）。
实时音频分析与自动离线分析收归录像监听目录及移除虚拟声卡输入见 [ADR 0012](docs/adr/0012-watch-folder-subordinate-analysis.md)（已接受）。
独立单机 Go 联机复盘房与原画分片流水中转见 [ADR 0013](docs/adr/0013-online-review-room.md)（已接受，待实现）。
