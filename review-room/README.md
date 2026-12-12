# 联机复盘房

在 `review-room/` 运行以下命令，然后打开 <http://localhost:8080>。构建需要 Go 1.24.3 或更新版本。页面、Worker 与静音解锁采样均嵌入二进制。使用桌面 Chrome 或 Edge，浏览器在 localhost 和 HTTPS 上可以使用 OPFS。

```sh
go build -o review-room .
./review-room
```

队友凭邀请链接、昵称和房间口令进房，每房最多 6 人。点击「离开房间」立即释放席位，房主离开后由最早入房的在线成员接任。刷新或意外断线时，同一标签页可在服务端检测到断线后的 30 秒内恢复原席位、身份和颜色。

房间全空或连续 1 小时没有操作时，服务清理分片和临时目录。分片成功落盘会延长房间有效期，心跳和重连不延长。刷新会释放浏览器持有的本地原文件。完成上传的复盘片段可从服务端拉取，上传中断的复盘片段需要上传者重选原文件后继续。已写入 OPFS 的分片可在刷新后复用。

## V1.1 使用方式

主站的首页、选片工作区和导出任务都可以新开联机复盘页。导出任务在至少一段成片成功保存后显示「与队友复盘」。在房间里选择要分享的已保存成片，或将视频拖入房间。打开新标签页不会读取选片工作区中的文件。

- 在「邀请队友」中复制链接和口令。队友可打开链接输入昵称和口令，也可从「加入复盘房」粘贴整条邀请信息。建房密钥只用于创建房间，不要发给队友。
- 点击在线人数查看成员。复盘清单支持拖放排序，聚焦条目后也可按 Alt 加上下方向键。校验和上传分开显示，速率及剩余时间基于已完成的分片估算。
- 空格切换播放和暂停，暂停后用左右方向键逐帧，Shift 加左右方向键跳转一秒，J 和 L 跳转五秒。数字 1 至 4 对应 0.25、0.5、1 和 2 倍速。按 B 开关画笔，Ctrl 或 ⌘ 加 Z 撤销自己上一笔。M 控制本地静音，T 切换影院模式，F 切换全屏，问号打开快捷键表。
- MP4 从视频轨的采样时间表读取平均帧率，MKV 和 WebM 使用视频轨默认帧时长。变帧率素材按平均或标称帧率近似步进。没有可用时序时，播放器标注按 60 fps 估算。

主站入口由 [review-room-links.mjs](../site/review-room-links.mjs) 配置。联调本地选片与复盘时，用 `REVIEW_ROOM_ADDR=127.0.0.1:18811 ./review-room` 启动复盘服务，另按项目说明启动主站。公网入口使用 `https://review.fpslocalcut.top/`。原 `https://www.fpslocalcut.top:8443/` 和新域名共用服务时可以互相粘贴邀请信息，浏览器在各域名分别保存密钥和会话。

## 单机部署

在 `review-room/` 交叉编译 Linux 二进制。ARM64 服务器使用 `GOARCH=arm64`。

```sh
mkdir -p ../bin
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o ../bin/review-room-linux-amd64 .
```

将二进制复制到服务器，用普通服务账号运行。默认监听 `127.0.0.1:8080`，可通过 `REVIEW_ROOM_ADDR` 覆盖。建议在服务管理器中配置 `REVIEW_ROOM_CREATE_KEY`，仅允许持有建房密钥的成员建房，浏览器记住成功使用的密钥。

使用 [Caddy 配置](deploy/Caddyfile) 或 [Nginx 配置](deploy/nginx.conf)，将 `review.example.com` 换成实际域名并指向服务器。Caddy 自动申请 HTTPS 证书并升级 WebSocket。Nginx 模板包含升级头，需先准备 TLS 证书并更新两处证书路径。两份模板关闭代理的请求和响应缓冲。生产房间通过 HTTPS 访问，并在该地址创建房间后复制邀请信息。配置语义参见 [Caddy 反代文档](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming)和 [Nginx 反代文档](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)。

服务器按片段声明的完整大小预留磁盘。片段上限为 2 GB（2,000,000,000 字节），全服默认上限为 30 GB（30,000,000,000 字节）。使用 `REVIEW_ROOM_STORAGE_LIMIT_BYTES` 设置自定义额度。实例在系统临时目录下使用当前服务账号专属的存储目录。Linux 和 macOS 可用 `TMPDIR` 指向有足够空间、仅供该实例使用的磁盘目录。并行运行多个实例时，为它们分别设置临时目录。

房间数据随重启销毁。实例启动时先获取存储目录的排他锁，然后清理该目录下上次运行留下的房间文件。旧版本创建的随机 `apex-review-*` 目录仍需在确认对应的实例已停止后另行检查和清理。

## 验证

```sh
# 在 review-room/ 目录
go test -race ./...
node --test tests/*.test.mjs
```

双浏览器冒烟使用已编译并运行的二进制。在仓库根目录安装 Node 依赖，脚本默认使用仓库内的 30 fps 标准样片和本机 Chrome 的两个独立浏览器上下文。

```sh
npm ci
node review-room/tests/smoke.mjs http://localhost:8080
```

若已配置建房密钥，通过 `REVIEW_SMOKE_CREATE_KEY` 给脚本传入同一个值。HTTPS 验证可将 URL 换为代理地址。

如需真机联调，可通过仅监听回环地址的 SSH 转发连接 Windows Edge 的隔离测试配置。设置 `REVIEW_SMOKE_EDGE_CDP` 后，访客在该配置中新开标签页，脚本结束会离房并关闭测试页。公网较慢时可用 `REVIEW_SMOKE_TIMEOUT_MS` 调整单步等待时间。

大文件脚本只接受回环服务地址，适合通过 SSH 反向转发使两台设备访问同一个复盘服务。先将服务端 `TMPDIR`、Chrome 临时目录和 Edge 用户数据与缓存目录设置在有足够空间的测试盘。传入一段浏览器支持的真实 4K MKV，不超过 2 GB。脚本校验原文件与访客本地缓存的每个分片，包括不足 4 MiB 的尾分片。

```sh
REVIEW_SMOKE_EDGE_CDP=http://127.0.0.1:29720 node review-room/tests/large-transfer.mjs http://127.0.0.1:18811 /path/to/recording.mkv
```
