# Toonflow Web 试点部署

Portal 的 /studio 仅向已分配工作台且拥有服务权限的账号开放。每个账号对应一个子域、一个 Toonflow 容器和一个独立数据卷。Portal 校验登录并签发工作台会话。托管模式使用服务端按客户身份和现行计费档次签发的系统 Key，由现有 Portal API 与 new-api 完成模型路由和计费。

此目录提供受信任试点配置。对客户开放前，将容器放在独立工作负载主机或网络，验证隔离和出站限制。默认保留 Toonflow 的自定义工具、插件和媒体能力，其中部分代码在服务器执行。租户容器需继续使用非 root 用户、只读根目录、无额外 capabilities 和独立资源限额。禁止挂载 Docker socket、宿主目录、生产凭据或共享数据卷。出站按租户隔离，阻断宿主机、其他租户、Portal/new-api/数据库内网、私网和云元数据地址（覆盖 IPv4/IPv6 和 DNS 解析后地址）；只允许经过审核的模型 API 和媒体交付目的地。上线前验证实际防火墙策略，并为媒体卷设置宿主磁盘配额。

## 固定镜像

生产托管模式基于官方 Toonflow v2.0.12（提交 `2112d7cd65374d11ce67f64790705618c261f597`），应用本仓库的模型托管集成及 `ui-hosted-account.patch`、`ui-hosted-workspace.patch`、`ui-hosted-saving.patch`、`studio-performance.patch`、`ui-hosted-clipboard.patch` 和 `ui-hosted-video-preview.patch`。使用 `build-toonflow-amd64.yml` 在独立原生 Linux/amd64 环境构建，部署前验证归档校验和、镜像架构、上游及集成 revision 标签。镜像以 bun 用户运行，包含 Bun 及 FFmpeg。保留上游 MIT 许可与版权声明，第三方依赖及素材按各自许可处理。

原始 `llmroute/toonflow:v2.0.12-2112d7c` 镜像和本目录的 `compose.yaml` 用于先期试点或独立自管场景。生产托管使用已校验的 `llmroute/toonflow:v2.0.12-hosted-<integration-sha>` 镜像与 `compose.pilot.yaml`。

## 创建客户实例

按 [单账号隔离试点](./PILOT-OFFLINE.md) 创建独占数据文件系统、网关目录和两只共享私有网络命名空间的容器。主站工作台标签使用 `u<去掉连字符的账号 UUID>`，白标工作台使用下文约定的租户及客户组合标签。示例默认工作台使用 2 CPU、2 GiB 内存及 256 PID，依据实际媒体负载调整。

```sh
export TOONFLOW_TENANT=u04f4bc8c69904a6e8d7386dde71598d1
export TOONFLOW_PILOT_DIR="/data/toonflow/$TOONFLOW_TENANT"
export TOONFLOW_IMAGE="llmroute/toonflow:v2.0.12-hosted-<integration-sha>"
export TOONFLOW_LLMROUTE_HOSTED=true
mountpoint -q "$TOONFLOW_PILOT_DIR"
docker compose -p "toonflow-$TOONFLOW_TENANT" -f deploy/toonflow/compose.pilot.yaml config --quiet
docker compose -p "toonflow-$TOONFLOW_TENANT" -f deploy/toonflow/compose.pilot.yaml up -d
```

部署前将上述示例镜像标签替换为实际验收的完整标签。工作台使用 `network_mode: none`，relay 共享其网络命名空间，均无发布端口。Nginx 经独立 Unix Socket 提供 Web 入口与受控模型转发。数据目录包含项目、素材、任务文件和偏好设置。迁移、恢复或切换镜像时保留完整独立数据备份，先在隔离实例验证恢复。

## 配置 Portal 和 Nginx

