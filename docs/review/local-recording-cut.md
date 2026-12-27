# 单份原录像的本机剪辑

[`saveLocalRecording`](../../site/recording-cut.mjs) 在支持 WebCodecs、Worker 和文件写入的本机浏览器环境中分析并保存一份原录像。它不扫描目录、不加入房间、不登记成片，也不接受投递回调。调用方负责取得目录授权、确定停录和安排任务。按同一目录串行调用，避免两个任务同时申请同名文件夹。

由 `site.CutAssets` 提供 `/cut/` 下的模块和 `/assets/` 下的模型、运行库。模型和 Worker 都从同一本机服务加载。

```js
import * as MB from "/assets/vendor/mediabunny.mjs";
import {saveLocalRecording} from "/cut/recording-cut.mjs";

const result = await saveLocalRecording({
  MB, root, file, handle, signal, onProgress,
  time: {id, completedAt, source: "live_start"},
});
```

## 输入

- `root` 是已授权的原录像根目录句柄，提供 `name`、`getDirectoryHandle`。子目录提供同样的接口以及 `getFileHandle` 和清理未完成文件用的 `removeEntry`。输出文件句柄提供 `getFile()` 和 `createWritable()`，写流支持 `write`、`close`、`abort` 以及指定写入位置。
- `file` 是原录像的文件快照，支持 `name`、`size`、`lastModified` 和 `slice(start, end).arrayBuffer()`。提供 `handle.getFile()` 时，程序在分析前后和每次导出后复查大小和修改时间。句柄应返回最新元数据。如果只传 `file` 或句柄每次返回同一快照，调用方负责保证快照稳定。
- `time.id` 是非空任务编号。用毫秒时间戳传入首次发现时确定的 `completedAt`。已有 `start` 时沿用，否则减去实测时长推算。日期目录按本地开始日期建立。`source` 默认 `live_start`。重试时沿用原任务时间。
- 可选的 `signal` 用于取消。`onProgress({stage, percent, index, total, clipPercent})` 按 `analyzing` 和 `cutting` 阶段分别报告百分比。剪辑阶段的 `index` 从 1 起，`clipPercent` 在当前段有进度时提供。

## 保存与失败

返回 `{status, manifest, failures, directoryHandle}`。输出位于 `ApexLocalCut/日期/源名/`。同名任务另建 `__v02` 等目录。每次转换返回后写入 `manifest.json`，沿用 [房间自动剪辑](room-auto-cut.md) 的 `room-cut-v3` 结构，分别保留请求范围和原画剪辑实际覆盖的毫秒范围。原画剪辑不可用时沿用原有重编码回退，记录原因。房间上传的 2 GB 门槛只在房间适配器中生效。

| 状态 | 结果 |
| --- | --- |
| `done` | 成片写流已关闭，读回校验通过，清单落盘。 |
| `empty` | 未发现候选。`manifest.clips` 为空，`directoryHandle` 为 `null`，没有本次录像的子目录或清单。 |
| `failed` | 至少一段转换、校验或清单写入失败。`failures` 逐项记录阶段、序号、错误和保存状态。清单写入失败时，返回的内存清单可能比磁盘记录更新。已经关闭的成片保留。 |

取消、分析失败、目录不可用或原录像变化时，调用会抛出异常。调用方应保留先前写完的成片。清单只描述这次本机保存，不能当作房间投递凭证。

## 本地验收

运行 `npm run serve`，确认服务来自当前工作树。在另一终端运行 `node site/tests/recording-cut-smoke.mjs http://127.0.0.1:8793/`。测试在隔离的 Chrome 临时配置中读取标准 `B.mp4`，检查模型加载、原画成片读回、重复运行、取消和清单写入冲突，并阻止非本机请求。测试无需房间或已安装的桌面助手。
