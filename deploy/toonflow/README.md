# Toonflow Web 试点部署

Portal 的 /studio 仅向已分配工作台且拥有服务权限的账号开放。每个账号对应一个子域、一个 Toonflow 容器和一个独立数据卷。Portal 校验登录并签发工作台会话。托管模式使用服务端按客户身份和现行计费档次签发的系统 Key，由现有 Portal API 与 new-api 完成模型路由和计费。

此目录提供受信任试点配置。对客户开放前，将容器放在独立工作负载主机或网络，验证隔离和出站限制。默认保留 Toonflow 的自定义工具、插件和媒体能力，其中部分代码在服务器执行。租户容器需继续使用非 root 用户、只读根目录、无额外 capabilities 和独立资源限额。禁止挂载 Docker socket、宿主目录、生产凭据或共享数据卷。出站按租户隔离，阻断宿主机、其他租户、Portal/new-api/数据库内网、私网和云元数据地址（覆盖 IPv4/IPv6 和 DNS 解析后地址）；只允许经过审核的模型 API 和媒体交付目的地。上线前验证实际防火墙策略，并为媒体卷设置宿主磁盘配额。

## 固定镜像

使用官方 [v2.0.12](https://github.com/HBAI-Ltd/Toonflow-app/releases/tag/v2.0.12) 和对应提交 `2112d7cd65374d11ce67f64790705618c261f597`，使用仓库自带 Dockerfile 在独立源码目录构建。官方镜像构建安装 Bun 及 FFmpeg，并以 bun 用户运行。保留上游 [MIT 许可与版权声明](https://github.com/HBAI-Ltd/Toonflow-app/blob/2112d7cd65374d11ce67f64790705618c261f597/LICENSE)。第三方依赖及素材按各自许可处理。

```sh
git clone --branch v2.0.12 --depth 1 https://github.com/HBAI-Ltd/Toonflow-app.git toonflow-source
test "$(git -C toonflow-source rev-parse HEAD)" = 2112d7cd65374d11ce67f64790705618c261f597
docker build --label org.opencontainers.image.revision=2112d7cd65374d11ce67f64790705618c261f597 \
  -t llmroute/toonflow:v2.0.12-2112d7c toonflow-source
```

## 创建客户实例

TOONFLOW_TENANT 取小写 Portal UUID 去掉连字符后加前缀 u。每个租户独占 TOONFLOW_PORT。示例默认 2 CPU、2 GiB 内存及 256 PID，依据实际媒体负载调整。

```sh
export TOONFLOW_TENANT=u04f4bc8c69904a6e8d7386dde71598d1
export TOONFLOW_PORT=34101
docker volume create "toonflow-${TOONFLOW_TENANT}-data"
docker compose -p "toonflow-$TOONFLOW_TENANT" -f deploy/toonflow/compose.yaml config --quiet
docker compose -p "toonflow-$TOONFLOW_TENANT" -f deploy/toonflow/compose.yaml up -d
```

检查实例地址只监听在 127.0.0.1。生产容器位于另一主机时，由受控私网通道将独立实例连至网关回环端口，避免暴露容器端口。使用支持回环隔离的 Docker Engine，旧版本的发布端口可能被同一二层网段访问。

数据目录包含项目、素材、任务文件和模型设置，按租户备份和恢复。迁移、恢复或切换镜像时保留完整独立卷，先在隔离实例验证恢复。容器停止或销毁后仍保留外置卷。首次接入只为该租户配置其 LLmRoute Key。确认模型节点把请求发往 LLmRoute 公共 API，并按类别验证模型、分辨率和费用。

## 配置 Portal 和 Nginx

1. Studio 复用现有品牌域名，每个工作台使用独立的一级子域 `studio-u<去掉连字符的账号 UUID>.llmroute.club`。例如 `studio-u04f4bc8c69904a6e8d7386dde71598d1.llmroute.club`。逐个配置已开通账号的 DNS 记录与缓存绕过规则，令 HTML、API、素材与 WebSocket 经同一网关。域名层级符合现有 `*.llmroute.club` 通配证书的覆盖范围，仍须核对 Cloudflare 边缘和源站均能为实际工作台主机名完成 TLS 握手。
2. 启用同域工作台之前先迁移主站登录。确认 `APP_URL`、`NEXT_PUBLIC_APP_URL`、Google 与 GitHub OAuth 回调统一为 `https://llmroute.club`。在主站部署支持 `PORTAL_HOST_ONLY_COOKIES=true` 的版本，将本目录的 `portal-site-guard.conf` 安装为 `/etc/nginx/toonflow/portal-site-guard.enabled.conf`，使用已更新的主站 `llmroute-web.conf` 并执行 `nginx -t`。启用该环境变量后，主站会话及 OAuth 临时凭据仅写入各自 HTTPS 主机的 `__Host-` Cookie，旧会话 JWT 不再被接受，存量用户需要重新登录。保留旧 `BRAND_COOKIE_DOMAIN` 用于清除原 Cookie。验证 apex 登录、www 到 apex 跳转（包含路径和查询）、Google/GitHub 完整回调、支付回调及 `api/tools` 等 Cookie 鉴权路径，且 Studio 子域发起的请求不能访问主站。独立企业 HTTP 实例保持原配置，涉及同一主站进程的白标门户也应验证 HTTPS 登录。通过后再开放 Studio DNS 和入口。
3. 将本目录的 portal-proxy.conf、portal-internal-deny.conf 以及初始化后的 accounts.map 放到 /etc/nginx/toonflow/。逐一核对 accounts.map 的域名、独立回环端口与客户容器。未知域名没有默认上游。
4. 生成 Portal 与 Nginx 共享的 32 字节随机密钥，以 64 个小写十六进制字符保存。Portal 环境文件中的变量名为 TOONFLOW_GATEWAY_SECRET。服务器本地创建 /etc/nginx/toonflow/gateway-secret.conf，由 root 持有，权限 0600，写入 `proxy_set_header X-Toonflow-Gateway-Secret "<同一密钥>";`。密钥禁止进入版本库、命令行历史或日志。
5. 替换 gateway.conf.template 中的 `${TOONFLOW_SERVER_NAMES}` 为 accounts.map 中已开通账号的完整主机名列表，以空格分隔。只使用格式校验通过的完整主机名，确保 Nginx 自带的变量原样保留。安装在 http 块下的 conf.d 目录，证书文件按模板所列路径配置（可复用现有通配证书）。确认 Nginx 已包含 http_auth_request_module。在任何会向 Portal 转发流量的其他入口，也包含 portal-internal-deny.conf，屏蔽直接访问内部接口。用实际域名和完整账号映射运行 `nginx -t`。如果报告 `map_hash_bucket_size` 不足，在现有 http 块中调整该指令（例如设为 `512`），只定义一次。测试新配置后再重载 Nginx。
6. Portal 环境设置 TOONFLOW_PORTAL_ORIGIN=https://llmroute.club、TOONFLOW_BASE_DOMAIN=studio.llmroute.club、TOONFLOW_ACCOUNTS（英文逗号分隔的原始小写 UUID）与前述密钥。同域配置以 TOONFLOW_BASE_DOMAIN 的 `studio.` 作为一级工作台主机名的 `studio-` 前缀。独立域名配置仍采用 `u<UUID>.<TOONFLOW_BASE_DOMAIN>` 形式。验收通过后配置 TOONFLOW_ENABLED=true。每次增减账号同时更新允许名单、DNS、Nginx server_name 与 accounts.map，避免把已分配端口指向另一客户的实例。

部署 Portal 版本时应用迁移 20261207090000_add_toonflow_grants。Portal 启动页用 POST 把 60 秒有效的单次票据发送到该账号的 /_llmroute/bootstrap。Portal 签发仅对该子域生效的会话 Cookie，最长有效两小时，且不会超过 Portal 会话的有效期。每个工作台请求在网关用 Portal 校验 Cookie 和 Host。工作台上游收不到 Portal Cookie、网关密钥或身份请求头。保留 Toonflow 自身的 Authorization 头以支持它内部的插件与控制连接。

## 验收和停用

- 验证未登录、已退出或使用另一个客户会话均无法访问页面、媒体/API 或建立 WebSocket。跨子域请求即使属于同一站点也应被拒绝。确认 HTTPS 浏览器登录 Cookie 仅发往主站、Studio 上游收不到主站或工作台 Cookie、上游不能设置 Cookie 或清除站点数据。确认主站的 /api/internal/toonflow/ 返回 404，公开请求不能绕过 HTTPS 网关直连实例。
- 用两个受信任的试点账号检查域名与数据卷映射、工作区和素材的可见范围、同源写入及流式请求。检查浏览器首跳重定向、Cookie 属性以及密钥和 Cookie 不到达工作台上游。新卷首次打开时，在 Toonflow 的快速开始页点击「稍后配置」，再通过「新建项目 → 选择服务器工作目录」打开 myProject，确认可以创建空白画布。
- 先验证页面与工作区，再单独安排有预算的真实模型验收。核对 generation endpoint、轮询、媒体下载状态及同一次请求的账单。真实生成前确认测试获授权。
- 暂停单个账号时先从 Portal 允许名单及 Nginx 映射移除，再停止对应容器并按约定保留备份。整体暂停可关闭 TOONFLOW_ENABLED 并撤下 Studio 域名的 Nginx 配置，保留已迁移的会话策略。已建立的长连接可能持续到连接关闭，如需立即切断可同时停止租户容器。

## 统一账号、模型和白标权限

使用固定版本源码应用 `integrations/toonflow/model/apply.py` 和 `integrations/toonflow/ui-hosted-account.patch`，由 `build-toonflow-amd64.yml` 构建托管镜像。部署采用上文单账号隔离试点的 Unix Socket 模式，并设置 `TOONFLOW_LLMROUTE_HOSTED=true` 和 `TOONFLOW_IMAGE` 为对应归档镜像标签。

启用 Portal 配置 `TOONFLOW_MANAGED_MODELS_ENABLED=true` 之前，为每个工作台独立渲染 `model-service.conf.template`。`${TOONFLOW_MODEL_SOCKET}` 是其数据文件系统内 `gateway/model-api.sock` 的绝对路径，`${TOONFLOW_WORKSPACE_HOST}` 是准确的工作台域名。授予该 socket 目录仅该实例 relay 和 Nginx 所需的文件权限。重载 Nginx 后验证 Unix Socket、同源 `/_llmroute/account`、托管模型目录和模型访问隔离。工作台及 relay 仍无外网路由。真实 Key 仅在 Portal 服务端处理，转发只允许已实现的模型接口。

主站沿用现有 `TOONFLOW_ACCOUNTS` 中的用户 UUID；代理站工作台需登记为 `tenantUUID:userUUID`。代理域名必须为已验证的租户主域名。代理工作台标签使用 `t` 加 UTF-8 字符串 `tenantUUID:userUUID` 的 SHA-256 前 40 个小写十六进制字符，主机名为 `studio-<标签>.llmroute.club`。数据目录、DNS、Nginx 和允许名单必须使用同一份映射。代理商在平台管理后台开通服务后，可以在自己的站点配置中控制客户访问。代理开通权限与工作台资源分配均需完成，第一批资源仍由 operator 登记和部署。

模型目录按登录账号可使用的现行分组查询 `/v1/models`，聊天模型动态加载。图片和视频当前仅实现 `gpt-image-2-1k` 与 `sd-2-mini` 的协议，模型未启用或没有账号价格时不会出现。生成任务记录接受时的原计费组与账号、租户，续查原任务。图片结果需要 base64，视频文件需要既有认证内容接口或准确的任务缓存地址，外部媒体地址交付仍待单独接入。