1. Studio 复用现有品牌域名，每个工作台使用独立的一级子域 `studio-u<去掉连字符的账号 UUID>.llmroute.club`。例如 `studio-u04f4bc8c69904a6e8d7386dde71598d1.llmroute.club`。逐个配置已开通账号的 DNS 记录与缓存绕过规则，令 HTML、API、素材与 WebSocket 经同一网关。域名层级符合现有 `*.llmroute.club` 通配证书的覆盖范围，仍须核对 Cloudflare 边缘和源站均能为实际工作台主机名完成 TLS 握手。
2. 启用同域工作台之前先迁移主站登录。确认 `APP_URL`、`NEXT_PUBLIC_APP_URL`、Google 与 GitHub OAuth 回调统一为 `https://llmroute.club`。在主站部署支持 `PORTAL_HOST_ONLY_COOKIES=true` 的版本，将本目录的 `portal-site-guard.conf` 安装为 `/etc/nginx/toonflow/portal-site-guard.enabled.conf`，使用已更新的主站 `llmroute-web.conf` 并执行 `nginx -t`。启用该环境变量后，主站会话及 OAuth 临时凭据仅写入各自 HTTPS 主机的 `__Host-` Cookie，旧会话 JWT 不再被接受，存量用户需要重新登录。保留旧 `BRAND_COOKIE_DOMAIN` 用于清除原 Cookie。验证 apex 登录、www 到 apex 跳转（包含路径和查询）、Google/GitHub 完整回调、支付回调及 `api/tools` 等 Cookie 鉴权路径，且 Studio 子域发起的跨源请求被限制，仅允许指定只读 Portal 页面作为顶层 GET 导航。独立企业 HTTP 实例保持原配置，涉及同一主站进程的白标门户也应验证 HTTPS 登录。通过后再开放 Studio DNS 和入口。
3. 将本目录的 portal-proxy.conf、portal-internal-deny.conf 以及初始化后的 accounts.map 放到 /etc/nginx/toonflow/。逐一核对 accounts.map 的域名、独立 Unix Socket 与客户容器。未知域名没有默认上游。
4. 生成 Portal 与 Nginx 共享的 32 字节随机密钥，以 64 个小写十六进制字符保存。Portal 环境文件中的变量名为 TOONFLOW_GATEWAY_SECRET。服务器本地创建 /etc/nginx/toonflow/gateway-secret.conf，由 root 持有，权限 0600，写入 `proxy_set_header X-Toonflow-Gateway-Secret "<同一密钥>";`。密钥禁止进入版本库、命令行历史或日志。
5. 替换 gateway.conf.template 中的 `${TOONFLOW_SERVER_NAMES}` 为 accounts.map 中已开通账号的完整主机名列表，以空格分隔。只使用格式校验通过的完整主机名，确保 Nginx 自带的变量原样保留。安装在 http 块下的 conf.d 目录，证书文件按模板所列路径配置（可复用现有通配证书）。确认 Nginx 已包含 http_auth_request_module。在任何会向 Portal 转发流量的其他入口，也包含 portal-internal-deny.conf，屏蔽直接访问内部接口。用实际域名和完整账号映射运行 `nginx -t`。如果报告 `map_hash_bucket_size` 不足，在现有 http 块中调整该指令（例如设为 `512`），只定义一次。测试新配置后再重载 Nginx。
6. Portal 环境设置 `TOONFLOW_PORTAL_ORIGIN=https://llmroute.club`、`TOONFLOW_BASE_DOMAIN=studio.llmroute.club`、`TOONFLOW_ACCOUNTS`（英文逗号分隔的主站用户 UUID 或白标 tenantUUID:userUUID）与前述密钥。同域配置以 `TOONFLOW_BASE_DOMAIN` 的 `studio.` 作为一级工作台主机名的 `studio-` 前缀。独立域名配置仍采用 `u<UUID>.<TOONFLOW_BASE_DOMAIN>` 形式。验收通过后配置 `TOONFLOW_ENABLED=true`。每次增减账号同时更新允许名单、DNS、Nginx `server_name` 与 `accounts.map`，避免把已分配的 Unix Socket 指向另一客户的实例。

部署 Portal 时应用以下迁移。

- `20261207090000_add_toonflow_grants`
- `20261208110000_add_toonflow_tenant_entitlement`
- `20261208110100_add_toonflow_model_tasks`

Portal 启动页用 POST 把 60 秒有效的单次票据发送到该账号的 /_llmroute/bootstrap。Portal 签发仅对该子域生效的会话 Cookie，最长有效七天，且不会超过 Portal 会话的有效期。每个工作台请求在网关用 Portal 校验 Cookie 和 Host。工作台上游收不到 Portal Cookie、网关密钥或身份请求头。保留 Toonflow 自身的 Authorization 头以支持它内部的插件与控制连接。

## 验收和停用

