# 单账号隔离试点

本试点供 operator 在现有 VPS 验证 Toonflow Web。工作台使用无网络容器，所有 HTTP 和 WebSocket 入站都由宿主 Nginx 通过 Unix socket 进入共享的私有 loopback。工作台与 relay 均没有 Docker 网桥、默认路由和任何发布端口。工作台仅挂载独占的数据目录，relay 仅挂载自己的 socket 目录和只读代码。先期仅部署 Web 试点，现行托管模式在相同隔离网络中通过专用模型 Unix Socket 接入 Portal。模型端点在 Portal 侧按登录账号、租户、现行分组及允许的接口验证和计费。

## 准备数据目录

在 VPS 确认实际 Nginx worker 用户及组（以下示例为 nginx），TOONFLOW_TENANT 为 u 加 Portal UUID 去掉连字符。镜像中的 bun 用户为 UID/GID 1000。

```sh
export TOONFLOW_TENANT=u04f4bc8c69904a6e8d7386dde71598d1
export TOONFLOW_PILOT_DIR=/data/toonflow/$TOONFLOW_TENANT
export TOONFLOW_IMAGE="llmroute/toonflow:v2.0.12-hosted-<integration-sha>"
export TOONFLOW_LLMROUTE_HOSTED=true
install -d -o root -g root -m 0755 /data/toonflow
install -d -o root -g nginx -m 0710 "$TOONFLOW_PILOT_DIR"
```

部署前将示例中的镜像标签替换为实际验收的完整标签。

为新试点目录使用 4 GiB 独立文件系统，限制素材写入占用（确认 /data 可用空间后，容量可按实际需求调大）。以下命令仅用于尚未创建的全新试点文件系统。备份和恢复须保留完整租户数据，并在恢复到隔离目录后验证。

```sh
test ! -e "$TOONFLOW_PILOT_DIR.ext4"
test -z "$(ls -A "$TOONFLOW_PILOT_DIR")"
fallocate -l 4G "$TOONFLOW_PILOT_DIR.ext4"
chmod 0600 "$TOONFLOW_PILOT_DIR.ext4"
mkfs.ext4 -q "$TOONFLOW_PILOT_DIR.ext4"
mount -o loop,nodev,nosuid "$TOONFLOW_PILOT_DIR.ext4" "$TOONFLOW_PILOT_DIR"
chown root:nginx "$TOONFLOW_PILOT_DIR"
chmod 0710 "$TOONFLOW_PILOT_DIR"
install -d -o 1000 -g 1000 -m 0700 "$TOONFLOW_PILOT_DIR/data"
install -d -o 1000 -g nginx -m 2750 "$TOONFLOW_PILOT_DIR/gateway"
mountpoint -q "$TOONFLOW_PILOT_DIR"
```

先备份 /etc/fstab，然后将该独立租户文件系统的持久挂载写入 fstab，验证 mount 配置并确认开机先完成挂载。根目录若未成功挂载，则 data/gateway 路径不存在，Compose 禁止自动创建绑定源目录。在任何启动、更新、备份操作之前确认 mountpoint。

## 启动和网关配置

```sh
mountpoint -q "$TOONFLOW_PILOT_DIR"
docker compose -p "toonflow-$TOONFLOW_TENANT" -f deploy/toonflow/compose.pilot.yaml config --quiet
docker compose -p "toonflow-$TOONFLOW_TENANT" -f deploy/toonflow/compose.pilot.yaml up -d
```

accounts.map 中的上游地址采用 `unix:/data/toonflow/<租户标签>/gateway/studio.sock:`（保留尾部冒号），例如

```nginx
studio-u04f4bc8c69904a6e8d7386dde71598d1.llmroute.club unix:/data/toonflow/u04f4bc8c69904a6e8d7386dde71598d1/gateway/studio.sock:;
```

Nginx 配置的 `proxy_pass http://$toonflow_upstream;` 可直接使用这一地址。Socket 的预期权限为 0660，所属组为 nginx（由 gateway 的 setgid 目录继承）。工作台容器仅挂载其独占数据目录，relay 挂载该实例 socket 目录。托管模型的 `model-api.sock` 由 Nginx 在该目录创建，relay 将其转到工作台命名空间的 `127.0.0.1:39101`。目录在宿主机保持租户父目录 0710、gateway 2750 权限，并核对 Nginx worker 组与实际访问权限。若 SELinux 为 Enforcing，须同时核对挂载目录的安全标签与 Nginx worker 的 socket 访问权限，通过针对实际拒绝的最小 SELinux 策略处理。保留 Enforcing，避免为整个 container_t 或 httpd_t 增加宽泛权限。验证前使用 `getenforce`、`ls -Zd "$TOONFLOW_PILOT_DIR" "$TOONFLOW_PILOT_DIR/"{data,gateway}` 和 `ls -Z "$TOONFLOW_PILOT_DIR/gateway/studio.sock"` 检查状态，必要时从最近的 AVC 拒绝分析具体类型，完成 Nginx 实际连接验证后再发布。

