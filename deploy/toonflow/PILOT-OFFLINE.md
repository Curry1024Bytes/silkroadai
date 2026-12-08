# 单账号隔离试点

本试点供 operator 在现有 VPS 验证 Toonflow Web。工作台使用无网络容器，所有 HTTP 和 WebSocket 入站都由宿主 Nginx 通过 Unix socket 进入共享的私有 loopback。工作台与 relay 均没有 Docker 网桥、默认路由和任何发布端口。工作台仅挂载独占的数据目录，relay 仅挂载自己的 socket 目录和只读代码。模型调用暂不可用，后续通过经过独立审核的出站代理接入 LLmRoute API 及所需媒体地址。

## 准备数据目录

在 VPS 确认实际 Nginx worker 用户及组（以下示例为 nginx），TOONFLOW_TENANT 为 u 加 Portal UUID 去掉连字符。镜像中的 bun 用户为 UID/GID 1000。

```sh
export TOONFLOW_TENANT=u04f4bc8c69904a6e8d7386dde71598d1
export TOONFLOW_PILOT_DIR=/data/toonflow/$TOONFLOW_TENANT
export TOONFLOW_IMAGE=llmroute/toonflow:v2.0.12-2112d7c
install -d -o root -g root -m 0755 /data/toonflow
install -d -o root -g nginx -m 0710 "$TOONFLOW_PILOT_DIR"
```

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

Nginx 配置的 `proxy_pass http://$toonflow_upstream;` 可直接使用这一地址。Socket 的预期权限为 0660，所属组为 nginx（由 gateway 的 setgid 目录继承）。工作台容器没有挂载 socket 路径。若 SELinux 为 Enforcing，须同时核对挂载目录的安全标签与 Nginx worker 的 socket 访问权限，通过针对实际拒绝的最小 SELinux 策略处理。保留 Enforcing，避免为整个 container_t 或 httpd_t 增加宽泛权限。验证前使用 `getenforce`、`ls -Zd "$TOONFLOW_PILOT_DIR" "$TOONFLOW_PILOT_DIR/"{data,gateway}` 和 `ls -Z "$TOONFLOW_PILOT_DIR/gateway/studio.sock"` 检查状态，必要时从最近的 AVC 拒绝分析具体类型，完成 Nginx 实际连接验证后再发布。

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

预期 studio 的网络模式为 none，relay 的网络模式为 container，二者均无发布端口。IPv4 没有路由，IPv6 仅有 loopback。Unix socket 访问返回 200，且经实际 Nginx worker 和 TLS 网关验证主站授权之后，再启用入口。首次登录使用 Toonflow 的「稍后配置」打开本地工作区。

升级或恢复工作台时，确保两个容器一起重建，以使 relay 使用 studio 的新网络命名空间。先核对独占文件系统已挂载、备份试点数据，然后通过 Compose 更新镜像。停用时先撤销 Portal 允许名单和 Nginx 主机配置，再停止这两个服务，按租户保留数据目录及备份。

## 2026-12-08 生产试点配置记录

- 已在现有 VPS 部署固定版 Toonflow v2.0.12 和 Portal 源码 `35de5169ddcdb273c81f212f4968248ef6cd39f1`，两份镜像均通过 GitHub Actions 原生 linux/amd64 构建与归档校验。试点仅允许 operator 指定的自有账号。
- 发布备份已在 VPS 和 Mac 两端校验一致，批次为 `release-20261208T013708Z-6efb6f65`。旧 Portal 镜像已保留，较早的闲置镜像已校验并转存至数据盘。
- 备份数据库预演与生产迁移均完成，已应用 migration 共 119 条。Portal 通过临时实例切换，正式实例及依赖运行正常，临时实例已清理。
- 主站已启用 host-only 登录 Cookie。源站和主站/白标站公网登录页面、OAuth start、API 假 Key、内部授权接口隔离均通过检查。工作台匿名请求源站返回 401，跨子域请求返回 403。
- 单独的 4 GiB ext4 数据文件系统已挂载，试点容器和本地 Unix Socket relay 均已启动。容器无外部网桥或发布端口，Nginx worker 可通过 socket 获取真实 Toonflow 页面。当前使用完全隔离的网络配置，模型调用暂未接通。
- Cloudflare 两条 Proxied A 记录已生效，分别为 `studio.llmroute.club` 和允许账号对应的一级工作台域名，目标为现役 VPS。公网 HTTPS 返回预期入口跳转；匿名工作台访问 401、跨子域请求 403、公开内部授权路由 404。Google OAuth 真实登录、Portal 一次性票据进入 Toonflow、创建并打开「试点项目」画布均通过，已确认项目目录持久化于独立数据文件系统。
