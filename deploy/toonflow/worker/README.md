# 创作台运行节点

## 共享 Web 服务

一台共享节点常驻运行一个 `llmroute-studio-shared` 容器。Portal 按租户和账号分配工作区，每个工作区拥有独立的浏览器来源。网关完成授权后传递工作区标识，模型从当前账号的托管目录选择，调用由 Portal 和 new-api 计费。工作区文档和文件索引保存在 Portal PostgreSQL，媒体按工作区和摘要写入私有 COS。容器只挂载缓存和本机 Unix 套接字。每个进程缓存至多 64 个工作区，空闲 5 分钟后回收，运行中的异步任务保留引用。

### 部署和检查

1. 按运维手册用同一候选 SHA 构建 Portal 和 hosted 镜像，校验工件清单、镜像 config digest、Linux/amd64、上游 SHA 和 `org.llmroute.integration.revision`。执行 `20261215003000_shared_studio` 迁移。新节点在管理后台选用共享运行模式及对象存储，填写独立私网 HTTPS 地址和镜像集成 SHA。保留登记时返回的节点 ID 和单次显示的令牌。
2. 以 `config.example.json` 为基础单独保存 `/etc/toonflow-worker/shared.json`，设置 `sharedRuntime=true`、独立的 `nodeId`、`nodeTokenFile`、`gatewayPort`、`dataRoot`、`nginxGeneratedConfig` 和 `sharedDatabaseFile`。`image` 为完整标签，`imageId` 取本机 `docker image inspect` 的 ID。`sharedDatabaseFile` 是仅含 `dsn` 的 JSON。配置、令牌、证书私钥和数据库连接文件由 root 持有，权限 0600。运行环境 `/opt/llmroute/studio-venv` 安装 `requirements-cos.txt` 和 `requirements-retention.txt`。
3. 数据库运行角色需要 `toonflow_shared_entries` 的读写权限、`toonflow_workspaces` 的读取以及 `shared_revision`、`storage_used_bytes`、`last_activity_at`、`updated_at` 的更新权限。`toonflow_worker_nodes` 需要读取和更新 `heartbeat_at`、`updated_at`、`object_budget`。离线导入另需读取 `toonflow_workspace_operations`，锁定全局资源策略行，以及更新工作区节点、状态、缓存、运行报告和错误字段。使用单独的临时导入角色，完成后收回导入权限。
4. 同机沿用旧节点的 `objectStorage` 配置、受限工作凭据和容量账本，顶层 `budgetOwnerNodeId` 填原账本所有者 UUID。共享对象位于 `<prefix>/shared/<工作区 UUID 去连字符>/<sha256>`。盘点统计整个前缀，历史快照清理仅处理旧快照。删除文件或事务失败后，未引用媒体继续占用实际 COS 预算。
5. 在专用挂载上创建独立 `dataRoot`，父目录允许 Nginx 穿越。`cache` 属于 1000:1000，权限 0700。`shared` 属于 root 和 `gatewayGroup`，权限 3770。为 Compose 设置 `TOONFLOW_SHARED_ROOT`、`TOONFLOW_SHARED_IMAGE_ID` 和 `TOONFLOW_GATEWAY_GID`。使用 `docker compose -p toonflow-shared -f compose.shared.yaml up -d --no-build` 启动。检查容器使用无网络模式、只读根目录及两处预期挂载。
6. 安装 `toonflow-shared.service`，按实际挂载调整 `RequiresMountsFor`。Nginx 的 http 块需包含生成配置，推荐使用持久路径 `/etc/nginx/conf.d/toonflow-shared.conf`。服务启动时渲染配置、校验并重载 Nginx，随后监听 `storage.sock`。网关创建 `model-api.sock`，应用创建 `studio.sock`。检查节点心跳每 5 秒刷新，数据库可读，容量盘点正常。将私网 HTTPS 地址追加到 Portal 的 `TOONFLOW_WORKER_DATA_ORIGINS`，将 `TOONFLOW_SHARED_NODE_ID` 设为新节点 UUID。新用户首次打开时应分配 `shared_revision=0`，启动任务数为零。

### 历史工作区和恢复

迁移前核验数据库备份和已固定的 COS 快照。等旧工作区空闲停止，确认 `state=stopped`、`cache_present=false`，所有任务、操作计数归零且队列无待处理操作。使用导入角色逐个执行以下命令。

```bash
/opt/llmroute/studio-venv/bin/python shared_service.py --config /etc/toonflow-worker/shared-import.json --import-workspace "$WORKSPACE_KEY"
```

导入程序逐文件校验摘要，转换项目路径、媒体任务目录和个人设置，再加锁复核来源版本及共享节点心跳。事务成功后检查节点、版本、项目列表、画布、媒体和历史任务。重复导入同一节点的已迁移工作区会直接返回。旧源发生变化时先核对最新快照，保留用户最新写入。