## 验证与日常运维

```sh
docker inspect --format '{{.HostConfig.NetworkMode}} {{json .NetworkSettings.Networks}} {{json .NetworkSettings.Ports}}' \
    "toonflow-$TOONFLOW_TENANT" "toonflow-$TOONFLOW_TENANT-relay"
docker exec "toonflow-$TOONFLOW_TENANT" cat /proc/net/route
docker exec "toonflow-$TOONFLOW_TENANT" cat /proc/net/ipv6_route
stat -c '%a %U %G %n' "$TOONFLOW_PILOT_DIR/gateway/studio.sock"
sudo -u nginx curl --fail --silent --show-error --unix-socket "$TOONFLOW_PILOT_DIR/gateway/studio.sock" http://localhost/ > /dev/null
df -h "$TOONFLOW_PILOT_DIR"
nginx -t
```

预期 studio 的网络模式为 none，relay 的网络模式为 container，二者均无发布端口。IPv4 没有路由，IPv6 仅有 loopback。Unix socket 访问返回 200，且经实际 Nginx worker 和 TLS 网关验证主站授权之后，再启用入口。托管模式直接进入主页，通过「新建项目 → 选择服务器工作目录」打开该实例内的工作区。

升级或恢复工作台时，确保两个容器一起重建，以使 relay 使用 studio 的新网络命名空间。先核对独占文件系统已挂载、备份试点数据，然后通过 Compose 更新镜像。停用时先撤销 Portal 允许名单和 Nginx 主机配置，再停止这两个服务，按租户保留数据目录及备份。

## 2026-12-08 初始生产试点配置记录

- 已在现有 VPS 部署固定版 Toonflow v2.0.12 和 Portal 源码 `35de5169ddcdb273c81f212f4968248ef6cd39f1`，两份镜像均通过 GitHub Actions 原生 linux/amd64 构建与归档校验。试点仅允许 operator 指定的自有账号。
- 发布备份已在 VPS 和 Mac 两端校验一致，批次为 `release-20261208T013708Z-6efb6f65`。旧 Portal 镜像已保留，较早的闲置镜像已校验并转存至数据盘。
- 备份数据库预演与生产迁移均完成，已应用 migration 共 119 条。Portal 通过临时实例切换，正式实例及依赖运行正常，临时实例已清理。
- 主站已启用 host-only 登录 Cookie。源站和主站/白标站公网登录页面、OAuth start、API 假 Key、内部授权接口隔离均通过检查。工作台匿名请求源站返回 401，跨子域请求返回 403。
- 单独的 4 GiB ext4 数据文件系统已挂载，试点容器和本地 Unix Socket relay 均已启动。容器无外部网桥或发布端口，Nginx worker 可通过 socket 获取真实 Toonflow 页面。该次初始发布使用完全隔离的网络配置，当时仅启用 Web 访问。
- Cloudflare 两条 Proxied A 记录已生效，分别为 `studio.llmroute.club` 和允许账号对应的一级工作台域名，目标为现役 VPS。公网 HTTPS 返回预期入口跳转；匿名工作台访问 401、跨子域请求 403、公开内部授权路由 404。Google OAuth 真实登录、Portal 一次性票据进入 Toonflow、创建并打开「试点项目」画布均通过，已确认项目目录持久化于独立数据文件系统。

## 2026-12-08 统一托管升级记录

