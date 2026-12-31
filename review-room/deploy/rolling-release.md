# 发布复盘房并保留正在使用的房间

默认单进程启动方式不变。使用下面的双进程方案时，旧房保留在原进程，网页和新房切到新版。刷新会加载当前网页，原房的服务版本保持不变。进程崩溃、强制重启或提前停掉旧进程仍会丢失其中的房间。

## 首次启用

1. 等没有实例标记的旧房、工作区投递和待认领房间全部结束。旧房 ID 无法按实例分流。给网关和两个复盘进程分配三个独立的本机回环端口。以下命令从 `review-room/` 执行，示例使用同一服务账号。
2. 创建私有状态目录和两个独立的临时目录。两个进程和网关必须使用同一个选择文件的绝对路径。不要共享 `TMPDIR`。双进程默认各使用 15 GB，共 30 GB。每个进程独立回收，空闲配额不会跨进程借用。若显式设置额度，按两个进程的总额预留空间，避免沿用单进程 30 GB 两次。

```sh
install -d -m 700 /var/lib/review /var/lib/review/a /var/lib/review/b
export REVIEW_ROOM_STATE=/var/lib/review/active
export REVIEW_ROOM_STORAGE_LIMIT_BYTES=15000000000
go build -trimpath -o room-a .
go build -trimpath -o room-gateway ./cmd/room-gateway
```

3. 让服务管理器启动 A。将建房密钥、允许的来源和 STUN 配置沿用到两个进程。仅在本机 HTTPS 反代覆盖 `X-Real-IP` 和 `X-Forwarded-Proto` 并封闭其他入口时，为网关和两个进程同时设置 `REVIEW_ROOM_TRUST_LOCAL_PROXY=1`。保留原反代的 Host、WebSocket 升级和无缓冲分片设置。

```sh
REVIEW_ROOM_SLOT=a REVIEW_ROOM_ADDR=127.0.0.1:8081 TMPDIR=/var/lib/review/a ./room-a
```

4. 用同一账号初始化选择文件。启动常驻网关，让反代把整个复盘站转到 `127.0.0.1:8080`，包括入口、脚本、`/cut/` 和 `/api/`。不要让 CDN 固定缓存网页或版本接口。自定义端口时，所有网关命令都要在动作前传相同的 `-addr`、`-a` 和 `-b`。

```sh
./room-gateway -state "$REVIEW_ROOM_STATE" activate a
./room-gateway -state "$REVIEW_ROOM_STATE" serve
```

## 切换或回滚

1. 一次只由一个操作者执行切换和停服。确保 B 尚未启用或已通过 `drained b` 且停止。从新检出的代码构建独立的 B 文件，保留正在运行的 A 和网关。启动 B 时传入上述公共环境变量。

```sh
go build -trimpath -o room-b .
REVIEW_ROOM_SLOT=b REVIEW_ROOM_ADDR=127.0.0.1:8082 TMPDIR=/var/lib/review/b ./room-b
```

2. 切到 B。命令会检查两个进程的本机服务标记、状态文件路径和协议兼容性，再原子替换选择文件。请始终使用与常驻网关相同的服务账号执行 `activate` 和 `drained`（例如 `sudo -u <服务账号>`），避免以 `root` 替换状态文件导致归属漂移。检查失败时保留当前选择。修改不向后兼容的接口时，先更新 `version.go` 里的 `Protocol`。协议不兼容时安排停机切换，等两边的房间都结束后再按首次启用流程用新的状态路径启动。

```sh
sudo -u <服务账号> ./room-gateway -state "$REVIEW_ROOM_STATE" activate b
curl -fsS http://127.0.0.1:8080/api/version
curl -fsS "http://127.0.0.1:8080/api/rooms/$OLD_ROOM_ID/version"
```

3. 第一条查询应返回 `slot=b`，填入旧房 ID 后第二条应返回 `slot=a`。`web` 默认取内嵌网页及剪辑资源的摘要，`service` 取可执行文件摘要。只有在构建系统能保证每版标记唯一时才用 `-ldflags '-X main.releaseVersion=srv20261227 -X main.webVersion=web20261227'` 覆盖。房间版本接口只标识路由目标，不判断房间是否存在。需要回滚时，保持两个进程可用，执行 `activate a`，随后检查 `drained b`。新建房间恰逢切换而返回 503 时可以重试。
4. 仅在下列命令退出码为 0 时停止 A。检查包括新建中的请求、待认领工作区和重连保留期内的房间。非零退出时保留旧进程，查看输出后再检查。下次升级对调 A、B。不要替换正在运行的网关。

```sh
./room-gateway -state "$REVIEW_ROOM_STATE" drained a
```

## 检查延后更新的网页

让反代把 `/_web/` 及后面的完整路径转发给网关。切到 B 后，在仍用 A 版网页的旧房打开**桌面助手**弹窗，或在网络面板查看 `/cut/local-helper-client.mjs`、`/cut/recording-delivery-status.mjs` 等共享模块，请求路径都应以 `/_web/a/<A 的 web 版本>/` 开头。刷新后，网页资源改用 B，房间请求仍交给 A。

`drained a` 只检查房间和建房请求。A 停止后，留在建房页的旧标签页或使用 A 版网页进入 B 房的用户可能无法加载剪辑资源。此时刷新页面即可加载当前版本。网关不会将旧地址转给 B。A 启动其他网页版本后，旧地址返回 404。