维护时先设为 `draining`，等用户操作与生成任务结束，停止服务和容器，心跳过期后再停用节点。恢复时以数据库中最后一次提交的索引和对应的 COS 对象为准，缓存可重建。关闭 `TOONFLOW_SHARED_NODE_ID` 只影响新分配。已经产生共享写入的工作区需要支持共享版本的应用读取，恢复旧容器前须先导出并验证最新数据。

## 独立容器节点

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

### COS 对象存储配置

节点的 `objectStorage` 默认为 `null`，继续支持原有本地存储模式。对象存储节点使用独立 Python 虚拟环境安装本目录 `requirements-cos.txt`，systemd 的 `ExecStart` 使用该环境的 Python。配置示例：

```json
{
    "provider": "cos",
    "region": "ap-guangzhou",
    "bucket": "llmroute-studio-1555637452",
    "prefix": "creative-studio/v1",
    "credentialsFile": "/etc/toonflow-worker/cos-credentials.json",
    "budgetFile": "/var/lib/toonflow-worker/object-budget.sqlite",
    "budgetBytes": "107374182400",
    "warningPercent": 80
}
```

上述对象放在节点 `config.json` 的 `objectStorage` 字段。凭据文件由 root 持有、权限 0600，内容包含 `secretId` 和 `secretKey` 两个字段。CAM 子账号 `llmroute-studio-worker` 仅允许指定私有桶 `creative-studio/v1/*` 下的 GetObject、HeadObject 和 PutObject。桶保持私有读写、SSE-COS 和版本控制关闭，以支持不可变对象的创建校验。真实凭据已由运营确认后写入 VPS 专用文件。

在 Portal 管理台登记节点时选择对象存储模式，配置对象存储逻辑总预算和每工作台额度；本地缓存容量、CPU、内存和并发仍按节点实际资源设置。旧试点保持本地卷，预演并安全停止后可通过管理台转换存储模式。快照提交、文件完整性和本地状态记录均确认成功后才释放缓存。运行期间的编辑保存在本地 ext4，直到安全停止同步；发生主机磁盘丢失时，最新可恢复时间为已完成的云端快照。

### COS 容量盘点与历史对象保留

节点配置 `maxRunning: 0` 启用动态容量报告，Portal 全局和节点的运行实例上限均设为 0 后使用实时 CPU、内存余量调度。单实例的 CPU、内存限制和数据卷额度继续生效，排队中的启动操作保留启动所需资源。节点要求 `computeCgroup: "toonflow.slice"` 及有限的 CPUQuota、MemoryMax，新的工作台和 relay 都进入该 cgroup 资源组。现有组外工作台按原容器额度计入总体预算，直到安全停止。可用量不足或测量失败时暂停新工作台分配，已有实例及其正常停止流程继续执行。节点配置与 Portal 注册容量应同时更新。生产主机为 12 vCPU 和约 31 GiB RAM，创作台共享预算设为 8 vCPU、16 GiB，配置宿主机 CPU 及内存保留分别为 2 vCPU 和 4 GiB。

2026-12-09 核对腾讯云控制台：自购中国大陆标准存储容量包为 10 GB，至 2027-01-09 23:59:59；赠送的公有云标准存储容量包为 1 TB，至 2027-06-09 23:59:59。两种额度抵扣存储用量。请求和流量为分别计费项。已启用默认资源包余量预警（剩余 30%、20%、10%）。初期配置为每新账号 1 GiB、试点 4 GiB、全局逻辑额度 50 GiB，独立 COS 实际容量上限 100 GiB，`creative-studio/v1/` 前缀用量达到 80% 或盘点超过 24 小时产生告警。上线前核实实际容量及并发；赠送额度到期前复核费用与容量政策。

运行节点的 SQLite 账本在每次不可变对象写入前预留实际字节（含清单、历史对象和结果未知的上传）。只有已验证的删除凭证才能释放对应预留。初始化需要关闭写入、使用独立维护凭据完整盘点 `creative-studio/v1/` 前缀、登记真实节点身份，并保存账本及其备份。维护凭据的 `GetBucket` 仅允许查询此前缀，其他前缀对象不会列出。一个 COS 桶当前只能配置一个负责实际容量预留的写入节点。独立节点扩容需要协调共享账本或分配独立桶。

```sh
worker_python=/data/llmroute-studio-worker-release-20261209/venv/bin/python
worker_dir=/opt/llmroute/deploy/toonflow/worker
"$worker_python" "$worker_dir/storage_budget.py" \
    --config /etc/toonflow-worker/config.json \
    --inventory-credentials /etc/toonflow-worker/cos-maintenance.json initialize
```