- 11:52 左右将现有试点升级为 `llmroute/toonflow:v2.0.12-hosted-3869c2348b2d0519affd7c836c17d9bfeb7cd824`。Portal 与 Studio/relay 原地部署。Portal 启用 host-only 登录 Cookie、Studio 入口和 managed models，Studio/relay 均启用 hosted 模式。
- 保留原独立 4 GiB 数据文件系统。升级前在 `/data/llmroute-studio-hosted-artifacts/release-originals-20261208T035159Z` 独立归档及校验试点数据和原运行配置。
- 克隆数据库迁移预演和旧镜像兼容验证通过。生产 migration 共 121 条已完成，未完成数为 0。
- Studio/relay 仍无 Docker 网桥与公开端口，使用非 root 用户和只读根文件系统。宿主 Nginx 经 `studio.sock` 提供入口，经 `model-api.sock` 转发工作台私有 loopback 的模型请求。Nginx 配置检查、源站、内部路径拒绝及隔离模型目录 GET 200 已通过。
- 12:16 的目录修正发布验收记录显示 16 个已定价文本模型和公开 SD 视频模型 `sd-2-mini`，后续以真实登录账号的当前目录为准。图片适配器已实现，实际目录可用性及真实生成、媒体交付和扣费闭环待专项验收。
- 于本次生产只读核查时，Portal、Studio、relay 均运行且 restart count 为 0。允许名单仅一个平台试点账号，尚无白标账号登记，两个租户行的服务授权开关均关闭。白标实例配置、真实跨租户访问与真实模型计费验收仍待完成。

- 12:45 发布 Portal `45e586ec80717efb88ad40036e251f37feebe291`，修复高频模型目录查询触发 native Key reveal 限流的问题。保留实时 native TokenAuth、归属、状态及分组核验。完整 CI 477 files / 7331 passed / 1 skipped，typecheck、lint（0 errors）及变更文件格式检查通过。
- 同一运行账号在候选和正式 Portal 各连续查询 6 次模型目录，均返回 16 个带价格文本模型和 `sd-2-mini`（带价格）。主站与白标登录页公网 200，未登录 Studio 入口 307 至登录，公开内部账号路由 404，API 假 Key 401，Nginx 检查通过。Portal、new-api、Studio、relay 均 running、restart count 0，候选已删除。
- 最终发布前备份 `release-20261208T043019Z-c2acaf9c` 在 VPS 和 Mac 两端 SHA256 清单校验一致。旧 Portal `ea5b1dfc5015fc2609ccab066c711008992e0e8b` 保留用于回滚。此次未发起收费调用，图片目录暂未提供已启用模型，实际生成及扣费仍待专门验收。

## 2026-12-09 图片模型托管接入与真实验收

- Portal 运行应用 `b0ca378b202a7146bf3a679a3276c4dd6c34a75b`，Toonflow 及 relay 运行 `v2.0.12-hosted-f61db65f59d455b0f54b6fd362c3ba1f1a1b1518`。保持现有工作台授权与双 Unix Socket 隔离。123 条 migration 已应用且无待执行项。VPS 和 Mac 发布备份 `release-20261209T025647Z-7a026b90` 校验一致，独立工作台数据备份位于 `/data/llmroute-studio-image-release/release-originals-20261209T031554Z`。
- 候选与正式实例均通过 16 个带价文本模型、`sd-2-mini` 和三个已启用图片模型 `gpt-image-2`、`gpt-image-2.5-flare`、`gpt-image-2.5-sunburst` 的目录检查。图片价格读取当前账号的定价目录，验收时仍为 component_token 计费。适配支持单张生成、参考图片编辑、可用尺寸和画质档次，按任务 ID 轮询。
- 北京时间 11:22:50 在真实浏览器工作台新建「图片生成验收-20261209」，用 `gpt-image-2`、1024×1024、low、n=1 提交一次生图。11:23:51 Portal 任务 `9720aef543bc43998f5afb5318c56761` 为 SUCCESS，对应 Toonflow 本地任务 `e0467ea4-ffaa-4088-bf07-4c86df4449a3` 为 succeeded。生成 PNG 为 1,656,416 bytes，SHA-256 `706260023efc6560dd9643babb6afbb054fa4b6802685597e5e0fc8f1d90b2bb`，与工作台 checkpoint 一致，刷新画布后仍显示该图片。
- new-api ch29 的 Request ID `202612090322507074566068268d9d6W3Cw8qHQ` 仅一条 type=2 消费，输入 26 token、输出 272 token，实际扣 4145 quota = ¥0.00829，与当时生产 token 单价及用户余额变动相符。两个 2.5 型号目录与模拟生成/编辑通过，实际付费推理及代理账号实机工作台仍待后续授权验收。
- CI 482 个测试文件 / 7403 passed / 1 skipped，typecheck 通过，lint 0 errors。组合上游补丁、Bun 托管模拟生成和恢复轮询通过；正式 Portal、new-api、Studio/relay 均 running，restart count 0。候选已移除，原 Portal `f9d8a170` 和原 hosted Studio 镜像保留用于回滚，闲置 `45e586ec` 镜像已独立归档并校验后释放系统盘缓存。
