# 独立创作台运行节点

工作负载节点可部署在独立服务器或现有 Portal 所在主机，使用专用数据文件系统及明确的运行资源预算。节点管理进程主动轮询 Portal 私有 HTTPS 控制面，通过 mTLS 以及该节点的 Bearer 令牌完成身份验证。服务仅处理固定的工作台启动、停止、检查、扩容、备份和恢复动作。工作台镜像、数据路径和证书均使用节点本地固定配置。

## 节点准备

- 安装 Docker Engine、Compose v2、Nginx、Python 3、util-linux、e2fsprogs、coreutils 和 curl。主机需要 loop 设备、ext4 文件系统及稀疏文件支持。
- 提供专用挂载点 `/data/toonflow`，根目录使用 root 所有权、0711 权限。使用实际节点 CPU、内存、数据盘可用空间及并发压测填写资源阈值，在 Portal 登记相同的节点上限。节点按实际情况检查剩余资源，包含 relay 的 250m CPU 和 128 MiB 内存额度。
- 使用原生 amd64 已校验的 hosted Toonflow 镜像。通过 `docker image inspect` 核实镜像完整 ID 和 `org.llmroute.integration.revision`，将两者写入配置，镜像只能本地加载。
- 将本目录及同级 `compose.pilot.yaml`、`pilot-relay.cjs` 保存在 `/opt/llmroute/deploy/toonflow` 对应位置，安装 `toonflow-worker.service`。运行节点管理器本身为宿主机受信任服务，普通 Portal Web 进程、Studio 及 relay 无 Docker 管理权限。
- 在 `/etc/toonflow-worker` 保存 `config.json` 和登记时获得的一次性明文节点令牌 `node.token`，均为 root 所有、0600 权限。镜像标签、ID、节点 UUID、域名、IP、证书、公钥指纹及容量值必须替换示例值。节点 TLS 私钥也须限制为 root 0600。
- 将 `/run/toonflow-worker/*.conf` 作为 Nginx http 块的可选 include，主机启动后由 worker 再次核对工作台挂载状态并生成配置。生成文件为 0600，含节点 Bearer；运维日志、报告及终端输出不记录此文件内容。Nginx 主进程由 root 持有 socket 和证书，worker 根据实际网关用户组设置文件权限。

### 同机节点初始容量

2026-12-09 operator 决定在现有 16 vCPU、15 GiB 内存 VPS 上继续部署。当日 16:47 检查显示约 12 GiB 可用内存、42 GiB 可用数据盘空间及 4.9 GiB 系统盘剩余空间。初始配置候选如下，部署时根据实际资源及容量验收确认。

| 资源                             | 控制面 / worker 初始配置          |
| -------------------------------- | --------------------------------- |
| 工作负载专用物理卷               | 16 GiB (`17179869184` 字节)       |
| 节点磁盘容量                     | `17179869184` 字节                |
| 全局和 worker 磁盘保留           | `4294967296` 字节                 |
| 默认新工作台存储                 | `1073741824` 字节                 |
| 旧试点及 worker 单工作台额度上限 | `4294967296` 字节                 |
| 节点和 worker CPU 上限           | `6000` millis                     |
| 节点和 worker 内存上限           | `7516192768` 字节                 |
| 默认工作台 CPU / 内存            | `1500` millis / `2147483648` 字节 |
| 原试点 CPU / 内存                | `2000` millis / `2147483648` 字节 |
| 节点和全局并发上限               | `3`                               |
| 空闲停止                         | `900` 秒                          |
| worker 轮询 / 心跳超时           | `5` 秒 / `60` 秒                  |

专用数据卷位于共享 `/data` 文件系统中的预分配 ext4 镜像。建立 ext4 时关闭 discard，并核验镜像占用物理块及实际挂载源。挂载至独立目录，例如 `/data/toonflow-managed`，其路径与 worker `dataRoot` 和 systemd `RequiresMountsFor` 一致。使用专用卷保护共享 `/data` 的物理空间，分配完成和发布产物准备完成后共享 `/data` 应保留至少 16 GiB。由实际文件系统剩余空间扣除内部保留及已承诺额度后决定能否分配新实例。理论可分配 12 GiB，旧试点占 4 GiB，每个新工作台占 1 GiB，实际数量受文件系统开销与备份占用限制。全局额度和节点资源可以按后续可用容量调整，容量不足时客户进入等待状态。

将专用卷记录到宿主机持久挂载配置中。采用上述同机挂载路径时，通过 `/etc/systemd/system/toonflow-worker.service.d/storage.conf` 为通用 unit 增加相应依赖，然后执行 `systemctl daemon-reload` 并检查 `findmnt`、unit 依赖及 worker `dataRoot` 的一致性。

```ini
[Unit]
RequiresMountsFor=/data/toonflow-managed
ConditionPathIsMountPoint=/data/toonflow-managed
```

独立服务器采用自己的实际挂载路径配置同样的依赖。worker 启动时仍会检查 `dataRoot` 的挂载状态。

同机节点的控制面和数据面使用宿主回环地址的两个独立 HTTPS 端口，证书身份、mTLS 校验及节点 Bearer 仍适用。进行生产镜像导入、备份、连续并发验证前核验实际系统盘和数据盘余量。受控容量验收包含三实例同时启动、新工作台等待、停止后恢复、独立测试卷满额拒绝及生产健康状态。测试不需要真实模型生成请求。实际工作负载、既有服务延迟、CPU、内存、磁盘余量及保护行为纳入验收记录。

## 私有通信