初始化和依据删除凭证对账需要节点管理进程停止。日常由 `toonflow-cos-inventory.timer` 每 6 小时调用同一命令的 `observe` 动作更新前缀盘点数据，允许节点正常运行；该动作只增补已观测到的对象用量。service 以 root 运行，使用 `UMask=0077`，并仅允许账本目录写入。Portal 管理台显示账本占用、未确认预留、最近盘点容量及时间。维护与监控身份仅可查询专用桶基本用量及版本状态，并且对象列举、读取及删除仅限 `creative-studio/v1/`；其密钥单独以 root 0600 保存，工作台及常规节点模型服务无法访问。worker 发布目录或 Python 环境路径变更时，同步更新 inventory service。

安装并启用定时盘点：

```sh
install -o root -g root -m 0644 deploy/toonflow/worker/toonflow-cos-inventory.service /etc/systemd/system/
install -o root -g root -m 0644 deploy/toonflow/worker/toonflow-cos-inventory.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now toonflow-cos-inventory.timer
systemctl start toonflow-cos-inventory.service
systemctl status toonflow-cos-inventory.timer --no-pager
systemctl list-timers toonflow-cos-inventory.timer --no-pager
```

清理使用 `retention.py`。在独立维护窗口关闭全局调度、停止所属节点管理服务，确认目标工作台已安全停止并释放本地缓存。工具持有节点文件锁和数据库全局资源政策行锁，核对当前已提交的快照和操作记录。默认保护当前与上一份已提交快照，7 天以内的历史对象不参与清理。先输出独立 JSON 计划，复核后分阶段执行，每批最多 20 个对象。应用时重复验证清单、保护快照及文件摘要，生成删除凭证。真实删除后以 `storage_budget.py reconcile --deletion-receipts ...` 对账。操作前使用独立虚拟环境安装 `requirements-retention.txt`，并准备 root 0600 的只供维护工具使用的 Portal PostgreSQL DSN JSON（字段 `dsn`）。

运行中的编辑一直保存在独立 ext4 工作区，主机正常重启后能够继续使用。外层界面的被动状态轮询不会延长工作台活跃时间，实际进入或恢复才触发启动。活动结束的安全停止形成 COS 恢复点，正在运行的未同步编辑在本地磁盘损坏时仍可能丢失。

### 在线保存和退出

- Portal 的 `TOONFLOW_LIVE_CHECKPOINTS_ENABLED=true` 与所属 worker 的 `liveCheckpoints: true` 配合启用。节点仍使用独立 ext4 工作卷，外层 `dataRoot` 需要支持 Btrfs reflink。保留完整工作卷容量作为克隆写时复制空间，再保留配置的磁盘余量。启用前在目标节点验证冻结、克隆、解冻与重启恢复。
- 保存和退出先等待画布和文档的写入结果，再创建持久检查点请求。节点仅在短暂冻结独立工作卷时建立只读克隆，之后解冻。确认本地克隆后可以继续编辑或退出。COS 传输异步完成，界面显示最近一次请求的进度、成功或失败。节点忙碌时可能等待上一项任务，页面会在有限等待后提供重试或离开选择。
- 检查点使用 `<prefix>/_checkpoints/<workspace key>/`，同一工作台内按 SHA-256 复用文件对象。恢复必须同时指定已成功提交的请求 UUID 和清单 SHA-256。原停止快照指针继续用于正常启动与安全停止，不受检查点迟到提交的影响。
- `retention.py --checkpoints` 使用相同的隔离维护窗口、清单校验和删除凭证流程，保护最近两个成功的检查点与七天内的历史对象。达到预算限制时同步失败，权威本地数据仍保留；运维按独立空间用量盘点与清理。
- 若本地工作卷损坏，先围栏工作台，并将指定检查点恢复至空的隔离目录。使用 Portal 保存的已成功操作 ID 与摘要校验，逐文件核对。涉及运行中的媒体/模型任务时，先与 Portal 的任务和已登记提交 UUID 对账，确认没有重复收费的风险，再将恢复的数据用于新的运行实例。禁止直接用缺少任务对账的活动时点副本启动工作台。

2026-12-09 从现有 VPS 通过真实 COS API 测试成功：独立试验记录的快照提交、重复提交、禁止覆盖、授权目录外拒绝均符合预期。第二组试验通过真实 Linux 128 MiB ext4 工作卷，将合成 PNG 与中文目录画布同步至 COS，验证清单后释放工作卷，再恢复相同文件摘要及 UID 1000，第二次停止成功。两组测试只使用合成文件。

#### 前缀盘点生产验收