- 验证未登录、已退出或使用另一个客户会话均无法访问页面、媒体/API 或建立 WebSocket。跨子域请求即使属于同一站点也应被拒绝。确认 HTTPS 浏览器登录 Cookie 仅发往主站、Studio 上游收不到主站或工作台 Cookie、上游不能设置 Cookie 或清除站点数据。确认主站的 /api/internal/toonflow/ 返回 404，公开请求不能绕过 HTTPS 网关直连实例。
- 扩展到多个账号前，用两个受信任的试点账号检查域名与数据卷映射、工作区和素材的可见范围、同源写入及流式请求。检查浏览器首跳重定向、Cookie 属性以及密钥和 Cookie 不到达工作台上游。托管工作台使用 Portal 会话直接进入主页，通过「新建项目 → 选择服务器工作目录」确认能创建空白画布。现有生产验收仅覆盖一个主站试点账号。
- 先验证页面与工作区，再单独安排有预算的真实模型验收。核对 generation endpoint、轮询、媒体下载状态及同一次请求的账单。真实生成前确认测试获授权。
- 暂停单个账号时先从 Portal 允许名单及 Nginx 映射移除，再停止对应容器并按约定保留备份。整体暂停可关闭 TOONFLOW_ENABLED 并撤下 Studio 域名的 Nginx 配置，保留已迁移的会话策略。已建立的长连接可能持续到连接关闭，如需立即切断可同时停止租户容器。

## 统一账号、模型和白标权限

使用固定版本源码应用 `integrations/toonflow/model/apply.py` 和上述 hosted UI patches，由 `build-toonflow-amd64.yml` 构建托管镜像。部署采用 [单账号隔离试点](./PILOT-OFFLINE.md) 的 Unix Socket 模式，并设置 `TOONFLOW_LLMROUTE_HOSTED=true` 和 `TOONFLOW_IMAGE` 为对应归档镜像标签。

启用 Portal 配置 `TOONFLOW_MANAGED_MODELS_ENABLED=true` 之前，为每个工作台独立渲染 `model-service.conf.template`。`${TOONFLOW_MODEL_SOCKET}` 是其数据文件系统内 `gateway/model-api.sock` 的绝对路径，`${TOONFLOW_WORKSPACE_HOST}` 是准确的工作台域名。授予该 socket 目录仅该实例 relay 和 Nginx 所需的文件权限。重载 Nginx 后验证 Unix Socket、同源 `/_llmroute/account`、托管模型目录和模型访问隔离。工作台及 relay 仍无外网路由。真实 Key 仅在 Portal 服务端处理，转发只允许已实现的模型接口。

主站沿用现有 `TOONFLOW_ACCOUNTS` 中的用户 UUID；代理站工作台需登记为 `tenantUUID:userUUID`。代理域名必须为已验证的租户主域名。代理工作台标签使用 `t` 加 UTF-8 字符串 `tenantUUID:userUUID` 的 SHA-256 前 40 个小写十六进制字符，主机名为 `studio-<标签>.llmroute.club`。数据目录、DNS、Nginx 和允许名单必须使用同一份映射。代理商的开通顺序如下。

1. 平台管理员在 `/admin/tenants` 编辑目标租户并勾选「漫剧创作服务授权」，对应 `toonflow_enabled`（默认关闭）。
2. 已获授权的代理商在 `/partner/onboarding` 的「漫剧创作」控制已配置工作台客户的使用权限，对应 `toonflow_customer_enabled`（默认开启）。关闭该客户开关后，代理商自身已配置的工作台仍可访问。
3. operator 为实际需要使用的代理商或客户登记 `tenantUUID:userUUID`，分配资源，完成独立主机名、数据目录、容器、DNS 与网关配置。只有满足租户授权、账号条件和资源登记的账号才能进入工作台。

截至 2026-12-08 生产只读核查，共两个租户行的 `toonflow_enabled` 均为 false，允许名单仅有一个平台试点账号。白标实例分配与真实跨租户浏览器验收待完成。

模型目录按登录账号可使用的现行分组查询 `/v1/models`，聊天模型动态加载。图片和视频当前仅实现 `gpt-image-2-1k` 与 `sd-2-mini` 的协议，模型未启用或没有账号价格时不会出现。生成任务记录接受时的原计费组与账号、租户，续查原任务。图片结果需要 base64，视频文件需要既有认证内容接口或准确的任务缓存地址，外部媒体地址交付仍待单独接入。

## 自助开放模式

`TOONFLOW_SELF_SERVICE_ENABLED=true` 使用 PostgreSQL 工作台登记及节点调度，统一入口为 `https://studio.llmroute.club`。当前试点的静态模式可用于迁移前的现有服务。自助模式启用前需要完成以下部署与验收。