中央网关持有独立客户端证书，使用其受信任 TLS 身份访问节点私有 IPv4 地址的 HTTPS 监听。`gatewayClientCA` 为专用 CA，`gatewayClientFingerprint` 为中央客户端证书小写、无分隔符的 SHA-1 指纹；证书链校验同时生效。保持节点监听端口仅在可信私网可达，不建立公网转发。节点只接受已登记工作台的固定 `/workspaces/<instance_key>/...` 路径，并经精确映射代理到该实例的 `studio.sock`。中央网关应用 Portal 账号、实例和会话授权。

节点连接 `portalOrigin` 的私有 HTTPS 入口，由 `portalCA` 验证服务端证书，同时使用 `portalClientCertificate` 与 `portalClientPrivateKey`。轮询和完成路由为 `/api/internal/toonflow/node/<nodeId>/poll` 和 `/complete`。每个独立实例的 `model-api.sock` 通过已验证 TLS 连接及节点 Bearer 转发固定 `/api/internal/toonflow/node/<nodeId>/models/<instance_key>/...` 路径。工作台自身仅能访问私有 loopback，真实模型 Key 由 Portal 管理。

## 生命周期与存储

`/var/lib/toonflow-worker/workspaces.json` 持久保存唯一工作台身份、操作版本及已完成结果。节点以主机文件锁限制一个管理进程。操作被领取后，先持久记录参数，再执行固定操作。相同操作 ID 与版本可重用完成结果，长操作期间的 busy 心跳仅报告其他工作台状态，控制面不领取新操作。

新卷为独立的稀疏 ext4 镜像，按实际写入分配物理块。其逻辑大小构成硬存储上限，文件系统元数据会占用部分额度。节点按实际已分配块和所有镜像尚未写入的逻辑容量保守预留磁盘空间，避免实际写入超过节点容量。扩大额度时先停止实例，再检查和扩展文件系统。已有数据长期保留，缩小卷或覆盖已有工作台数据的操作将失败。独立数据盘应专用于该服务，额外进程写入同一磁盘会影响保留空间的有效性。

Studio 与 relay 从已验证固定镜像创建，两者均无公开端口或外部网桥。镜像运行策略 `restart: no` 由节点管理器在核对挂载后启动。在每次启动时确认实际挂载源、容器网络、非 root 用户、资源限制、只读根文件系统和绑定目录。空闲停止前对连接进行 drain 并确认待完成媒体任务和自动化状态。后台计划任务及运行中的操作会阻止停止。异常记录或无法确认活动状态时保守保持运行。

## 备份与双节点迁移

### 接管旧试点数据

先确认旧试点所有项目及生成任务已完成、写入已停止，并保留独立备份。创建包含原 `data/` 目录的 tar.gz 归档和与 Portal 登记脚本一致的清单，核对 SHA-256。

在目标节点保存归档、清单及配置，均使用 root 所有权及 0600 权限。清单中的 `node_id`、`instance_key`、`storage_quota_bytes`、`state` 和 `backup_sha256` 必须对应将要登记的节点、原工作台、额度、`stopped` 状态和归档摘要。

停止目标节点管理服务，在没有并发工作台操作时执行：

```sh
python3 /opt/llmroute/deploy/toonflow/worker/adopt_pilot.py \
    --config /etc/toonflow-worker/config.json \
    --manifest /root/pilot-manifest.json \
    --archive /root/pilot-data.tar.gz
```

工具先核验归档及文件清单，再恢复到临时 ext4 卷，逐个比较文件摘要并确认完全卸载后发布到 `dataRoot/volumes/<instance_key>.ext4`。重新执行时核验已有的未运行卷，保留原数据。目标存在已修改项目、缺少父目录、摘要不同或未能完整恢复时操作失败。旧实例缺少已接管的卷会拒绝启动。异常断电后检查未登记的临时卷及挂载状态，确认其用途后再清理。

成功后在 Portal 管理环境运行 `scripts/import-toonflow-workspace.ts` 完成登记，将原账号、工作台、节点及任务关联核对一致，再启动节点管理服务并进行工作台切换。旧试点保持停止，直到目标数据和访问验收完成。

### 已登记实例迁移

节点仅从已停止且已卸载的实例备份。备份归档位于 `dataRoot/backups/<backupId>.ext4`，同名 `.json` 清单携带工作台 UUID、实例标签、原卷大小和 SHA-256。校验成功后的操作响应返回 `backupId` 与 `backupSha256`。

迁移通过中央调度先停止并围栏源工作台，再备份。运营人员通过现有可信私网管理通道将两个备份文件复制到目标节点的 `backups` 目录（root 0600），保留稀疏文件并核对 SHA-256，再安排恢复。目标节点要求清单身份和预期摘要一致，仅恢复至空的或已经拥有完全相同恢复镜像的目标。恢复后中央调度更新节点绑定，启动时再核对挂载及网关。保留源实例停止状态及其备份，迁移未确认成功时保留既有数据。备份目录占用数据盘空间，由管理员按备份保留策略管理。

## 验证

```sh
python3 -m unittest discover -s deploy/toonflow/worker -p 'test_*.py' -v
python3 -m py_compile deploy/toonflow/worker/*.py
node --check deploy/toonflow/worker/relay.cjs
```

节点接入后使用已分配实例验证 host-only 数据路径、Docker 隔离、双 Unix Socket、私网双向 TLS、按实际配额写满、额度扩大、并发创建、节点服务重启、真实任务运行期间不停止以及备份恢复。生产容量和真实跨节点转移以接入后实际演练为准。