2026-12-09 将维护策略 `LLmRouteStudioCosMaintenance` 更新至版本 2。`cos:GetBucket` 使用 `cos:prefix` 精确限制为 `creative-studio%2Fv1%2F`，版本状态查询保留在专用桶，读取、查询及删除对象仅允许 `creative-studio/v1/*`。策略已绑定 `llmroute-studio-maintenance`。维护密钥与普通 worker 凭据分开保存，均为 root 所有及 0600。生产盘点执行成功，确认 COS 仅返回受管前缀对象。

受管前缀最近一次盘点为 98,338 字节。原账本另有 95,828 字节属于前缀外历史记录。由于维护权限不列出前缀外对象，该预留保持未确认并继续占用预算，不将其计入前缀实际用量。账本备份应通过 SQLite 在线备份 API 创建，并以 0600 保存；源账本完整性须通过 `integrity_check`。80% 告警针对逻辑对象预算，24 小时告警针对盘点新鲜度，不读取腾讯云账单或请求流量费用。

当日生产复查确认全局自动分配仍关闭。Portal 中每个新工作台免费存储为 1 GiB，COS 总预算为 50 GiB，单实例 CPU / 内存为 1500m / 2 GiB，运行上限 3，节点磁盘保留 4 GiB，空闲停止 900 秒，心跳超时 60 秒。已登记同机节点为 active，资源上限为 6000m CPU、7 GiB 内存、16 GiB 磁盘。根分区可用 7.2 GiB，低于运维手册 10 GiB 的发布告警线；`/data` 可用 19 GiB，距离共享盘 16 GiB 保留线约 3 GiB。外层专用 ext4 卷 `/data/toonflow-managed.ext4` 为 16 GiB，实际分配 16,911,454,208 字节并挂载于 `/data/toonflow-managed`。生产并发峰值与卷满额隔离演练仍待完成，Portal 全面开放保持关闭。

worker 目录内的 Python 套件共 66 项测试通过，覆盖前缀限定、越界返回拒绝、对象预留、超额拦截、80% 告警及盘点过期告警。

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

#### 多租户共享运行生产验收（2026-12-15）

- Portal 候选 `c47bd1dd9108462db03788ac154a921849fca5a3` 已进入 `prod` 并发布。数据库 `20261215003000_shared_studio` 迁移成功，140 条历史迁移加本次一条，共 141 条。Portal、门户代理、客户 API 与创作台入口的切换前后公网验收均通过。
- 同一节点仅运行一个长期驻留的 `llmroute-studio-shared` Web 容器，多账号隔离工作区通过共享存储和数据库行授权完成，不按客户启动容器。DS7898 专用卷上的节点 ID、镜像摘要、容量账本及运行状态保存在服务器 root 权限配置中。容器只读根文件系统、无网络，仅挂载工作区缓存和 Unix Socket。单工作区硬限额 2 vCPU / 4 GiB，节点向 Portal 报告 2 vCPU / 4 GiB 容量。新账号免费空间仍为 1 GiB。COS 全局逻辑预算为 50 GiB，首次健康盘点约 67.9 MB。
- 共享服务使用独立 PostgreSQL 角色。其可读工作区配置、可写工作区条目及受限计量列，不能读取 Portal 用户表或变更工作区归属。离线导入使用的第二个账号已删除。
- 唯一旧工作区在停机、缓存释放、无活动任务和无排队操作后导入。旧 COS 快照保持不变。项目画布的两个文件与快照 SHA-256 一致，工作区进入共享修订版 9，Portal 记录的实际用量为 1,644 字节，配额 1 GiB。Chrome 确认旧项目可打开、原节点已加载、模型目录有 44 项、账户余额可见，点按云端保存成功，退出回门户成功。
- 「创作台」已在 Chrome 验证从门户新开标签并直接进入 `studio.llmroute.club`，没有“继续打开”按钮；首次冷资源加载约 12.5 秒，同一浏览器第二次打开约 4.4 秒。耗时差异来自共享创作台版本约 194 个静态文件、13.5 MB 的冷下载，其中 Vue 主包约 11.1 MB。`b66f709e` 为生产动态网关缓存和压缩配置对应提交：只有路径及 MIME 同时匹配的成功带 SHA-256 指纹 JavaScript/CSS 才设为浏览器私有一年缓存，所有页面、API、错误和带查询参数的资源继续 `no-store`；JavaScript 和 CSS 在网关压缩。规则经过隔离 Nginx 测试，成功资源、错误资源、SPA HTML、查询参数与 API 共 12 个用例通过，实际重复打开只请求 3 个资源，约 15 KB。
- 最终生产 Portal 进程保持 0 次重启，Portal、nginx 和共享服务均 active，节点心跳持续更新。模型调用流程保持 Portal/new-api 账户分组与计费。本轮未发起真实收费生成请求。