- Portal 设置 `TOONFLOW_CLOUDFLARE_API_TOKEN`、`TOONFLOW_CLOUDFLARE_ZONE_ID` 和 `TOONFLOW_WORKSPACE_DNS_IPV4`。Token 仅授予 `llmroute.club` 区域的 DNS Edit。每个已认证且经数据库登记核验的 `studio-w…` 或 `studio-t…` 工作台在签发启动票据前由 Portal 创建或校准自己的橙云 A 记录，目标指向工作台公网网关 IPv4。更换网关时可设置可选的 `TOONFLOW_WORKSPACE_DNS_PREVIOUS_IPV4` 为原网关 IPv4。已登记工作台的现有精确 A 记录指向当前网关或配置的旧网关时，可以自动校准目标与橙云状态。未知目标、非 A 记录及多个同名记录按冲突处理。随后 Portal 通过公共 DNS-over-HTTPS 检查该主机名的精确 A 记录，并以无 Cookie 的 HTTPS 请求核对证书及网关到 Portal 的匿名拒绝路径，同时验证动态网关专属响应标记。只有检查全部通过才签发票据。状态请求需容纳该有界检查，`portal-proxy.conf` 的读超时应长于路由总超时。不要建立 `*.llmroute.club` 通配记录。旧试点 `studio-u…` 不自动恢复 DNS，需按经验证的归档迁移至新实例。
- 在独立工作负载服务器配置 [worker](./worker/README.md) 的数据文件系统、固定已校验镜像、私有网络及 双向 TLS 证书。Portal 上 `TOONFLOW_WORKER_DATA_ORIGINS` 为允许的节点数据面 HTTPS origin 的逗号分隔精确清单，节点注册与实际转发都会核对它。节点控制面与数据面的 TLS 证书、信任 CA 及端口由运营按实际私网配置。
- `shell.conf.template` 使用准确的 `TOONFLOW_SHELL_HOST`（`studio.llmroute.club`）；`gateway.dynamic.conf.template` 使用只匹配自助工作台标签的域名正则，例如 `"~^studio-(?:w[0-9a-f]{32}|t[0-9a-f]{40})\\.llmroute\\.club$"`，不包含已退役的 `studio-u…` 试点。按实际私有网络设置 `TOONFLOW_PRIVATE_RESOLVER`、`TOONFLOW_NODE_CA`、`TOONFLOW_GATEWAY_CLIENT_CERT`、`TOONFLOW_GATEWAY_CLIENT_KEY`。网关只根据 Portal 授权结果转发对应节点及已登记的实例。切换配置时将动态与旧静态网关作为同一发布变更，避免重复定义映射和日志格式。保留有效 TLS 验证及公共入口内部 API 拒绝规则。
- `node-control.conf.template` 仅绑定 `TOONFLOW_PRIVATE_CONTROL_ADDRESS` 和 `TOONFLOW_PRIVATE_CONTROL_PORT` 指定的私有地址及端口，使用 `TOONFLOW_PRIVATE_CONTROL_HOST`、`TOONFLOW_PRIVATE_CONTROL_CERT`、`TOONFLOW_PRIVATE_CONTROL_KEY` 和 `TOONFLOW_WORKER_CLIENT_CA` 配置独立控制面的 TLS。节点提交其专属身份凭据，不能通过公开 Portal 路由调用内部节点接口。
- 在平台 `/admin/creative-studio` 登记节点、配置存储额度和 CPU、内存、并发、磁盘保留及空闲时间，核对节点心跳。实际资源额度以节点容量及并发压测为准。已有租户的授权数据保持原值，根据全面开放目标启用符合条件的租户。代理商通过自己的管理入口控制客户的访问。
- 使用 `scripts/import-toonflow-workspace.ts` 的登记与备份校验流程导入既有试点。先备份并在独立目录完成恢复演练，停止旧实例后确认归属、源数据摘要以及已存在的任务，再将该工作台纳入调度。生产切换时保持单一可写实例。
- 用户从门户侧栏打开统一入口，不需要额外登录或输入模型 Key。等待首次启动或容量恢复后，页面自动嵌入本人独立工作台。额度内存储、工作台访问及项目编辑免费，模型调用按适用账号价格与实际消费结算。空闲工作台停止运行并保留数据。工作台返回的余额、充值、账单链接使用该用户的所属门户。
- 上线前分别使用平台客户、代理商和代理客户验收启动与恢复、统一地址栏、登录/退出、账号切换、多标签、嵌入、下载上传、实时连接、跨账号数据隔离、异常重试与计费。节点安装、DNS 与边缘/源站 TLS、容量及真实生成按实际生产条件验证。

### 2026-12-09 本地浏览器嵌入验收

使用官方固定提交的 ARM64 缓存镜像离线构建托管补丁后的 Web 和 Server，镜像标签为 `llmroute/toonflow:browser-final`。在独立 Docker 数据卷、无外网 Studio/relay、实际 Nginx 动态入口及节点 mTLS 转发下，用 Chromium 和模拟 Portal 身份/模型服务进行 HTTPS 浏览器验收。保持真实 shell 路由生成的 HTML 和 CSP，并使用本地测试域名及证书。

- 白标门户 POST 启动、shell 内嵌工作台、刷新和再次进入均成功。顶层地址保持统一入口，独立工作台在不同浏览器来源运行。修复 shell 的 Referrer-Policy，Chrome 跨来源表单会发送有效 Origin，继续校验目标身份与来源。将链接样式移入 nonce CSS，避免 CSP 拦截。
- 零余额账户新建项目、创建并命名画布、重新进入保存的项目均成功。本地上传 PNG 后素材列表显示该文件，预览解码成功（1×1），下载文件名和完整字节一致。更新托管镜像后同一数据卷的项目和素材仍可用。
- 账户面板充值链接实际打开所属模拟白标门户的 `/pay` 页面，顶层工作台地址保持稳定。通过真实浏览器 EventSource 收到 `/api/ffmpeg/events` 的进度事件。Toonflow 浏览器主界面的插件通信使用 HTTP/SSE，独立插件网关的动态端口未纳入托管公开入口，其 WebSocket 业务流程仍待相应插件支持后验收。
- 本组模拟模型服务收到 6 次目录 GET，收费模型 POST 为 0。ARM64 Linux 镜像运行 Bun 用户 UID 1000，FFmpeg 可执行，Nginx 配置语法通过。当前浏览器控制台仍有上游移动端探测 404/403、官方社区接口 502、首次目录列表 404，以及创建画布过程中一次 409 文件保存冲突，实际项目及画布文件存在，以上操作完成。生产原生 amd64 镜像、真实 TLS/DNS、账号鉴权和付费联机链路继续按发布验收任务验证。

### 2026-12-09 自助模式开发验收

- PostgreSQL 16 的生产备份隔离副本成功应用 `20261209150000_add_toonflow_workspace_registry` 和 `20261209152000_link_toonflow_workspace_tasks`。实际试点登记依次返回 verified、registered、already_registered，保留唯一工作台、原授权和 1 条历史任务的账号及计费分组关联。独立 schema 副本中的登记约束及调度、重复操作、迁移状态检查通过。
- 现有试点数据已独立保存至本机 `~/Backups/LLmRoute/creative-studio/20261209-local-pilot-restore/`。源文件在归档复制前后的 SHA-256 清单一致，恢复的 136 个文件逐项匹配（33,818,632 字节），历史 provider task ID 仍在恢复数据中。使用 worker 接管工具恢复至隔离 ext4 卷并重复校验通过。
- 双隔离 Linux 节点使用 Docker Compose、Studio HTTP 测试服务、实际 relay、Nginx mTLS 与 ext4，验证创建及重试、同名文件隔离、资源配额、空闲停止与恢复、活跃任务保护、部分失败后的对账，以及源实例停止后迁移至目标实例的文件摘要一致性。11 项 worker Python 测试通过；物理生产节点的容量与原生 amd64 托管镜像仍待上线验收。
- 托管模型在隔离的实际任务管理器中通过五次独立 Bun 进程验证提交响应丢失、已受理任务恢复及媒体交付失败，恢复期间未出现额外生成 POST。Portal 模拟余额不足按既有模型消费路径返回 `429 insufficient_quota`，账户面板和工作台仍可访问。供应商受理但没有返回任务 ID 的情况持久记录为未知结果，供后续核对真实账单。
- Portal 完整非 smoke 测试 488 files、7442 passed、1 skipped。Prisma validate、typecheck、生产构建和 OpenSpec 严格校验通过，lint 0 errors / 101 warnings。实际生产节点规格、免费存储额度、并发阈值与三个账号类型的真实付费联机验收尚待确定和执行。
