# LLmRoute Portal — Codex Project Context

> 这份文档由 Codex 自动加载,作为项目永久上下文。
> 每次启动 `Codex` 时都会读取,不需要重复说项目背景。

---

## 项目身份

- **名字**: LLmRoute Portal (`llmroute-portal`)
- **GitHub Fork(本项目)**: https://github.com/Curry1024Bytes/silkroadai
- **上游仓库**: https://github.com/yexioy/silkroadai
- **角色**: new-api 客户层(Customer Portal)— W2 D3 已切到 B3 路线
- **来源**: Fork 自 [touwaeriol/sub2apipay](https://github.com/touwaeriol/sub2apipay)(已归档)
- **站点域名**: `llmroute.club`
- **客户 API**: `api.llmroute.club`
- **资源域名**: `images.llmroute.club`

> 2026-07-24 品牌由 Silk Road AI 迁移为 LLmRoute。历史进度中的旧域名保留作审计记录;
> `X-Silkroadai-*`、`silkroadai` 元数据命名空间与 JWT issuer 暂时保留为兼容契约。

---

## 项目核心定位 — **必读**

这是一个**给 new-api 套客户层**的项目。2026-12-05 operator 确认完善版方案 C，在独立 new-api 定制分支中扩展计费规则；模型路由继续由 new-api 负责。

- 客户在 portal 注册 / 登录 / 充值 / 拿 API Key / 看用量
- portal 在背后调 new-api Admin API:创建 user → login as user → rotate access_token → create token → 拿 sk-xxx
- 充值 = 调 `POST /api/user/manage` `add_quota` 给 user(**user.quota 是单点预算门**,token 永远 unlimited_quota)
- new-api 是模型路由后端(117 个模型,跨 SiliconFlow / Anthropic / OpenAI / Sub2API 等),客户感知不到它的存在

**历史**:W1 走 LiteLLM 路线(15 个模型)。W2 D3 用户决定切到 B3:new-api 后端 + 自写前端 + Chat UI。LiteLLM 客户端代码现在保留在 `src/lib/litellm.archive/` 作 W1 参考,`src/lib/litellm/client.ts` 是 thin shim 让老 routes 编译。详见 `_bootstrap/docs/PROJECT-PLAN-B3.md`。

**禁止做的事**:

- new-api 定制开发仅限已确认的计费扩展：基于官方 rc.51（c9c6da27），独立目录 `../new-api-llmroute`，遵循 AGPLv3 的相应源码提供要求；计费回归与兼容性验收通过后安排发布。
- ❌ 不要在 portal 里实现"模型路由"逻辑(new-api 已经做了)
- ❌ 不要尝试调 SiliconFlow / Anthropic / OpenAI 上游(走 new-api)
- ❌ 不要再调 LiteLLM(W3 D1 在 VPS 关停)— 任何 `@/lib/litellm/client` import 都是 R3 stub,不是真后端

### 视频交付后续方案（2026-10-20，已确认，待实施）

- operator 明确要求记住后续方向：**兼容代理＋独立文件服务**。本次仅记录方案，不代表安排立即开发、部署或开通付费存储。
- 兼容代理承接 new-api 已选择的渠道，只处理已验证的协议和媒体地址兼容；模型生成、路由和计费继续由 new-api 负责，不修改其源码，不要求上游配合改动。
- 独立文件服务负责持久下载队列、同任务去重、下载并发限制、失败重试、文件保存和访问；区分“生成完成”与“文件就绪”，文件失败不得自动重新提交生成任务。
- 独立指程序或容器独立运行，可先部署在现有 VPS、使用本地磁盘；OSS／R2 是后续可接的存储选项，尚未选定服务商或开通订阅。容量和并发能力须经实际压测确认。
- 已上线的自动补偿保留作兜底，不能把它写成上述目标架构已实现。当前机制与验收边界见 [视频缓存自动兼容记录](docs/VIDEO-CACHE-AUTOMATIC-REPAIR-2026-10-20.md)。

---

## 技术栈

- **Frontend / Backend**: Next.js 16 (App Router) + React 19 + TypeScript 5
- **Styling**: TailwindCSS 4
- **Database**: PostgreSQL 16 + Prisma 7 ORM
- **Auth**: 自建 JWT(`jose` 库),bcrypt 密码哈希
- **Payments**: easypay(易支付,主)/ Alipay / WeChat Pay / Stripe
- **Validation**: Zod
- **Test**: Vitest
- **Package manager**: pnpm
- **Container**: Docker + docker-compose

---

## Git 分支与发布流程 — 必须遵守

- `main`：仅用于同步上游 Fork 变更。禁止在此分支提交项目自定义改动、解决项目冲突或部署线上。
- `dev`：开发集成分支。将本项目开发提交与 `main` 的上游变更在这里合并；所有冲突在这里解决，并完成类型检查和测试。
- `prod`：唯一的线上发布分支。仅当 `dev` 测试通过后，才以 fast-forward 方式同步到 `prod`；VPS 只允许拉取和部署 `prod`。

### 分组模型价格台账

- 官方或采购供应商调价、生产售价或分组倍率变更时，同步更新 `docs/分组模型价格台账.local.md` 的受影响档位，记录生效日期、原币种、计费单位、前后价格、来源及验收状态。
- 采购价注明是供应商实扣、报价还是 Portal 录入值。客户售价以生产生效公式为准。含采购数据和对账明细的台账使用本地 Git 忽略规则保存。

### 每次上游同步的固定顺序

1. 仅同步上游到 `main`，确认 `main` 没有本项目自定义提交。
2. **在合并到 `dev` 前，必须先输出上游变更报告**，报告必须包含：
    - 每个上游提交的北京时间、短 SHA 和标题。
    - 每个提交的具体行为变化列表，而不只罗列提交标题。
    - 数据库 migration、环境变量、服务器/Nginx/Cloudflare 配置、安全性及线上兼容性影响。
    - 与当前 `dev` 的提交差异和预判冲突文件。
3. 报告输出后，执行 `main -> dev` 合并；在 `dev` 解决冲突、运行 `typecheck` 和完整测试。
4. 测试通过后，fast-forward `dev -> prod`，但只有在 operator 明确安排部署时才登录 VPS 发布。

2026-09-15 operator 已明确授权「做好并测试通过后直接上线」：对已安排的开发或同步任务，完成上述验证后直接按 `dev → prod → VPS` 发布，不再重复询问上线许可。该授权不包含擅自改价、收费调用或未安排的功能；后续明确的「先不上线」「先沟通」或暂停指令优先。

### 冲突解决语义审计（2026-08-09 事故后强制）

- 每个冲突文件必须三方对比：`dev` 合并前版本、`main` 上游版本、最终 merge result；报告逐文件写明
  采用了哪一侧的业务语义、放弃了什么，不能只确认冲突标记消失或代码能编译。
- 上游新增的 bug 回归测试默认必须原样保留。若修改测试名称、调用次数、关键断言或把“必须调用”改为
  “不得调用”，必须在同步报告中单列理由并重新复现上游原始故障；不得用改测试来证明冲突解决正确。
- 认证、支付、计费、API Key、数据库 migration 属于高风险路径：合并后除完整测试外，必须验证上游修复
  所针对的真实时序/失败场景，并检查生产不变量；“立即成功”不能替代过期、重试、回调或延迟后的验证。
- 修复类上游提交在 merge 后必须用 `git diff <upstream-fix>..<merge-result> -- <affected-files>` 审计，确认
  核心行为没有被本项目已有实现覆盖。测试全过不等于语义合并正确。

---

## 当前生产环境快照(2026-08-06)— 必读

当前环境与 2026-05/06 的旧 VPS 不同。今后的生产操作以
[`deploy/部署与运维手册.md`](deploy/部署与运维手册.md)为唯一权威手册;
`docs/W5-DEPLOY-RUNBOOK.md` 是旧 `portal.silkroadai.io` / Caddy 环境的历史归档,不能照它操作当前服务器。

- 服务器:`82.29.71.122`,AlmaLinux 9.7,SSH `root:22` key-only,项目目录 `/opt/silkroadai-portal`。
- 入口:Cloudflare 橙云 + Full (strict) → 宿主机 Nginx → Portal `127.0.0.1:3002`。
- TLS:Cloudflare Origin Certificate 在 `/etc/nginx/ssl/llmroute.club.{pem,key}`,私钥权限 600。
- Portal:容器 `silkroadai-portal`;PostgreSQL 16 容器 `silkroadai-portal-db`,仅回环 `127.0.0.1:5432`。
- new-api:容器 `new-api`,宿主机绑定 `172.17.0.1:3000`,网络 `new-api_new-api-net`,数据目录 `/opt/new-api/data`;
  MySQL 8 容器为 `new-api-mysql`。Portal 用 `http://host.docker.internal:3000` 访问。
- VPS Git 工作区和 Portal 运行镜像均为 `prod@53d30a3`,Portal 回滚代码 SHA 为 `b480b09`。
  2026-08-06 发布前已生成 0600 的 `.env.bak.20260806-211143` 和 Portal PostgreSQL 备份
  `/opt/backups/silkroadai-portal/portal-20260806-131143.sql.gz`,后者 `gzip -t` 通过。
- 当前公网已验收:`llmroute.club` / `www.llmroute.club`、Google OAuth、GitHub OAuth、zpayz 支付宝充值及
  幂等入账。`api.llmroute.club` 已使用显式 API-only Nginx virtual host,只放行 `/v1/*`、`/v1beta/*`;
  假 Key 为 401,两类 CORS 预检为 204,`/login` / `/admin/login` 和主站 `/image-adapter/*` 均为 404。
- 当前未完成:SMTP、平台 R2/OSS、Sentry、Tavily、自动异机备份/跨主机恢复演练。new-api 尚未
  配置正式渠道/模型,所以真实客户 Key 模型调用验收明确为 pending,不能误报已经完成。
- 2026-08-04 SSH 已完成 key-only 加固:`PermitRootLogin prohibit-password`、`PasswordAuthentication no`、
  `KbdInteractiveAuthentication no`,原生 OpenSSH 与 Xterminal 新会话均验证成功。`fail2ban` 的 `sshd`
  jail 已启用(10 分钟 5 次失败先封 1 小时,重复触发递增到 24 小时),启动后已实际捕获并封禁攻击 IP。
- 2026-08-04 new-api SSH 隧道卡死根因已定位为 VPS -> operator 中国电信网络的高下行丢包:
  服务端 `ss -ti` 观察到约 17%-28% 重传,CUBIC `cwnd` 塌至 2-4,MSS/PMTU 正常;纯 SSH 和 HTTP/80
  对照均复现,排除浏览器、new-api、Docker、forwarding 与 MTU。当时临时切换后的历史测试中，
  同一 5 MB SSH 下行由 5 分 32 秒降至 8.29 秒,3.42 MB new-api 主脚本 3.91 秒完成,Chrome 整页无错误。
  2026-09-11 发现原 sysctl 路径实际是目录，旧“已持久化 BBR + fq”记录不准确，运行值为 cubic。
  本次已备份并修成普通配置文件，仅持久化 BBR，保留 fq_codel 和活动队列；3000 新隧道实测 BBR，
  同一脚本中位耗时从 6.56 秒降至 0.92 秒。未重启业务或整机，重启后验收未做；详见
  `docs/SSH-TUNNEL-REPAIR-2026-09-11.md`。
  配置与 Mac 隧道命令见 `deploy/部署与运维手册.md` 7.3/9 节;切换拥塞算法后必须重建旧 SSH 连接。
- 2026-08-04 Portal PostgreSQL 本机备份 cron 已启用:每日北京时间 02:00 执行
  `scripts/backup-db.sh`,保留 7 天;脚本使用无 TTY dump、0600 临时文件、`gzip -t`、原子重命名和
  `flock`。已在 cron 最小环境中手工执行成功并验证 0600;最新备份已恢复到临时隔离数据库,40 张表、
  60 条 migration 与生产一致且 5 个用户可读,测试库随后删除。首份手工异机副本已通过 SSH 保存到
  operator Mac 的 `~/Backups/LLmRoute/portal/`,权限 0600、gzip 完整且 FileVault 开启;自动异机备份与
  跨主机恢复演练仍未完成。
- 支付收款主体由 zpayz 商户/渠道决定;当前个人支付宝收款不是 Portal 代码问题,企业主体仍需渠道侧办理。
- 当前 new-api 使用 MySQL;上游 `NEWAPI_LOGS_DATABASE_URL` 直连全量导出仅支持 PostgreSQL,所以保持未设置并使用
  10,000 行 API fallback,不能填一个 PostgreSQL 伪连接串。
- `docker-compose.prod.yml` 还含上游 API 副本和 Seedance 服务,分别受 `api-replicas` / `seedance` profile
  隔离;默认只启动 Portal + PostgreSQL。标准发布仍显式指定 `portal`,当前服务器不要启用可选 profile。
- 2026-08-04 已部署构建加固:Dockerfile 默认公开域名改为 LLmRoute,Compose 从服务器 `.env`
  传入全部公开 build args;生产 `.env` 已补齐 `NEXT_PUBLIC_API_URL`、`NEXT_PUBLIC_IMAGE_URL`、
  `NEXT_PUBLIC_SUPPORT_WECHAT` 和 `NEWAPI_CUSTOMER_BASE_URL`。
- 2026-08-03 lint 基线:项目未启用 React Compiler,其 compiler-only 诊断保留为 warning;`.codex/**`
  是独立技能工具,不纳入应用 ESLint。`pnpm lint` 必须保持 0 error,并继续作为 CI/发布门。
- 2026-08-04 已部署 API 入口加固:`deploy/nginx/llmroute-api.conf` 只放行 `/v1/*` 和 `/v1beta/*`
  到 Portal `127.0.0.1:3002`,其余路径 JSON 404;SSE 禁用 buffering/cache,650s timeout,access log 只记
  `$uri`。VPS `nginx -t`、源站和 Cloudflare 公网 smoke、Gemini query-string 日志脱敏均已通过。
- 2026-08-04 已部署 `deploy/nginx/llmroute-web.conf`:apex/`www` 显式纳入同一主站 virtual host,不再依赖
  default 443 偶然匹配;主站 access log 只记 `$uri`。Cloudflare 已启用规则 `Bypass LLmRoute API`,条件
  `http.host eq "api.llmroute.club"`,动作为 Bypass cache。
- 2026-08-04 发布批次:客服微信、构建/Nginx 加固及 `main@eb1258a` 的 7 个上游提交已 clean merge 到
  `dev`(`6f8d1c9`),验证为 245 files / 2681 passed / 1 skipped 且生产构建通过;随后 fast-forward 到
  `prod@a166b28` 并完成 VPS 重建。两个 forward migration 均成功,`enterprise_ak_sk.secret_key_hash`
  缺失计数为 0,无需 backfill。
- `main@eb1258a` 新增 `/image-adapter/{provider}/*` 内部上游适配器。公网主站 Nginx 已验证返回 404,
  Docker 内部访问无 Authorization 时返回预期 401。未来 new-api 渠道应通过共享网络 Base URL
  `http://silkroadai-portal:3002/image-adapter/ominiapi` 调用,不能绕 Cloudflare。该渠道未配置时功能 dormant。
- 2026-08-04 上游 `main@b5d3f5e` 的 1 个提交已 clean merge 到 `dev`(`d87301d`):图片适配器合成
  `usage` 只保留 OpenAI Images 官方 5 个字段,删除 `prompt_tokens` / `completion_tokens` Chat 别名,
  避免中继客户把两套字段相加造成 token 统计翻倍。无 migration/env/依赖/Nginx 变化;验证为
  245 files / 2681 passed / 1 skipped、typecheck/format/lint 0 error 且生产构建通过;已随
  `prod@b480b09` 于 2026-08-05 部署。图片适配器渠道未配置时功能继续 dormant。
- 2026-08-05 上游 `main@27ef9c8` 的 1 个提交已 clean merge 到 `dev`(`2f0e3f9`):图片适配器对
  ominiapi 的 `n > 1` 请求改为最多 10 路并发单图扇出,每次重建 JSON/FormData,合并成功图片并按
  实际张数合成 usage;部分失败返回已有图片,全失败才 503 failover。无 migration/env/依赖/Nginx
  变化;验证为 245 files / 2687 passed / 1 skipped、适配器 32/32、typecheck/format/lint 0 error 且
  生产构建通过;已随 `prod@b480b09` 于 2026-08-05 部署。主要运行风险是单请求最多放大为 10 个
  上游并发及 4K 图片内存占用;该渠道未配置时功能继续 dormant。
- 2026-08-05 已部署后台降噪:仅隐藏已停用的 Sub2API/LiteLLM `渠道管理`、`订阅管理`
  导航入口;两个页面的完整实现和 `/admin/channels`、`/admin/subscriptions` 直达地址继续保留,
  旧 API、数据库表及历史订单读取也不删除。需要排查或恢复入口时无需从 Git 历史找回代码。
- 2026-08-05 `prod@b480b09` 发布验收:Portal/PostgreSQL healthy、Portal restart count 0、60 条
  migration 无 pending;Portal -> new-api 200;apex/`www` 登录页 200、API 假 Key 401、主站
  `/image-adapter/*` 404、Google/GitHub OAuth start 302。生产 `BILLING_SOURCE` 未设置(默认
  `newapi`),数据库 5 个用户全部 `billing_mode=newapi`;Portal 计费未启用。new-api 仍未上货,
  所以真实客户 Key 推理验收继续 pending。
- 2026-08-06 上游 `main@cbc00af` 的 3 个提交已 clean merge 到 `dev`(`cb5c01f`):客户日志展示、
  `/api/portal/logs` 与 CSV 导出无条件隐藏 image-adapter 专用 `upstream_unavailable` 503 中间态;
  Enterprise 国内版/proMax/火山新增 480p(每 token 与 720p 同费率),global 因 intl 上游真机不支持而
  保持 720p/1080p[/4k],请求 480p 时 Portal 直接返回带替代指引的 400。无 migration/env/依赖/
  Docker/Nginx/Cloudflare 变化;定向 125/125、CI 245 files / 2693 passed / 1 skipped、typecheck/
  format/lint 0 error 且生产构建通过。完整测试另有 2 个联机 smoke 因本机未开 `127.0.0.1:3000`
  VPS 隧道而 `ECONNREFUSED`,不属于代码回归;已随 `prod@53d30a3` 于 2026-08-06 部署。
- 2026-08-06 同步期间上游又前进到 `main@35036ed`,新增 2 个提交并 clean merge 到 `dev`
  (`d5cd281`):`/v1/responses` 遇上游 5xx 时同请求体最多重 POST 一次并回传 failover 状态头(4xx、
  `/chat/completions`、`/messages` 不重试);Enterprise `/api/v3` 查询响应补齐火山/BytePlus 官方字段,
  proMax 接受并回显 `byteplus/seedance-2.0*` 别名。新增 migration
  `20260806040000_add_seedance_task_submit_params`,向 `seedance_video_tasks` 加 3 个可空回显字段,
  无 backfill;部署新镜像前必须执行 migration。无 env/依赖/Docker/Nginx/Cloudflare 变化;Prisma
  validate、定向 381/381、CI 245 files / 2700 passed / 1 skipped、typecheck/format/lint 0 error 且
  生产构建通过。完整测试为 2701 passed / 1 skipped / 2 个上述联机 smoke 失败;已随
  `prod@53d30a3` 于 2026-08-06 部署。
- 2026-08-06 上游 `main@ccae480` 的 3 个提交已 clean merge 到 `dev`(`c5a5a55`):Enterprise
  素材库经两轮分流修正后最终统一为平台 R2 托管,AIGC 与 `LivenessFace` 真人素材四渠道通用,
  727 provider 素材 Action 路由下线;素材组新增 `GroupType` 白名单与官方缺省筛选语义,火山生成
  继续以 lenient 模式解析平台素材引用。新增 migration `20260806120000_add_asset_group_type`,给
  `enterprise_asset_groups` 增加非空、默认 `AIGC` 的 `group_type`,无数据删除。无新 env/依赖/
  Docker/Nginx/Cloudflare 变化,但部署前必须确认现有 `R2_*` 凭据、bucket、公开域名及真人素材
  访问/保留/删除策略。Prisma validate、
  定向 88/88、CI 245 files / 2708 passed / 1 skipped、typecheck/format/lint 0 error 且生产构建通过;
  完整测试为 2709 passed / 1 skipped / 2 个上述联机 smoke 失败;已随 `prod@53d30a3` 于
  2026-08-06 部署。生产 `R2_ACCOUNT_ID` / Access Key / Secret 仍未设置,所以 Enterprise 素材上传
  明确不可用,不能误报已验收;普通注册、充值和 API 路径不依赖该功能。
- 2026-08-06 `prod@53d30a3` 发布验收:新镜像先构建成功再切换,Portal/PostgreSQL healthy、Portal
  restart count 0、数据库 62 migrations applied / 0 pending / 0 rolled back,5 个用户可读;新增
  Seedance 3 个回显列存在,素材组 `group_type` 无 NULL。Portal -> new-api 宿主机/容器链路均 200;
  Nginx 配置通过,apex/`www` 登录页与模型页 200、API 假 Key 401、API 非白名单路径与主站
  `/image-adapter/*` 404、两类 CORS 204 且 allow headers 完整、Google/GitHub OAuth start 302。
  本次未重复执行真实 OAuth 登录、真实支付或真实模型调用;沿用既有验收,new-api 未上货状态不变。
- 2026-08-09 new-api rc.22 持久授权事故与最终决策：登录响应的 `data.access_token` 是短效会话 JWT，
  **不能直接持久化为** `User.newapi_access_token`。开户必须用该 JWT 调 `GET /api/user/token` 换取
  opaque 持久访问令牌；旧版本用 `session=` cookie 调同一端点。`new_api_refresh` 仍不是 legacy session。
  上游正确修复 `da510e7` 曾在 `main -> dev` merge `29f2371` 中被错误冲突处理覆盖：最终代码跳过
  `/api/user/token`，并把上游回归测试反向改成断言“不调用”。注册后立即建默认 Key 因 JWT 尚未过期而
  通过，之后新建/删除 Key 才 401，Portal 表现为 502。最终修复 `6da611d` 恢复换取持久 token，并将生产
  5 个存量用户的 389/391 字符 JWT 全部重签为当时签发的 32 字符持久令牌；`GPT-特惠反代` 创建/删除
  Key smoke 通过。发布验收应验证 token 能通过 new-api 用户鉴权且不是 JWT，不能用固定长度判断；
  2026-09-03 线上已实测一枚后续签发的 28 字符 token 可正常调用 `/api/user/self`（user id 11）。

---

## 上游同步记录(2026-09-01)

- 本轮同步范围为 fork `origin/main@557681d` 的官方上游提交 #384–#390；本地 `main` 已
  fast-forward 到该 SHA。官方 `upstream/main` 还领先 #391–#415，这 25 个提交尚未进入 fork，
  不属于本轮合并范围。
- 已将 `main` 合并到 `dev`，合并提交为 `5a8ed8e`(`merge(upstream): sync main #384-#390 into dev`)；
  随后 `dev` fast-forward 到 `3b3dd1b` 并已发布到 `prod`/VPS，本轮提交已推送 `origin/dev`。
- 冲突语义取舍：
    - `src/instrumentation.ts` 保留当前开发环境 `DEV_PROXY_URL`/`ProxyAgent` 分支，同时采用上游
      #384 的默认 keep-alive 回退，仅保留 600s headers/body timeout。
    - `src/app/docs/page.tsx` 保留 LLmRoute 的 `docs-content` 路由入口；#390 的图片错误 status/code
      表已适配写入 `src/app/docs/docs-content.tsx`，未引入上游旧 Silk Road URL。
    - `src/app/v1/[...path]/route.ts` 保留固定分辨率 SKU、失败计费和 LLmRoute 代理语义，同时接入
      #389/#390 的图片错误归一与 `Retry-After`。
    - `CLAUDE.md` 保留当前生产 Nginx/Cloudflare/LLmRoute 快照，仅记录 Kuaizi 为未配置、dormant
      的候选上游；未把上游旧 Caddy 部署说明当作当前生产事实。
    - `docker-compose.prod.yml` 接收 `portal-api-4..6`，但继续放在 `api-replicas` profile；当前
      生产 Nginx 单实例未启用该 profile，也未改 Nginx 配置。
- #390 导致的既有测试断言更新已单列审计：固定 SKU 的 200 审核错误改断言为
  `moderation_blocked`，固定扇出普通错误/无 payload 改为 `500/server_error`；保留原测试场景和
  上游新增回归测试，没有删除或反向修改上游测试。
- 本轮无数据库 migration、无新依赖；仅新增 Kuaizi 环境变量模板。Kuaizi 素材库共享 ApiKey
  无客户级隔离，生产未配置凭据，采用前必须完成隔离、合规和真实链路审计。
- 验证结果：Prisma validate 通过；typecheck 通过；lint 0 error(仅既有 warnings)；完整非 smoke
  测试 `3145 passed / 1 skipped`；生产构建通过。构建时 `127.0.0.1:3000` 未建立本机隧道，
  pricing/models 产生预期 fetch 降级日志，不代表代码回归。
- 2026-09-02 发布验收：`prod@3b3dd1b` 已在 VPS 重建；Portal/PostgreSQL healthy、69 条 migration
  无 pending、Portal→new-api 宿主机/容器链路均 200；Nginx 配置通过，主站登录页 origin/public
  均 200，API `/v1/models` 假 Key 为 401，API `/login` 为 404。未执行真实模型调用。
- 工作区另有用户已有的未跟踪 `.newapi-config-snapshots/`、`new-api-custom-full/` 和
  `docs/真实性上游毛利报表-需求文档.md`；本次同步未修改、未提交这些内容。`dev`/`prod` 原有的
  `vendor/stripe-node` gitlink(`d3b8ecd`)也被保留，未被本轮 `main` 的旧 gitlink 覆盖。

## 动态档次拓扑收口与发布(2026-09-03)

- 2026-09-03 深审确认“低价号池”幽灵行不是 new-api 源码功能，而是 Portal 历史实现同时存在
  固定渠道 `2/3/17`、隐式 `pool/default/image2` 回退、价格历史反推活动档次，以及
  `UserUsableGroups` 自动复活/启用空壳档次造成。修复只改 Portal，继续遵守“不改 new-api 源码”。
- 新增 `src/lib/channel-group-topology.ts` 作为 Portal 档次拓扑单一校验入口：每租户必须恰好一个
  启用默认档；启用档次必须至少登记一个渠道；`newapi_group` 和 channel id 均不得跨启用档重复；
  模型 `upstream_map` 的 tier/channel 必须精确归属。未知、缺失或歧义配置一律 fail closed，禁止再
  猜 `pool` / `default`。
- 模型导入、模型 CRUD、定价保存/重同步、批量成本活动行、客户建 Key/开户、机器模型目录、聊天、
  旧图片生成链路、系统 token 与 shadow meter 已统一接入动态语义：导入默认只选已登记渠道；
  价格历史只保留审计，不再反向生成可编辑档，也不能在公开价格、机器目录或实时计量中冒充当前
  可路由价格；聊天/生图无法解析真实 live group 时返回 503；
  聊天/生图候选还必须命中当前租户已启用 Portal 档次；shadow meter 无法归档时写
  `unresolved:<group>` 且 `matched=false`，不再记成 `pool`。
- `UserUsableGroups` 同步现在只负责安全下架和发现候选：上游新增组只创建 `enabled=false` 的候选，
  disabled 行不会自动复活；管理后台新建档次也默认停用，登记唯一 channel 后才能启用。数据库迁移
  另加“启用档必须有渠道、每租户最多一个启用默认档、启用 newapi_group 唯一”等数据库可表达的
  约束/索引；活动模型仍引用档次/渠道时，后台禁止移除、停用或删除该归属。
- migration 为 `20260903090000_reconcile_catalog_tier_topology`：按真实启用 ChannelGroup 全量清洗
  `CatalogModel.upstream_map`，不特殊处理某个档次；清洗后无路由的启用模型仅软下架；
  `CatalogPrice` 历史一行不删；精确修复旧系统图片 token 造成的 8 条零成本 `pool` shadow 记录；
  同时移除 `newapi_tokens`、`usage_records`、`seedance_video_tasks` 三个 tier 列的 DB `pool` 默认值。
- 对生产 PostgreSQL 的只读预演结果：将移除 10 个错误映射，其中包括 9 个已删除的 `pool` 映射和
  `kimi-k3` 错挂 `gpt特惠分组/ch10`；`gpt-5.3-codex-spark`、`gpt-5.5-pro` 因清洗后无路由会软下架；
  8 条目标图片 shadow 记录全部满足窄修复条件。现有 5 个有效档次的坏默认/空渠道/重复
  newapi_group/重复 channel 计数均为 0，能通过新约束。
- 本地验证：Prisma validate、typecheck、生产构建通过；lint 0 error(91 个既有 warning)；完整非
  smoke 测试 `267 files / 3173 passed / 1 skipped`。构建时本机未开 `127.0.0.1:3000` 隧道，
  models/pricing 的预期降级日志不属于回归。代码提交为 `c91afcc`，已 push `origin/dev`，并按规则
  fast-forward 到 `origin/prod`；发布过程中发现 `origin/main` 已前进到 `a79d6ba`，该批新上游提交未
  混入本次已验证版本，后续仍须先出上游报告再单独执行 `main -> dev`。
- 2026-09-03 生产发布：发布前 `.env` 备份为
  `/opt/silkroadai-portal/.env.bak.20260903-144638`（0600），PostgreSQL 备份为
  `/opt/backups/silkroadai-portal/portal-20260903-064638.sql.gz`（0600，`gzip -t` 通过）；先构建新镜像
  再切换 Portal。migration `20260903090000_reconcile_catalog_tier_topology` 成功，数据库共 70 条
  migration、0 pending/rolled back；10 个错误映射清零、8 条目标 shadow 记录改为 `图片模型`，三个
  tier 列的 `pool` 默认值均已移除，启用模型无路由/活动 Key 悬空档次/启用空渠道档次计数均为 0。
- 发布验收：Portal 容器 restart count 0、PostgreSQL healthy、Portal→new-api 200；Nginx 配置与服务
  正常；主站 apex/`www` 登录页 origin/public 均 200，API 假 Key 401、`/login` 404、主站
  `/image-adapter/*` 404，两类 CORS 204，Google/GitHub OAuth start 302；真实活动客户 Key 的公网
  `/v1/models` 返回 200 并列出 7 个模型，公开 `/pricing` 不再出现“低价号池”。本次只做不计费的模型
  列表验证，未发起真实图片生成或支付；Portal 部署后日志无 error/fatal，API access log 已验证不记录
  query string。

## 生产模型真实 Smoke（2026-09-04）

- 完整证据与逐模型结果见 [`docs/MODEL-SMOKE-2026-09-04.md`](docs/MODEL-SMOKE-2026-09-04.md)。本轮
  只发生产测试请求，没有修改代码、new-api 源码、渠道或价格。生产换算为 `500000 quota = ¥1`
  （`USD_TO_CNY_RATE=1`）；共 18 条唯一消费日志、18 个唯一 Request ID，总测试费 ¥5.026212，未发现
  同一 Request ID 重复记账。
- 可用：`kimi-k3`；GPT 基础型号 `gpt-5.4/5.5/5.6-sol/5.6-terra`；`codex-auto-review`；图片
  `gpt-image-2-{1k,2k,4k}`、`gpt-image-2-cf`、`grok-imagine-image`。三个固定图片 SKU 实测尺寸与
  ¥1/¥1.5/¥2 逐项一致，`gpt-image-2-cf` 单请求只写一条 ¥0.12 日志。
- 不可用/必须先处理：两个 `*-openai-compact` 在 channel 5/6 均 503，却仍出现在 `/v1/models`；
  CCMax 用真实 Claude Code 2.1.260 仍因 channel 9 `no available accounts` 失败；`Nano Banana 2`
  两次 300s 上游超时后 503；`Nano Banana Pro` HTTP 200 但 `data=[]`、仍扣 ¥0.12。
- 客户端断开不等于服务端取消：特惠 `gpt-5.6-sol` 在测试客户端 120s 超时后于 208s 完成并计费；一次
  已启动的 `Nano Banana Pro` 在测试脚本被中断后也继续完成计费。今后的收费 smoke 禁止在超时后自动
  进入下一个模型，必须先按 Request ID 等到服务端终态。

## 上游同步 2026-09-08（dev 集成，尚未发布）

- main 已 fast-forward 到 `1c94f20`（#391–#448，58 提交）；合并前先输出 `docs/UPSTREAM-SYNC-2026-09-08.md`，其中含逐提交行为与三方冲突审计。
- 保留 LLmRoute 固定 SKU 计费/尺寸、动态拓扑、持久 token 与 UI；接入上游图片兼容、视频终态/轮询、Enterprise 日志与权限等。Compose 不采用上游固定网段；Nginx 增加 MiniMax/Seedream 内部路径公网隔离。
- Batch 实现保留但默认关闭（`PORTAL_BATCH_ENABLED=false`）：上游 worker 有收费调用与结果落库间崩溃重放风险，且 auth_header 明文保存；完成收费安全恢复与凭据保护后才能另行启用。新渠道未配置或验收。
- PostgreSQL 16 隔离库从合法合并前拓扑的 70 migration 升至 76，全成功且 schema 无差异；历史空库种子存在启用空渠道，原 topology migration 会拒绝，预演仅在隔离库准备合法 fixture，未改历史 migration。
- CI、类型、lint 0 error、构建通过；完整测试另有既有模型列表联机 smoke 失败，本机 3000 返回 HTML，不能当真实 new-api 验收。prod 保持 `02cbf26`，本轮未推进 prod、未登录 VPS 部署。具体最终计数和 SHA 见同步报告。

## 上游同步 2026-09-09（dev 集成，暂停发布）

- 已先输出 `docs/UPSTREAM-SYNC-2026-09-09.md`，再将 `main@fd6b2cd` 的 #449–#451 合入 dev；main 与 origin/main、upstream/main 相同。operator 明确「先不上线」，本轮没有登录 VPS 或部署。
- #449 将 Seedance 2.5/1080p 基准改为 ¥77/¥46（每百万 token）；#450 将国内 480p 默认上游名改为 `doubao-seedance-2-5-260628`；#451 新增独立 Image 2.5 适配器和五档 quality 回显。没有新 migration/env/依赖。
- 唯一文本冲突在公共图片代理：保留 LLmRoute 固定 SKU 原名、固定尺寸、计费、扇出及禁流逻辑，接入上游 2.5 echo 七处修改。上游新增回归原样保留，另补 20 个请求/结算/超时/middleware 场景。
- Nginx 增加 `/image-adapter25/` 公网 404，本机隔离验证通过；新 provider 未配置、未做收费真机验收。上轮 Batch 默认关闭、6 条待发布 migration 和生产单 Portal 规则继续保持。
- 定向 574 passed；完整测试 3656 passed / 1 skipped / 1 failed，仅原有模型列表 smoke 因本机 3000 返回 HTML 而失败。类型、lint（0 error / 93 warnings）、生产构建通过；详细审计、格式检查和最终 SHA 见本轮报告。prod 保持 `02cbf26`。

## 发布准备 2026-09-09（联机检查已恢复，仍暂停上线）

- 在 `dev@9f9036b` 基础上给 Image 2.5 两个内部入口增加 `PORTAL_IMAGE_ADAPTER25_ENABLED`，仅显式 `true` 才启用；默认关闭时在读 body/调用供应商之前返回中性 503。Batch 继续关闭。实际 `.env` 未改，上游适配器实现与原回归测试未改。
- 给原 new-api smoke 增加无凭据 `/api/status` 结构前置检查，保留三项原测试的名称、调用和断言。先拒绝 HBuilderX 的 HTML；operator 恢复 SSH 后，明确以 `http://127.0.0.1:3000` 完成真实 GET 状态/模型列表鉴权，未执行收费请求或生产写操作。
- 完整测试 287 files / 3680 passed / 1 既有 skipped；typecheck、生产构建通过，lint 0 error / 93 个既有 warnings。新增 10 项入口开关与 13 项目标检查测试。
- 新 Image 2.5 的多图计费、WebP、远程图片下载、body 超时与 mask 限制仍待修复，不能因为默认关闭就宣称已验收。后续上线仍需备份、6 条 migration、Nginx 内部路径隔离与生产检查。
- operator 的暂停部署指令仍有效，prod 保持 `02cbf26`；详细证据与后续步骤见 `docs/RELEASE-READINESS-2026-09-09.md`。

## 生产发布 2026-09-09（已上线）

- operator 重新明确安排上线后，`dev@d3c60d3` fast-forward 到 prod 并在 VPS 发布；运行镜像为 `sha256:04126eede7e98d51848700b95a9242170583d2f48efb384e4c51efdf2f9572e5`。北京时间 15:33 切换，本机探测约 6 秒短暂不可用后恢复，Portal restart count 0。后续文档提交不重建镜像。
- 六条增量 migration 全部成功，生产共 76 applied / 0 unfinished / 0 rolled back、checksum 均一致；Nginx 四类内部适配器路径在主站/www/API 源站及公网均 404。PostgreSQL/new-api/MySQL 容器与启动时间未变。
- 备份：`.env.bak.20260909-072006`、`/opt/backups/silkroadai-portal/portal-20260909-072006.sql.gz`（0600、gzip 通过）及 release 目录中的 Nginx 归档；保留旧镜像 `silkroadai-portal-portal:rollback-20260909-072006`，回滚代码为 `02cbf26`。
- 服务器存在 24 份 `.env.bak.*`，现有 `.dockerignore` 无法覆盖它们；本次通过 Git 归档的干净目录构建，排除全部 `.env*`，公开 build args 仍取生产 Compose。镜像检查确认没有 `.env*` 文件；以后构建须继续避免把生产备份带入上下文。
- 50 项源站/公网检查通过；真实管理员客户 Key `/v1/models` 200（本档 4 模型），12/12 用户非 JWT 持久 token 鉴权通过；动态拓扑不变量全为 0，三档图片价格仍 ¥1/¥1.5/¥2，Portal 启动后日志无 error。生产两个功能开关显式为 false，Image 2.5/Batch 均验证返回 503。
- 没有收费生成、支付或真实浏览器 OAuth 登录；Python-urllib 默认客户端仍会遇到 Cloudflare 403/1010，相关策略未改。Gemini CORS 仅验收无 Cookie 的 `x-goog-api-key` 模式，不扩大为任意凭据模式。详见 `docs/DEPLOY-2026-09-09.md`。

## Cloudflare API 客户端兼容 2026-09-09

- 发布后经 operator 明确批准，启用 Configuration Rule `LLmRoute API - Disable Browser Integrity Check`
  （`d3b136c9eda64005baf0a43257a793b1`）：仅 `api.llmroute.club` 的 `/v1/`、`/v1beta/` 路径前缀
  设置 `bic: false`，全局 BIC 与其他安全设置未改。默认 urllib 真实 Key 模型列表 200、假 Key 401，
  CORS 204、主站原 BIC 与 API 路径隔离等 16 项检查通过，没有重建应用。
- 官方 SDK 默认 UA 随后确认被 `Manage AI bots`（Rule `7bd01eeccb6b420fa0be30264603a5cb`）拦截，
  实际属于 `http_request_sbfm`。单规则例外预校验被拒绝；operator 要求继续处理后，于 21:23 启用
  `LLmRoute API - Skip SBFM bot checks`（Rule `5804effbe8504e7386f78e6715d4bccb`，ruleset
  `c66d62c0ae7541caa27328d72174649c`），与 BIC 相同 host/path 范围，只跳过 SBFM 阶段并开启匹配日志。
  该范围会跳过整个 SBFM 阶段的现有及未来规则，未跳过 WAF、限流、DDoS；Free Bot Fight Mode 不可
  据此跳过，主站及原有其他 ruleset 版本未改，也未升级套餐或新增自定义限流。
- OpenAI Python SDK 3.10.0 默认头真实管理员客户 Key 模型列表 200（4 模型）；OpenAI/Anthropic
  默认 SDK 的假 Key GET/POST 401，六项 SDK 鉴权检查与 16 项服务器边界检查通过。没有收费生成/SSE
  验收；临时 WAF 管理 Token 已于 21:27 主动撤销，API verify 401 且本机凭据已清理。
- Claude 桌面客户端的渠道限制仍独立待办：21:24 只读复核六条渠道，只有 channel 9 `CCMax稳定满血`
  提供 Claude，现有上游报错要求 Claude Code；需通用客户端权限或兼容渠道后再验收，没有改渠道或伪装
  客户端。证据、权限边界及逐条回滚见 `docs/CLOUDFLARE-API-COMPAT-2026-09-09.md`。

## CCMax 渠道替换 2026-09-10

- new-api 原渠道 9 已不存在；operator 创建同名同分组的渠道 14 后，Portal 登记曾为 `[9,14]`，但
  10 个启用 Claude 模型仍引用 9，因而移除 9 被 `tier_in_use_by_enabled_models` 正常拦截。
- 北京时间 12:14 已在备份后通过现有 Portal 管理 API 迁移这 10 个模型的渠道引用 `9 → 14`，再将
  `ccmax稳定满血` 登记收敛为 `[14]`；逐项回读及原后台校验通过。旧引用为 0，默认导入预览无错误，
  管理员现有 CCMax Key 公网模型列表 200（11 模型）。原 5 条价格历史和该档 2 条凭据记录的摘要未变。
- 备份在 `/opt/backups/silkroadai-portal/channel-replacement-20260910-041150/`（0700，数据库 gzip
  0600 且完整）；未修改 new-api、未新增目录模型/价格、未部署应用或收费推理。渠道 13 仍属 default，
  未纳入这次登记；供应商账号池/客户端限制仍需另外验收。见 `docs/CHANNEL-REPLACEMENT-2026-09-10.md`。

## 渠道替换操作改进 2026-09-10（dev，未发布）

- 后台新增「替换渠道」：选择旧/新渠道，预览模型覆盖和影响，再一次迁移模型引用及档次登记。
  保留原有拓扑保护、价格历史和客户 Key；已下架模型也迁移。新-api 仅只读元数据，不修改源码。
- 新接口必须 superadmin；按所选档次租户读取，执行前重核预览指纹，Prisma Serializable 事务
  整体更新；配置过期或并发写冲突要求重新预览。错误提示在编辑弹窗中显示中文及受影响模型。
- 导入预览区分新增模型、映射变化、保留价格；仅有映射变化也可确认。缺失登记渠道保持可见，
  可取消选择；选择改变后需重新预览，所选渠道读取失败时不执行部分写入。
- 完整测试 288 files / 3706 passed / 1 既有 skipped，类型与生产构建通过；本地 Chrome 模拟接口
  验证桌面、375px 窄屏、深色主题及异常流程。无 migration/env/依赖/服务器配置改动，未部署。
  详见 `docs/CHANNEL-REPLACEMENT-UX-2026-09-10.md`。

## 上游同步 2026-09-11（dev 集成，未发布）

- 已先输出 `docs/UPSTREAM-SYNC-2026-09-11.md`，再把 `main@8e9b60c` 的 #452–#458 合入 dev，
  合并提交 `f8acb3a` 已推送 origin/dev。
  main 与 origin/main、upstream/main 相同；prod 保持 `65a99e5`，本轮没有部署。
- 唯一冲突为公共 docs 路由，保留 LLmRoute 共享正文与固定 SKU；2.5 未开放，不套用上游已售
  档次、token 价格与官方能力声明。Image 2.5 / Batch 继续默认关闭；没有 migration 或新依赖。
- 接入图片非法 quality 拒绝、视频额外字段透传、错误细节、后台日志翻页与素材前缀大小写兼容。
  视频提交采用平台任务号；补强任务映射事务查重/创建、失败恢复句柄和临时查询失败处理，
  不重发已受理的 POST。旧 ENTERPRISE_VOLC_REQUIRE_ARK 不再生效，VENDOR_WAIT_MS 仅素材仍读取。
- 上游新增/调整的 19 个测试调用保持原样，另补 20 项故障/接口边界回归；原问题已做旧代码
  负向对照。最终 CI 289 files / 3733 passed / 1 既有 skipped，类型、lint 0 error / 93 warnings、
  构建通过。首次完整测试因本机 SSH 隧道未恢复而未过；北京时间 2026-09-11 10:26 补验已通过。
- operator 恢复 `127.0.0.1:3000` SSH 隧道后，无凭据状态预检及原 smoke 3/3 通过；完整测试
  290 files / 3736 passed / 1 既有 skipped。只读取 new-api 状态与管理员模型目录，不含收费调用、
  token 轮换或生产配置写入；不代表客户 Key 推理、SDK、支付及供应商真机验收。应用代码未变，
  仅更新验收文档并推送 dev；prod 仍为 `65a99e5`，未部署。
- 本机 PostgreSQL 18 隔离库另验证并发唯一键、回滚和新进程读取，已清理；这不是生产 PostgreSQL
  16 验收。收费 provider/SDK 未实测、未配置；恢复号在未来回滚时需要保留解码兼容。

## 生产发布 2026-09-11（已上线）

- operator 明确安排后，将 `dev@e69f225` fast-forward 到 prod 并从 VPS prod 发布；北京时间
  10:54:05–10:54:18 切换完成，本机探测约 6 秒短暂中断后恢复。镜像 ID 为
  `sha256:1d607b258ab6826d8fafadcc6b6ac6e241650bec7ed79eed09103a3332cfafe1`；后续记录提交不重建镜像。
- 包含渠道替换预览及上游 #452–#458。无新增 migration、依赖或服务器配置变化；76 条 migration
  checksum 全部匹配，无 pending/unfinished/rolled back。生产 `.env`、Nginx、Cloudflare 未改，
  Image 2.5 / Batch 继续关闭。使用排除 `.env*` 的 Git 归档构建，UID/迁移文件可读检查通过。
- 备份 `.env.bak.20260911-024813`、`/opt/backups/silkroadai-portal/portal-20260911-024813.sql.gz`
  均为 0600，数据库 gzip 完整；回滚镜像 `silkroadai-portal-portal:rollback-20260911-024813`，
  回滚 Git 为 `65a99e5`，旧应用为 `d3c60d3`。详细证据见 `docs/DEPLOY-2026-09-11.md`。
- 50 项网络检查、12/12 持久用户 token、真实客户 Key 公网模型列表（4 模型）、默认 urllib
  模型列表均通过；动态拓扑异常为 0，固定图片价仍 ¥1/¥1.5/¥2。Portal restart count 0，日志
  无 error/fatal/failed；PostgreSQL/new-api/MySQL 的容器与启动时间不变。
- 替换接口生产 GET 与 dryRun 已验收，错误目标正确列出 10 模型并禁止确认，预览前后四类
  配置表摘要相同。已有 CCMax `[14]`、10 模型引用不变，未重复 9→14 迁移或执行实际替换。
  没有收费推理、支付或真实浏览器 OAuth 登录；视频供应商未启用，恢复任务号回滚约束仍有效。

## new-api 目录同步 2026-09-11（17:25 已发布）

- 模型与渠道分组页面统一为「同步 new-api → 预览 → 选择确认」，新增 `/api/admin/newapi-sync`。
  新流程只读 new-api；确认后在 Portal 的 Serializable 事务内同步档次、模型映射与价格版本，
  不写 new-api 计费/渠道/Key。签名绑定租户和双端状态，有效期 10 分钟，写入前再次检查过期。
- 新档次/模型默认停用，启用/上架额外选择；已有价格差异默认不选，价格历史和成本保留。
  明确缺失、归属歧义、缺模型替换只提示，不猜测。固定图片 SKU 和未来生效价不自动覆盖。
- 新取价读取全局 ModelRatio/CompletionRatio/ModelPrice 与真实 GroupRatio，不能再从渠道旧字段
  认定缺价。旧 import API 保留兼容，页面已改走新同步。手动新建 key 可省略并自动生成，
  与后台发现候选共用生成器；已有中文 key 不改名，错误按字段展示。
- 完整测试 298 files / 3890 passed / 1 既有 skipped；typecheck、生产构建通过，lint 0 error /
  93 个既有 warning；桌面/手机模拟数据浏览器交互通过。只读线上预演可补 30 项价格、保留 5 项，
  开发阶段未执行同步生产写入或收费请求。详见 `docs/NEWAPI-CATALOG-SYNC-2026-09-11.md`。
- operator 明确「上线！」后，`dev@c1d9501` fast-forward 到 prod，于北京时间 17:25 发布。
  镜像为 `sha256:9d61a61fcec28b1cfe6bdaf2fcc3f32cdb844aacbb91a32a7bddc053d7177d07`，后续文档
  提交不重建镜像；main 未改。无 migration/env/依赖/部署配置变化，76 条 migration checksum 均一致。
- 切换前使用同镜像及真实 PostgreSQL 16 隔离库完成 24 项写入验收：30 项补价全成功、第二笔
  INSERT 故意失败时已写入的第一笔也回滚、跨租户与重放 409、原价/成本/启用状态均保留。
  隔离库、容器和含密临时 env 已清理，生产目录未写入。
- 备份与发布证据位于 `/opt/backups/silkroadai-portal/releases/sync-20260911-091532/`，
  `.env.bak.sync-20260911-091532` 与数据库备份均 0600；回滚镜像标签为
  `silkroadai-portal-portal:rollback-sync-20260911-091532`，旧应用为 `e69f225`。
- 生产同步预览 200、默认 30 项补价、保留 5 项价格；没有执行真实同步确认或收费请求。
  发布前后目录三表及客户 Key 表摘要一致，12/12 持久 token 与真实 Key 公网模型列表通过。
  50 项源站/公网和 45 项只读业务检查通过；约 7 秒短暂中断，Portal restart count 0、日志无 error，
  依赖容器未重启。完整发布记录见
  `docs/DEPLOY-CATALOG-SYNC-2026-09-11.md`。

## Portal 定价发布 2026-09-12（dev，未部署）

- operator 批准开发后，在 `dev` 实现“预览全部影响 → 持久发布任务 → new-api 运行值和 MySQL 保存值双重核验 → 全部目录行事务生效”。实际扣费仍由 new-api 执行，没有修改其源码或真实价格；生产应用仍为 `c1d9501`，本轮未推进 prod 或部署。
- 每次选项 PUT 前独立持久化 `in_flight` journal，明确成功响应后才确认。未决请求不能仅凭 GET/数据库回读自动补写或取消，须核实旧执行者和旧请求终态并记录人工处理；失败不能显示“已生效”。恢复、并发及任意目录插入失败的回滚有实际数据库验证。
- 全实例共享同名模型价格，预览列出全部受影响档次；全局协调锁覆盖目录、模型、档次、渠道替换及客户倍率保存/停用。SDK 目录使用共享版本刷新。固定图片 SKU、特殊计费规则、未来价格、缺失持久核验或正价换算为零均拒绝通用发布。
- 新 migration `20260912040000_add_pricing_publications` 增加任务/协调器/journal 三表，无历史数据删除；目录写入口要求先迁移。新增只读 MySQL Prisma client、`@prisma/adapter-mariadb@7.4.1`、可选 `NEWAPI_PRICING_DATABASE_URL` 与 `NEWAPI_PRICING_RSA_PUBLIC_KEY_FILE`；只读 schema 禁止 migrate/db push。生产专用 SELECT 账号和可信 TLS/固定 RSA 公钥尚未配置。
- 界面区分“从 new-api 更新目录”与“发布价格到 new-api”；旧直接保存/resync 返回 409 要求预览。两项倍率 PUT 仍不原子，可能短暂混价；外部后台不受 Portal 锁约束，发布期间须单一改价入口。回滚旧镜像前须处理活动任务和未决写入，不能用旧全表快照覆盖配置。
- 完整测试 `304 files / 4049 passed / 1 既有 skipped`（含真实只读模型列表 smoke）；typecheck、生产构建和两份 Prisma schema validate 通过，lint `0 error / 93 既有 warnings`。真实 PG 16.15/MySQL 8.4.11 的 10 项隔离测试通过，含 SIGKILL；HTTP 为模拟 new-api、未回放完整历史 migration，不等同于生产验收。UI 已做 SSR/契约测试，未做本轮真实浏览器视觉验收。
- 详细实施/上线前置项见 `docs/PRICING-PUBLISH-2026-09-12.md`、`docs/PRICING-PUBLISH-DB-VERIFICATION-2026-09-12.md`、`docs/PRICING-PUBLISH-UNCERTAIN-WRITES.md` 及当前运维手册。实际 `.env`、IDE 配置和用户已有需求文档保留未提交。

## 定价发布 2026-09-12（12:58 已上线）

- operator 明确批准生产配置、迁移上线与只读验收后，发布 `prod@becf7f5`（`7375300` 加 rc.23 窄兼容修正）；运行镜像 `sha256:2ed8a61106fdb59b05bd5b6c1e5c3c96e19917f4fbc1d77a5df5a46dbc794015`，标签 `release-becf7f5`。北京时间 12:57:53–12:58:08 切换，首次失败至恢复约 9 秒，restart count 0，日志无 error/fatal/failed；三个依赖容器未重启。
- 实际 rc.23 revision `0ab0202` 未实现 ImageResolutionPrice/定时折扣两个可选项，现只容许它们完全缺失，显式非法值仍拒绝；接受实际普通 `ratio` 枚举。核心四项双读保持严格。修正后完整测试 4063 passed / 1 skipped、类型/构建/格式通过、lint 0 error；真实候选 Linux Node 22.23.2 镜像+生产备份克隆验收 13/13。
- 生产 MySQL 新增 `portal_pricing_ro@172.18.%`，仅 SELECT `new_api.options`；`.env` 只追加专用只读 URL/固定 RSA 公钥路径，原配置不变。使用既有可信私有 Docker 网络，无新增公开端口；固定 RSA 仅保护鉴权，查询不是 TLS。公开信任材料只读挂载，实际 uid 1001 读取成功。没有修改 new-api 源码、价格或重启数据库。
- 新增三表 migration 成功：77 applied、0 unfinished/rolled back、全部 checksum 匹配。生产 Kimi 只读预览通过，jobs/writes=0、active_job_id 为空；29 模型/35 价格/6 档次/20 Key 的内容摘要不变，12/12 持久 token 与管理员现有 Key 两种 UA 公网模型列表通过，固定图片价和动态拓扑不变量正常。
- 四个 GPT 主型号已有 `tiered_expr`，通用普通改价入口会阻止覆盖。真实改价仍未执行，须明确模型/档次/金额；外部入口互斥、两 PUT 短暂混价及未决请求恢复限制仍有效。
- 备份与证据：`/opt/backups/silkroadai-portal/releases/pricing-20260912-034121/`；`.env.bak.pricing-20260912-034121`，备份 0600/gzip 完整。回滚标签 `rollback-pricing-20260912-034121`，旧应用 `c1d9501`；回滚前须确认没有活动任务/未决写入，不恢复覆盖生产库。50 项网络检查首轮45通过/5本机超时，定向复查5/5通过，原结果保留。
- 详见 `docs/DEPLOY-PRICING-PUBLISH-2026-09-12.md`。首次预览版本不兼容、SSH/本机转发中断和阶梯计费候选被保护拦截均保留记录；没有将它们掩盖成一次成功。临时容器/库/含密文件已清理；没有收费推理、支付或真实浏览器 OAuth 登录。

## 定价入口修正 2026-09-12（16:19 已上线）

- operator 要求修好后再测试，已发布 `ad8594a`：后台定价每个档次统一“改价并发布”，删除首行重复发布入口，点击明确预选对应档次；历史保留，后端和阶梯计费保护未改。
- 完整测试 4063 passed / 1 skipped、类型/格式通过、lint 0 error；实际浏览器在合成数据隔离页验收两档预选、取消和中英文入口。生产新 JS 的公网 hash 与镜像一致；未做生产登录浏览器验收或真实改价。
- 镜像 `sha256:4247756c22789a47e8719ed2fe7b90819d8e4012b26db7ba7bb2e3d57c7aa3f6`，16:19:03–16:19:18 切换、恢复采样 9.426 秒，restart count 0。数据库77条migration正常，目录/价格/Key和new-api计费选项不变，发布jobs/writes为0，依赖未重启。备份和回滚见 `docs/DEPLOY-PRICING-PUBLISH-2026-09-12.md` 16:19节。

## 逐档定价历史整理 2026-09-12（16:50 已上线）

- operator 要求规整全部行操作，已发布 `d718acd`：每个活动档次固定对齐“改价并发布 / 历史”，历史在当前行下方按tier精确筛选，空记录提示，支持切换/收起且rowSpan/colSpan正确。退役档和纯退役模型保留只读历史，不恢复改价行。
- 完整测试4063 passed / 1 skipped、类型/格式通过、lint0 error；本地真实浏览器验证多档过滤、空历史、只读退役、切换收起及双语深浅色。镜像 `sha256:585d8123d1a71e5c98ff58459b0be3214dc243ddb959b3c6adaa86c4ffcd62c2`；公网新JS hash与镜像一致。无后端或实际价格变更。
- 16:50:33–16:50:48切换，恢复采样9.427秒，restart count0、依赖未重启；77条migration与目录/价格/Key/计费选项保持不变，jobs/writes为0。备份 `/opt/backups/silkroadai-portal/releases/pricing-history-20260912-083750/`，旧应用`ad8594a`；详情见`docs/DEPLOY-PRICING-PUBLISH-2026-09-12.md` 16:50节。

## 目录结构

```
silkroadai/
├── prisma/
│   ├── schema.prisma            ← 数据库 schema(本项目最重要的文件之一)
│   └── migrations/              ← 自动生成的 SQL migration
├── src/
│   ├── app/
│   │   ├── api/                 ← API route handlers
│   │   │   ├── auth/            ← 注册/登录/找回密码(W2)
│   │   │   ├── user/            ← 客户用户信息
│   │   │   ├── orders/          ← 充值订单(从 Sub2ApiPay 继承,几乎不动)
│   │   │   ├── easy-pay/notify/ ← 易支付 callback(几乎不动)
│   │   │   └── admin/           ← 管理员后台 API
│   │   ├── pay/                 ← 支付页面 UI(继承,几乎不动)
│   │   ├── portal/              ← 客户后台 UI(W3 新增)
│   │   └── (auth)/              ← 登录/注册页面 UI(W2 新增)
│   ├── lib/
│   │   ├── litellm/             ← ⭐ LiteLLM client(原 sub2api/)
│   │   │   ├── client.ts        ← 12 个 Admin API 函数封装
│   │   │   └── types.ts
│   │   ├── auth/                ← JWT + session(W1 D4-5 新增)
│   │   ├── easy-pay/            ← 易支付 SDK(继承,不动)
│   │   ├── payment/             ← 支付提供方注册器(继承,不动)
│   │   ├── order/
│   │   │   └── service.ts       ← ⭐ 订单状态机(W2 大改:把 Sub2API 充值改成 LiteLLM update_budget)
│   │   ├── admin-auth.ts        ← 管理员鉴权(W1 D4 改)
│   │   └── prisma.ts            ← Prisma client singleton
│   └── components/              ← React 组件
├── docker-compose.yml           ← 生产部署(VPS 上跑)
├── docker-compose.dev.yml       ← 本地开发
├── .env.example                 ← 环境变量模板
└── _bootstrap/                  ← Codex 别动这个目录,这是辅助资源
```

---

## 当前进度(实时更新)

⚠️ **每次 commit 时,如果完成了 WEEK1-CHECKLIST 或 WEEK2-CHECKLIST 里的某天,请更新这个区域**

### W1(LiteLLM 路线,已归档)

- [x] D1 — 项目重命名 + dev server 跑起来 ✅
- [x] D2 — Prisma schema 完成(User / LiteLLMKey / RechargeLog 三张新表)✅
- [x] D3 — LiteLLM client 烟雾测试通过 ✅
- [x] D4-5 — 替换 admin-auth + user/route 的 Sub2API 老调用 ✅ (R3 决策:订阅 stub,UI 留壳)
- [x] D6-7 — 注册接口端到端跑通 ✅ (W1 完成 🎉)

### W2(B3 路线 — new-api 切换,已合并)

- [x] D1-D2 — VPS 部署 new-api + 配置上游渠道 ✅ (在 VPS 上完成)
- [x] D3 — \_bootstrap 切到 B3 包 + 新分支 `feat/b3-newapi-switch` ✅
- [x] D4 — Prisma schema 切到 new-api 集成 ✅ (LiteLLMKey → NewApiToken)
- [x] D5 — `src/lib/newapi/client.ts` + 烟雾测试通过(117 模型) ✅
- [x] D6 — 注册接口切 new-api,端到端跑通(deepseek-v4-flash 真实调用) ✅
- [x] D7 — README + AGENTS.md 更新 + push + PR ✅
- [x] **W2 PR #1 merged at `6c4b422`(2026-05-02)** 🎉

### W3(Auth 完善 + LiteLLM 关停)

- [x] D1 — VPS 收尾(2026-05-02):LiteLLM 容器停 + Caddy `api.silkroadai.io` 切到 new-api `:3000` + 3 个渠道配齐(SiliconFlow OpenAI / sub2api-Codex Anthropic / sub2api-openai OpenAI)+ 117 模型可调 ✅
- [x] D2 — portal e2e 验证 ✅(2026-05-03,见 `docs/W3-D2-VERIFICATION.md`)— 注册 → sk-xxx → 三格式真实模型调用 → 用量回查全链路 200
- [x] D2.5 — SiliconFlow 短名 model_mapping 修复 ✅(2026-05-03,见 `scripts/rebuild-channel-model-mapping.ts` + gotcha #15 修复段)
- [x] D3 — login 端点上线 ✅(2026-05-03,见 `docs/W3-D3-LOGIN-VERIFICATION.md`)— `POST /api/auth/login` cookie session(JWT httpOnly SameSite=Lax 7d)+ apiKey 在 response,timing 防御 + banned 拒绝;6/6 单测 + 4 e2e 状态码全对 + cookie 反解 + apiKey 真打 ai.silkroadai.io 200
- [x] D4 — forgot password + reset password ✅(2026-05-03,见 `docs/W3-D4-FORGOT-PASSWORD-VERIFICATION.md`)— `POST /api/auth/{forgot,reset}-password` + 独立 `PasswordResetToken` 表 + 邮件基础设施 `src/lib/email/*` + JWT `session_token_version` 踢登机制 + `/reset-password` UI 页;14 单测 + 6 jwt 单测 + 7 真实 e2e PASS;SMTP 凭据 F1 已修(SMTP_HOST 配错成个人 QQ 邮箱,改成 `smtp.exmail.qq.com` + verify=true + 真实送达 1226627765@qq.com 收到)
- [x] D5 — register 邮箱验证(soft-block)✅(2026-05-03,见 `docs/W3-D5-EMAIL-VERIFICATION-VERIFICATION.md`)— `POST /api/auth/{verify-email,resend-verification}` + 独立 `EmailVerificationToken` 表 + register 注册时异步发邮件 + `/verify-email?token=` UI 页(自动 POST + StrictMode 防双消)+ User 加 `email_verified_at` 时间戳;同 migration 一并 drop W1 sub2apipay 4 个 stale 字段 + backfill 已有 user 视为已验证;21 新单测 + 6 真实 e2e 步骤 PASS;login 未改,**敏感操作 enforcement 留 W4 客户后台**
- [x] D6 — Google OAuth(OIDC)✅(2026-05-02,见 `docs/W3-D6-GOOGLE-OAUTH-VERIFICATION.md`)— `GET /api/auth/oauth/google/{start,callback}` + 新表 `oauth_accounts(provider, provider_account_id)` unique + `User.password_hash` 改 nullable;DIY with `jose`(零新依赖,不引 `openid-client`);state CSRF + S256 PKCE 双 cookie;5-branch email 冲突策略(login / link-verified / bootstrap-unverified / fresh-signup-with-provision-rollback / sub-conflict);15 单测 PASS,348 全套 PASS;**2026-08-03 新生产环境真实浏览器登录与 new-api 开户已通过**
- [x] D7 — GitHub OAuth(原生 OAuth2)✅(2026-05-02,见 `docs/W3-D7-GITHUB-OAUTH-VERIFICATION.md`)— `GET /api/auth/oauth/github/{start,callback}` 复用 D6 的 `oauth_accounts` 表(`provider='github'`);**纯 fetch 实现,零新依赖**(没 id_token / 没 PKCE);state CSRF cookie 单守门;email 走 `/user/emails` 挑 `primary && verified`,无则拒;5-branch 冲突逻辑抽出共用 helper `src/lib/auth/oauth/account-link.ts`,GitHub callback 调用之,**Google callback 暂未改造**(D7 brief 不动 google,F1 sweep 留 W4-W5);39 新单测 + 全套 389/390 PASS / **0 fail**;**2026-08-03 新生产环境真实浏览器登录与 new-api 开户已通过**

### W4-1(充值流改造 — portal-internal /pay + new-api add_quota)

- [x] D1 — `executeRecharge` 切 new-api `applyTopup` ✅(2026-05-03)— 删 W1 LiteLLM `createAndRedeem` stub(W3 D6 起会 throw deprecation,导致每个支付成功的 order 都 PAID→FAILED);CAS lock(PAID/FAILED → RECHARGING → COMPLETED)做主 idempotency,RechargeLog `findFirst` by `(order_id, source='payment')` 做二级 dedup(防"上轮 add_quota 成功但 status flip 前 crash");balance_before/after 用 `getUser(newapi_user_id).quota` 读,失败 fallback before+delta;9 新 `execute-recharge.test.ts` PASS
- [x] D2 — `createOrder` + `/api/orders` cookie auth + portal `/pay` `/login` 页 ✅(2026-05-03)— `createOrder` 切 `prisma.user.findUnique`(替 litellm shim getUser);新错误码 `AUTH_REQUIRED` 401 / `USER_NOT_FOUND` 404 / `USER_INACTIVE` 403(banned/disabled);`/api/orders` POST 改 cookie session(`getCurrentUser(req)`)删 `token` 字段;新 `/pay/page.tsx` server component 守门 + `/pay/pay-form.tsx` 5-tier(¥10/30/100/300/1000)+ custom amount + provider radio + window.location 跳网关;新 `/login/page.tsx` + `/login/login-form.tsx` 邮箱密码 + Google + GitHub 三选一(白名单 next 防 open-redirect);W1 1160 行 `/pay/page.tsx` 重命名 `page.legacy.tsx`(Next 自动忽略,留 reference);`src/app/page.tsx` forward 全 query(原仅 lang,影响 OAuth `?oauth_error=` 穿透);20 新单测(create-order auth 5 + /api/orders POST 6 + pay/login UI SSR smoke 9)
- [x] D3 — 集成测 + Google sweep + 易支付 sig alert ✅(2026-05-04,见 `docs/W4-1-RECHARGE-VERIFICATION.md`)— 5 集成测 `recharge-flow.test.ts`(happy / duplicate / defensive dedup / sig fail / applyTopup throw),用 `vi.hoisted()` + 内存 prisma mock + 真签名验证(`generateSign` 测试 pkey);Google callback refactored 改用共用 `linkOrCreateOAuthUser` helper(335→138 行,删 createUserFromGoogle + inline 5-branch),与 GitHub callback 走同一 code path,**D6 全套 15/15 仍 PASS 证明行为等价**;易支付 `verifyNotification` 失败现 `console.warn('[easy-pay/notify] signature verification failed', { instId, out_trade_no, pid, signPrefix })` + body `'success'`(silent ignore + ops 信号,W6 接 Sentry);全套 vitest **43 files / 423 PASS / 1 skip / 0 fail**;**2026-08-03 新生产环境 zpayz 支付宝真实充值、notify 与余额入账已通过**

### W4-2(客户后台 MVP — `(authenticated)` route group + Keys / Balance / Usage)

- [x] D4 — layout + Sidebar + Header + UnverifiedBanner + `/api/auth/logout` ✅(2026-05-04)— `src/app/(authenticated)/` route group 单点 auth 守门(layout 顶层 `getCurrentUser` null → `redirect /login?next=` 透传 path),共享 Header(logo + email + 退出)+ Sidebar(4 nav 高亮 + 充值 CTA)+ 主区(soft-block yellow banner 当 `email_verified=false`);`/dashboard /keys /balance /usage` 4 占位页(D5-D7 替换为实页);`POST /api/auth/logout` 单设备登出(清 cookie 不动 `session_token_version`,gotcha #16);15 新单测;W1 `/portal/*` 不存在,fresh build
- [x] D5 — `/keys` API key 管理页 + 3 endpoints ✅(2026-05-04)— `/api/portal/keys/{,[id],[id]/key}` 三 REST 端点(cookie auth + IDOR 401 防 enum);列表 / 创建(限 5)/ 撤销 / reveal-with-mask(10s auto-mask);创建走 3 步 new-api 流(createTokenForCustomer → list 反查 id → getTokenKey)+ Prisma create 双向回滚;撤销走 new-api delete + Prisma `status='disabled'` 软删(Order/RechargeLog FK refs 默认 RESTRICT 不能 hard delete);reveal **不调** new-api(Prisma 直读,gotcha #11+#13 警觉);token 永远 `unlimited_quota=true`(gotcha #12);27 新单测
- [x] D6 — `/balance` 页 + `getQuotaWithCache` 4 路径 + `executeRecharge` cache bust ✅(2026-05-04)— `src/lib/newapi/quota-cache.ts` helper:hit(60s 内)/ miss(refetch + write-back)/ live / fallback(new-api 短暂不可用 + 有 stale cache → 返 stale + `console.warn '[quota-cache] new-api unreachable'`)/ hard fail;`executeRecharge` 事务内加 4th op `prisma.user.update({...nullify newapi_quota_cache 三字段...})`,充值成功原子性 cache bust;UI 两张大卡(可用余额 / 累计消费)CNY 主显 + USD/raw quota 副 + `+ 充值` CTA + 充值流水表(zh-CN 本地化 + 友好类型 label + 8 字符 order id 截断)+ fallback yellow banner + error 红 alert(隐藏卡片);**Cache 字段实际命名**:`User.newapi_quota_cache` / `newapi_used_quota_cache` / `newapi_cached_at`(W2 D4 与其他 newapi\_ 列对齐,brief 假设的 NewApiToken 风格 `cached_remain_quota` 等不准);24 新单测
- [x] D7 — `/usage` 页 + `getCurrentUser` cache() dedup + `/reset-password` fired guard ✅(2026-05-04,见 `docs/W4-2-DASHBOARD-VERIFICATION.md`)— `/usage` 页 `?period=7d|30d|all` 默认 30d(parsePeriod 白名单防注入)+ 服务端聚合 by-model top 5 + 最近 50 条表格 + 空状态指 `/keys` CTA;`queryLogs` 加 `user_id?: number` 参数(修 W3 D2 F2 username filter 0-result bug),portal 业务路径全部用 user_id;`getCurrentUser` 包 React `cache()` 内层 `_resolveUserFromCookie(cookieValue)` keyed by 字符串,layout + nested page + 内层 helper 共享同 cookie → 1 verify + 1 DB read per request(structural test + 5 behavioral test);`/reset-password` form 加 `useRef(false)` fired 同步 guard(防 React 19 + 双击 race,镜像 W3 D5 verify-email-runner pattern);全套 vitest **54 files / 494 PASS / 1 skip / 0 fail**;**真实浏览器 5 步 smoke 待用户跑**

### W5(Ops Hardening + Legal + 易支付 QR)— 见对应 verification doc 系列

- [x] D1-D6 — Sentry / last_login_ip / DB backup cron / 法律页 / 易支付 QR display 等(旧环境记录见 `docs/W5-DEPLOY-RUNBOOK.md` + 各 PR;当前生产运维只看 `deploy/部署与运维手册.md`)

### W6(Client Polish + Retention Sprint — 5-day stack)

- [x] D1 — 首充 20% bonus ✅(2026-05-05,PR #17)— `executeRecharge` 加 interactive `prisma.$transaction` 包 CAS-claim + applyTopup + finalize:`tx.user.updateMany WHERE first_recharge_bonus_granted=false` 拿到 row lock + flip true,`applyTopup` 加 `extraBonusQuota` 参数(raw quota,不经汇率);失败回滚整个 tx,bonus claim 也回滚;`/pay` 加 yellow banner(仅 `granted=false` 时渲染);schema `User.first_recharge_bonus_granted Boolean default false` + `RechargeLog.bonus_quota_added BigInt? default 0`;20 新单测
- [x] D2 — 余额低提醒 + 阈值配置 ✅(2026-05-05,PR #18,见 `docs/W6-CLIENT-POLISH-VERIFICATION.md`)— `BalanceAlertScheduler`(1h 镜像 W4-2 Order timeout 模式)+ `sendBalanceAlertEmail` 复用 W3 D4 SMTP + W5 D4 Sentry + 5-state form on `/balance` + `POST /api/portal/balance-alert-threshold`(zod 0-1000 整数 + IDOR-safe);CAS-claim `WHERE last_sent IS NULL OR last_sent < now-24h` 防多实例双发;`executeRecharge` 事务尾加一行 `balance_alert_last_sent_at: null` 让充值后立即可重发提醒;26 新单测;**首次部署即触发 3 现有用户邮件**(spec 行为,F2)
- [x] D3 — 公开 /models 双级分组 ✅(2026-05-05,PR #19,见 verification doc)— `categorize.ts`(type × vendor 规则 + filter helpers,纯函数)+ `/models` server page(`revalidate=60` ISR)+ `ModelsBrowser` client(200ms debounce + useMemo)+ Footer/Sidebar 模型清单链接;OpenAI 厂商规则比 brief 略宽(F3)— 加上 dall-e/sora/whisper/tts/text-embedding;**正则 `(^|[\/-])` 字符类边界匹配 dall-e-3 失败**(F4)→ 重写 `startsWith`/`includes` 链;40 新单测;公网 200 + 379 模型 9 厂商
- [x] D4 — 多 key + 每 key 用量 ✅(2026-05-05,PR #20,见 verification doc)— `MAX_TOKENS_PER_USER 5→10` + `token-usage.ts` 60s row cache 镜像 W4-2 D6 4 路径;`queryLogs` 加 `token_id?` query param 转发(F5 best-effort,client 侧 post-filter 兜底);`/keys` server 并行 `Promise.all` per-token usage fetch + per-row try/catch;UI subline `累计 ¥X.XX · 最近调用 N 天前`(grey 11px,不抢主信息);alias 命名建议 placeholder `prod-openai / test-Codex / dev-mobile` + `env-purpose` 小提示;migration 含手工 `UPDATE ... SET 0 WHERE NULL` 后 `SET NOT NULL`;16 新单测
- [x] D5 — usage server-side aggregator + dashboard 真内容 + W6 收尾 ✅(2026-05-05,PR #21,见 `docs/W6-CLIENT-POLISH-VERIFICATION.md`)— `usage-aggregate.ts`(5min cache 4 路径 + paging 1-50 页 × 1000 行 = 50k hard-cap;F6/F7 已知)替代 W4-2 D7 客户端 200-cap aggregate(W3 D2 F3 长尾失真);新表 `usage_aggregate_cache(user_id, period)` PK 复合;period 支持 `7d / 30d / all / last_month`(自然月 UTC,Date.UTC(y,-1,1) 跨年 OK);`periodToTimeRange` 4 case 单测全 PASS;/dashboard 4 张真卡(当前余额 / 上月消费 / 累计调用 / Top 3 模型)+ 4 quick links 替代 W4-2 D5 占位;`Promise.allSettled` 4 并行 fetch + 单卡降级独立;tx 内 `applyTopup` HTTP 持有 DB 连接 ~10s 已知(F1);**W6 全周累积 = 67 files / 642 PASS / 1 skip / 0 fail**

### W7(Brand + Landing + Pricing + GPU + Launch Polish — 见各 PR)

- [x] PR-A..PR-O — brand identity / 落地页 / pricing / promo / SF 旗舰 / logo / 促销日期 等(PR #22..#43)
- [x] PR-P — 公开 /gpu 算力租赁页(2026-05-07,PR #44)— H100 / H200 / B300 三 SKU + 4 步流程 + 客户类型 + 询价 CTA
- [x] PR-Q — GPU 入口位置调整 + nav 简化(2026-05-07,PR #45)— GPU 租赁 outline 钮上 landing header,/gpu 页 nav 收敛单 CTA
- [x] PR-R — 4 项 launch 前 UX 改进(2026-05-09,PR #46)— (A)landing header 删 `登录` / (B)landing 删 in-page Trust prose row 由 global Footer 单点担纲 / (C)`/keys` 拆掉 PR-G 的 per-row `KeyHowtoPanel`,改成底部统一 `KeysSnippetsPanel`(`YOUR_API_KEY` placeholder + curl/Python/Node SDK tabs + 复制按钮 + base URL chips)/ (D)`/models` `/docs` `/gpu` 公开页 hero 上方加 `← 返回首页`;**deploy 实测发现 AGENTS.md 写的 `CI 触发自动部署` 不准 — 实际无 deploy step,必须手动 SSH 上 VPS**(本次顺手修)

### W8(launch 后第 2 周 — 维护 + 客户支援)

- [x] D1 — `/docs` 加 OpenAI Codex 集成教程上线 ✅(2026-05-21,PR #63 merge `4d2afc0` + PR #64 merge `178abbc`)— 客户场景:用 Codex(CLI / VS Code / Cursor / Windsurf / JetBrains IDE 插件 / 桌面 app `codex app`)连 ai.silkroadai.io。三客户端共享 `~/.codex/config.toml`,核心是**自定义 `wire_api = "chat"` 的 provider** 旁路 Codex 内置 `openai` provider 默认 `wire_api = "responses"` 撞上 sub2api passthrough 非空 instructions 校验的问题(详见 gotcha #18 + 同日 task #8 / #11 完整诊断);IDE 插件强调**点 "Use API Key" 不点 "Sign in with ChatGPT"**(后者走 OpenAI OAuth 与 portal sk-xxx 不通)+ `~/.codex/auth.json` 凭据清理提示;单文件 `src/app/docs/page.tsx`,无 DB / 无 deps;VPS `/opt/silkroadai-portal` 手动 `git pull + docker compose --build portal` 部署;公网 `silkroadai.io/docs#codex-cli` 后验证 200,9 章节关键字 + 编号 01-09 + `wire_api` × 10 全到位
- [x] D1.5 — 新定价永久替换 ✅(2026-05-21,PR #XX merge `<填>`)— 替换 W7 D2 `PROMO_DISCOUNT = 0.5` 这个 50% 促销,改为 **ChatGPT 系 ¥0.5 / 官方 $1**(mr × 0.5/7 = 0.0714,e.g. gpt-5.5 mr=0.357)+ **Codex 系 ¥1.5 / 官方 $1**(mr × 1.5/7 = 0.2143,e.g. opus-4-7 mr=3.214);per-channel `model_ratio` + `completion_ratio` PUT 到 new-api channel id=2(Anthropic 6 SKU)+ id=3(OpenAI 14 SKU),不动 global ModelRatio;`completion_ratio = retail_out / retail_in` 沿用官方比例(opus 5/sonnet 5/haiku 5,gpt-5.4 4/gpt-5.5 5);scripts/apply-new-pricing-2026-05-21.mjs dry-run + --apply + verify 20/20 entries 全 match;portal `src/app/page.tsx` `PRICING_ROWS` 同步:Codex/GPT 行切 `cnyIn/cnyOut` ¥ 格式(¥22.5/¥112.5 for opus-4-7 等)+ `promoActive` 硬编码 false 替代 `isPromoActive()`(promo 机器代码留着待后 PR 清理,Gemini 行保留 $ 因 channel 未动);`_bootstrap/apply-w7-pricing.ts` + `exit-w7-promo.ts` 标 OBSOLETE(永久价后不存在 6/9 退场动作);landing-page.test.tsx 删 promo-ACTIVE describe 块 + INACTIVE 块更新价格断言;**operator 拿货价 ~1/10 of new retail,毛利 ~90%**;SiliconFlow 渠道(118 模型)+ Gemini 渠道不动

### W9(Portal Proxy Layer — 自有 /v1/\* 代理)

- [x] D1 — portal `/v1/*` catch-all 代理上线 + Caddy 按路径分流 ✅(2026-06-05,PR #73 [#44 land WIP] merge `a9c92e8` + PR #74 [PR-A proxy] merge `71ef053`,详见 `docs/W9-D1-PORTAL-PROXY-DEPLOY.md`)— 新文件 `src/app/v1/[...path]/route.ts`:Branch 1 Gemini image(2.5-flash 1K / 3.1-flash 2K / 3-pro 4K)把 `/v1/chat/completions` 翻译成 new-api native `/v1beta/...:generateContent` 注入 `imageConfig.imageSize` 再转回 OpenAI 形(头 `X-Silkroadai-Translated`)→ **OpenAI SDK 客户端也能拿真 2K/4K**;Branch 2 `Codex-*` 且 `max_tokens>4096` 钳到 4096(头 `X-Silkroadai-Clamped`);Branch 3 + 其余路径原样透传(SSE 不缓冲)。Caddy `ai.silkroadai.io` 加 `@portalv1 path /v1/*` → portal :3002,其余(含 `/v1beta` native Gemini)留 new-api :3000(备份 `/etc/caddy/Caddyfile.bak-w9d1`)。#73 顺带把长期红的 main CI 修绿。Gate 1/2/3 + smoke 5/5 全过(Gemini 2K→2048²、Codex clamp 头、GPT streaming、`/v1beta` 200、`/balance` 307)。**Phase 2(multimodal `image_url` 入参 + 图片 R2 上传)未开始,待 operator 绿灯。**
- [x] D2 — proxy `image_url` 入参 + 自动 R2 上传返 URL ✅(2026-06-05,PR #75 merge `4a0bb85`,详见 `docs/W9-D2-PROXY-IMAGE-URL-R2.md`)— proxy Branch 1 加两件:(1) **入参** 支持 OpenAI multimodal `content` array 的 `image_url`(data URL 直解 / 外部 http(s) URL portal fetch→base64,SSRF 基础守门 = 协议白名单 + 私网 IP 字面量拒,15s 超时 + 20MB 上限,fetch 失败 → 400 invalid_request_error)翻译成 Gemini `inlineData`;(2) **出图** 改传 R2(`gen/{uuid}.{ext}`,复用 `src/lib/r2/client.ts` uploadImage),`content` 返公网 `https://images.silkroadai.io/gen/...` URL(不再内联 base64),R2 故障降级回 data URL + 头 `X-Silkroadai-R2-Fallback`。smoke 5/5:image_url(data URL + picsum 外部)→ R2 **2048²**、text-only → R2、坏 URL → 400、Codex clamp / GPT 透传无回归;R2 无降级。**已知**:`gen/` 不在 image-cleanup cron 管辖(operator 建议 R2 配 lifecycle rule);wikimedia 等对 VPS datacenter IP 回 400/403(proxy 正确 400,非 bug)。**Phase 3(自定义 OSS)待 operator 绿灯,未开始。**
- [x] D3 — 客户自定义 OSS 配置上线 ✅(2026-06-05,PR #76 merge `89545c5`,详见 `docs/W9-D3-CUSTOMER-OSS-CONFIG.md`)— 客户可在 `/settings/storage` 配自己的 S3 兼容存储(R2 / 阿里 OSS / 腾讯 COS / AWS S3 / 自建),proxy 生图按 user OSS 配置传客户 bucket、返客户公网前缀 URL;无配置 / 任何故障 → 三级降级回平台 R2(客户请求不失败)。新表 `user_oss_configs`(`user_id` unique,secret 用 AES-256-GCM 加密存,key = `PORTAL_OSS_ENC_KEY` env,**投产后不可换**);新 API `GET/PUT/DELETE /api/portal/oss`(GET 永不回显 secret)+ `POST /api/portal/oss/test-connection`;新页 `/settings/storage`。**W9 首个 DB migration** `20260605140000_add_user_oss_configs` —— prod `migrate deploy` 已 apply、表已建。Step 0a 本地用 throwaway temp DB 验证 migration 干净 apply + 表 schema 与模型一致(Prisma AI-guard 挡了破坏性 `migrate reset`,改用非破坏性 temp-DB 验证);Step 0b 发现 prod .env 遗留占位符 `PORTAL_OSS_ENC_KEY=<64字符>` 与新生成真 key 重复,**停下报告 → operator 拍板留真 key 删占位符**(已备份 `.env.bak-w9d3`)。smoke 1-4 过(无 OSS 配置 → 平台 R2 回归、OSS API 未登录 401、`/settings/storage` 307、Codex clamp / GPT 透传回归);**smoke 5 真实 R2 e2e + /docs 自定义 OSS 客户章节待 operator 验证后补。**
- [x] D4 — DALL·E 兼容 `/v1/images/{edits,generations}`(代码完成,待 operator 部署)✅(2026-06-08,分支 `feat/b3-images-dalle-compat`,详见 `W9-D4-images-dalle-brief.md`)— proxy `handleRequest` 新增拦截这两条路径:model 命中 `GEMINI_IMAGE_MODELS`(`gemini-2.5-flash-image` 1K / `gemini-3.1-flash-image-preview` 2K / `gemini-3-pro-image-preview` 4K)→ 翻译到 native `generateContent` 注入 `imageConfig.imageSize` + `aspectRatio`,响应包成 DALL·E 形 `{ created, data:[{url|b64_json}] }`;**multipart/form-data**(对标 gpt-best「Nano-banana Edits」)与 **JSON** 两种 body 都收,多参考图 `form.getAll('image')` / JSON 数组按序转 inlineData。`aspect_ratio` 按 Gemini 官方全集分档白名单校验(pro 档独有 `1:4`/`1:8`/`8:1`),空串默认 `1:1`,非法 → 400 不打上游。非 Gemini model(`gpt-image-2` 等)→ 透传(multipart 走 `forwardMultipart` 重建 FormData + 删 content-type 让 fetch 重生 boundary;JSON 走 `forwardToNewApi`)。图床三级降级(客户 OSS → 平台 R2 → data URL)抽出共享 `storeGeneratedImage`,chat + images 两路复用(现有 chat 测试全过证抽取等价)。`response_format=b64_json` 直返 base64 不走图床;上游无图 → 502。已知取舍写进代码注释:`n>1` 忽略(Gemini 单次 1 图)、`size` 忽略(分辨率由档位定、比例由 `aspect_ratio` 定)。**唯一改动文件** `src/app/v1/[...path]/route.ts`(+ `__tests__/proxy.test.ts`),无 DB / 无 deps;`tsc` + `lint` 0 error,`vitest src/app/v1` 34/34(11 新)+ 全套 1523 PASS / 1 skip。**已 merge #92 + 手动部署 2026-06-08(VPS HEAD `383629c`;smoke:bad-ratio→400 `invalid_request_error` / good-ratio→401 `new_api_error` 证新码生效)。`/docs` DALL·E 接入章节另起 PR。**
- [x] D4-hotfix — `aspect_ratio="auto"`/空 误判 400 修复 ✅(2026-06-08,分支 `fix/images-aspect-ratio-auto`,详见 `hotfix-aspect-ratio-auto-brief.md`)— 客户 Java 工作流 `ApiWorkflowExecutorServiceImpl` 调 `/v1/images/edits` 带 `aspect_ratio=auto`(业界客户端常用默认,对标 OpenAI gpt-image `size:"auto"`)被 #92 的白名单校验逐字 400。改正语义:`""` / `auto`(大小写不限)= **"不指定"** → 不往 Gemini 注入 `aspectRatio`,让模型自动(edits 跟随输入图,不再被硬塞 `1:1` 裁成方图);显式非法值(`7:3`)仍 400(白名单保留)。§2 一并把 chat `handleGeminiImage` 硬编码 `aspectRatio:'1:1'` 去掉(同模型走 `/chat/completions` 与 `/images/*` 行为一致);删 unused `DEFAULT_ASPECT_RATIO`。+2 测试(auto / 大小写 AUTO 均不注入)+ 改 2 旧断言(空串/缺省 → 不注入),`vitest src/app/v1` 36/36 + 全套 1525 PASS。**merge #93 + 部署 2026-06-08(VPS HEAD `66c8aaf`;smoke:auto→401 `new_api_error` 穿过校验 / 7:3→400 回归)。**
- [x] D4-hotfix-2 — multipart 输入翻译后 Content-Type 串台修复 ✅(2026-06-08,分支 `fix/proxy-multipart-translate-content-type`,详见 `hotfix-multipart-content-type-brief.md`)— `/v1/images/edits` 用 **multipart** + 正确 Gemini 模型 → new-api 返 `500 multipart: NextPart: bufio: buffer full`。根因:`handleImagesDalle`/`handleGeminiImage` 翻译到 `:generateContent` 时 body 换成 `JSON.stringify(...)` 但 `headers: forwardHeaders(req)` **不剥 `Content-Type`**,原 multipart CT(`multipart/form-data; boundary=...`)被带给 JSON body → new-api 拿 JSON 当 multipart 解析找不到 boundary 读爆缓冲。修复:新增 `jsonForwardHeaders(req)`(= forwardHeaders + 强制 `content-type: application/json`),两处翻译 fetch 改用之;透传 `forwardToNewApi`(JSON 原样)+ `forwardMultipart`(已 delete CT 重生 boundary)不动。chat 路径同写法(只因输入恒 JSON 没暴露)一并修,防 Phase 2 multimodal 复发。见 gotcha #21。+2 测试(multipart→generateContent CT=`application/json` 核心守护 + chat 路径同断言),`vitest src/app/v1` 38/38 + 全套 1527 PASS。**W9 D4 images 任务线闭环 = #92 + #93(auto)+ 本 hotfix(multipart CT)。**

### ChatUI(无状态客户对话 — 2026-06-08 上线)

- [x] v1 — `/chat` 无状态流式对话 ✅(2026-06-08,PR #97 merge `fbd761a`,brief `chatui-v1-deploy-brief.md`)— 客户选**我们自接的模型**(复用 `/models` catalog 管线,过滤 `chat`+`vision` 两 bucket,按 vendor 分组)→ 发消息 → SSE **逐 token 流式** → **不存历史 / 零 schema / 零新依赖**。唯一服务端件 `POST /api/portal/chat/stream`:cookie auth(`getCurrentUser`)→ 限流(scope `chat_stream` 20/min)→ zod 校验 `{model,messages,temperature?}` → `getOrCreateSystemToken(user.id)` → 转发 `ai.silkroadai.io/v1/chat/completions` `stream:true` 原样 pipe SSE 回(**sk-… 不进浏览器**,镜像生图 `POST /api/portal/image/generate` pattern;quota 由 user 单点扣,gotcha #12)。client island(`chat-console.tsx`):vendor 分组下拉 + in-memory transcript(每轮整发,`MAX_MESSAGES=100`/`MAX_CONTENT_CHARS=32000`)+ 停止 AbortController + 新对话清 state + Enter 发送/Shift+Enter 换行;**零依赖** markdown 渲染(`markdown.tsx`,代码块+语言标签+复制,未闭合围栏流式安全)。sidebar 加「AI 对话」(概览之后)。tsc/lint/prettier clean,全套 **1546 pass / 1 skip / 0 fail**(16 新测:`chat-models` 4 + `stream-route` 12 覆盖 401/429/400×3/503/500/SSE 透传/Bearer 头/502/402)。部署后线上验证:`/chat` unauth→`/login` 307(路由+守门上线)、`/api/portal/chat/stream` unauth→401。**真实浏览器 happy-path 逐 token 流式 smoke 待有余额账号验证**(本地 DB provisioned 用户在线上 new-api 已 record-not-found,operator 选 ship-on-tests);无 migration,Caddy 不动(`/chat`+`/api/portal/chat/stream` 皆 portal :3002,代理 server 端 fetch 出去)。**对话历史持久化留后续单独协调 migration。**

- [x] v2 — assistant-ui + 图片上传 + 联网搜索 ✅(2026-06-08,PR #99 merge `c89e9a1`,brief `chatui-v2-assistant-ui-brief.md`)— `/chat` 升级到 **assistant-ui**(`useLocalRuntime` + `ChatModelAdapter` 包住同一个 `/api/portal/chat/stream`,复用 v1 `drainSse`;后端契约 / 计费 / 无状态 / 零 schema 全不变)。**真 markdown + Prism 代码高亮**(`@assistant-ui/react-markdown` + `react-syntax-highlighter`,`assistant-markdown.tsx`)替代 v1 手写 `markdown.tsx`(已删)。保留 vendor 分组模型选择器(加 `视觉` 标记);**新对话 = remount 全新 runtime**。**图片上传**:`SimpleImageAttachmentAdapter` → data URL → OpenAI 多模态 content,上传按钮按新增 `ChatModel.vision` 仅对视觉模型开放。**联网搜索**:`src/lib/chat/web-search.ts`(inject-results MVP,Tavily,model-agnostic,never throws)+ 工具条「联网」toggle → `web_search` flag;route 把检索结果拼成 system message 前插(`extractLatestUserText` + `runWebSearch`)。**dark 上线**:未配 `TAVILY_API_KEY` 时 `getWebSearchProvider()` 返 null、联网开关 no-op(纯对话照常),operator 在 VPS `.env` 配 key 再开。route §3:`MessageSchema` 收 `string | 多模态 parts`;adapter 把上游错误渲染成可见 `⚠️` 气泡(不白屏),abort 仍透传给停止键。tsc/lint/prettier clean,全套 **1577 pass / 1 skip / 0 fail**(新增 `chat-websearch` 7 + 多模态透传 / `web_search` 注入 / vision-flag 测试)。**真机浏览器 smoke(本地 dev)**:assistant-ui 在 Next 16 编译挂载无 console 错、picker + 视觉徽章、视觉门控上传(`gpt-5.4` 隐藏 / `Codex-opus-4-8` 显示)、联网 toggle、send→友好错误气泡 全过;**happy-path 逐 token 流式 / 视觉识别 / 联网结果待有余额账号验证**(本地 DB 用户线上 new-api record-not-found,同 v1)。部署后线上:`/chat` unauth→307、`stream` unauth→401。新依赖 `@assistant-ui/*` + `react-syntax-highlighter` + `remark-gfm`(operator 同意解除 v1 零依赖约束);无 migration,Caddy 不动。**已知**:`categorize.ts` 把个别 image/video 模型(`gpt-image-2` / `seedance-2.0`)漏进 chat picker(v1 同款,本 PR 不动)。

---

## 关键架构决策(决策已定,不要重新讨论)

1. **不 fork LiteLLM** — 套层架构(已分析 fork 维护成本太高)
2. **每客户一 user + 一 key**(模式 X)— 后续可加多 key
3. **portal 维护 User 表 + LiteLLM 维护 user(双向 ID 映射)** — portal 是单一事实源(SSO 这边),LiteLLM 只是计费引擎
4. **充值流 = `max_budget = SUM(recharges)`** — 每次充值后 PUT 累计总值(不是 increment)
5. **使用 PostgreSQL UUID 作为主键** — 不用自增 int
6. **Decimal(12,4) 存余额** — 4 位小数精度,不要用 float

---

## 核心 API 调用(new-api Admin API)

| 操作                         | 函数                      | new-api 端点                                          |
| ---------------------------- | ------------------------- | ----------------------------------------------------- |
| 注册时建 new-api user(admin) | `createUser`              | `POST /api/user/`                                     |
| 反查 user / 拿登录凭据       | `loginAsUser`(内部)       | `POST /api/user/login`                                |
| Rotate 出客户 access_token   | (用 JWT/cookie 调 call)   | `GET /api/user/token` ⚠️ **是 rotate 不是 read**      |
| 给 user 创建 token           | `createTokenForCustomer`  | `POST /api/token/` (act-as customer)                  |
| 拿 token 真实 key            | `getTokenKey`             | `POST /api/token/{id}/key` (返回 `{key:"sk-..."}`)    |
| 列出客户的 tokens            | `listTokensForCustomer`   | `GET /api/token/?p=&page_size=` (act-as)              |
| 充值入账                     | `addQuota` / `applyTopup` | `POST /api/user/manage` `action=add_quota`            |
| 查用户余额(quota)            | `getUser`                 | `GET /api/user/{id}`                                  |
| 查用量日志                   | `queryLogs`               | `GET /api/log/` (filter by **username** 不是 user_id) |
| 列出可用模型                 | `listAvailableModels`     | `GET /api/channel/models_enabled`                     |
| 高层封装:开通新客户          | `provisionNewCustomer`    | 6 步内部串联(W2 D6 验证)                              |

封装在 `src/lib/newapi/client.ts`。看那里就是 source of truth。

**双 header 认证**(每个请求都要):

- `Authorization: <access_token>`(不带 `Bearer` 前缀,**新代码不要再用 admin token 调 per-user endpoint**)
- `New-Api-User: <int_user_id>`(必填,缺了一律 401)

`provisionNewCustomer` 的 6 步流程见 `src/lib/newapi/client.ts` 头部注释 + gotcha #10。

---

## 必知技术 gotcha(开发时遇到 90% 是这几个)

### 1. `/key/update` 是替换不是增加

**错**:充值时把 `+=amount` 当成增量发给 LiteLLM。
**对**:Portal 维护 `recharge_logs`,先算 `newMax = SUM(amount)`,然后 PUT 这个总值。

### 2. LiteLLM 缓存 60 秒

充值后 max_budget 不会立刻生效。`updateKeyBudget` 内部已经调了 `getKeyInfo` 强制刷新。如果你写新代码绕过这个封装,记得自己也加。

### 3. 流式请求会小额超支

spend 是 post-flight 记录的,流式请求结束时一次性写入。可能出现 `spend > max_budget` 几个 cents。**UI 显示余额必须 `Math.max(0, max_budget - spend)`**,不要显示负数。

### 4. 退款让 max_budget < spend

退款 → max_budget 减少 → 可能瞬间 max < spend → key 被锁。
**政策**:退款时同时调 `resetKeySpend`,然后把 max_budget 重算。

### 5. 时区全部 UTC

LiteLLM 所有时间字段都是 UTC。客户端展示时再转用户时区,不要把本地时间直接传给 `getSpendLogs`。

### 6. 别用 `user.max_budget`

LiteLLM 同时支持 user-level 和 key-level 预算。我们只用 key-level(更灵活,客户后续可能多 key)。**`user.max_budget` 永远 null**。

> ⚠️ 上面 #1-#6 是 W1 LiteLLM 时代的遗留(已停用,W2 D3 切到 new-api)。
> 现在 portal 调 new-api,看下面 #9-#13(B3 W2 D6 实测踩到的坑)。

### 9. new-api `display_name` 20 字符上限(不是 50)

**症状**:`POST /api/user/` 返回 `422 Field validation for 'DisplayName' failed on the 'max' tag`。
**真实行为**:`display_name` max **20**(bootstrap 文档说 max 50,错的);`email` 字段才是 max 50。
**解决**:`display_name` 用 username(`c-{8字符}` 必然 ≤20),邮箱仍走 `email` 字段。
**修复 commit**:`ad401af` (W2 D6) — `_bootstrap/src/lib/newapi/client.ts` 文档不准。

### 10. `PUT /api/user/` 不能给客户改 `access_token`

**症状**:PUT 返回 `{success:true}` 看似成功,但立刻 `GET /api/user/{id}` 拿回 `access_token: null`。任何用这个 access_token 的后续操作 → 401 Unauthorized。
**真实行为**:`PUT /api/user/` **静默丢弃** `access_token` 字段,doc 没说。其他字段(group/role/quota)是真改的,所以错觉很强。
**解决**:不能 admin 改,要让客户自己 rotate:

1. `POST /api/user/login` 用 portal 持有的 username+password → 新版拿短效 JWT + user.id；旧版拿 session cookie
2. `GET /api/user/token` 带新版 JWT（Authorization）或旧版 cookie，再带 `New-Api-User: <user.id>` → 返回新生成的 opaque 持久 access_token（不要假设固定长度）
3. portal 把这个 access_token 存 DB,以后 act-as 该客户用
   **修复 commit**:`ad401af` (W2 D6) — 见 `provisionNewCustomer` 重写后的 6 步流程。

### 11. `POST /api/token/{id}/key` 返回 `{key: "sk-..."}` 不是裸字符串

**症状**:把返回值当 string 存进 `newapi_token_value String @unique` → Prisma 写入抛 type error,或者存进去后所有后续 `.slice` 调用炸。
**真实行为**:envelope 里 `data: { key: "sk-..." }`,需要 `.key` 解包。
**解决**:`getTokenKey` 在 client 层 unwrap,返回内层字符串。
**修复 commit**:`ad401af` (W2 D6) — `client.ts:getTokenKey` 改 `Promise<{key:string}>` 后 `return result.key`。

### 12. `unlimited_quota=false + remain_quota=0` 的 token 直接拒绝调用

**症状**:刚创建的 token 调 `/v1/chat/completions` → `Invalid token`(误导,看起来像 auth 错)。
**真实行为**:new-api 把 `remain_quota=0` 视为"已耗尽",**在 token 验证阶段就拒**,根本没到上游模型。
**解决**:portal 创建的 token 永远设 `unlimited_quota: true`。预算关由 `user.quota` 单点控制(W4 充值流入账走 `add_quota` 加给 user)。Token 不再做第二道独立预算门。
**架构影响**:**充值 = `add_quota` 给 user,token 不动**。这条要在 W4 充值改造时记牢。
**修复 commit**:`ad401af` (W2 D6) — `provisionNewCustomer` 默认 `unlimited_quota: true`。

### 13. ⚠️⚠️⚠️ `GET /api/user/token` 是 **rotate** 不是 read

**最危险的一条**。这个端点不是"拿当前 token",是"重新生成并使旧的失效"。
**症状**:你以为是无副作用的 GET,顺手调一下 → portal 用的 admin token 立即失效 → 整套 portal 调不通 new-api → 全线 502。
**真实行为**:每次 GET 都 rotate,旧值作废。doc 没明说。
**解决**:

- 永远不调 `GET /api/user/token`,除非你**主动**想 rotate。
- portal `.env` 里的 `NEWAPI_ADMIN_TOKEN` **完全人工管理**:在 1Password,不要从 API 拿。
- 客户的 access_token 我们也只在 `provisionNewCustomer` 里 rotate **一次**(注册时),之后存 DB,后续 act-as 都用 DB 里的值,不再调这个端点。
  **W3 runbook 必读**:任何运维操作前先确认是否会触发 rotate。如果 admin token 真的丢了,流程是
  "通过 SSH 隧道进入当前 new-api 后台 UI 重新生成 → 写回服务器 .env → 重启 Portal"(不要从 API 试图重新拿)。
  **修复 commit**:`ad401af` (W2 D6) — 在 `_bootstrap/src/lib/newapi/client.ts` 的注释里也标了。

### 14. 一个上游多种 API 格式 → 必须配多个渠道

**症状**:同一上游(比如 sub2api)既能调 Codex 又能调 GPT,只配一个 Anthropic Codex 渠道时,GPT 调用 → `404 server_error`(模型不存在/上游路径不对)。
**真实行为**:new-api 的"渠道类型"决定它对该上游用哪种请求格式:

- `Anthropic Codex` type → `POST /v1/messages`(Codex 原生格式)
- `OpenAI` type → `POST /v1/chat/completions`(OpenAI 兼容格式)
  一个渠道只能一种类型,所以同上游有多种格式的 endpoint 时必须建多个渠道。
  **解决**:同 base URL + 同 key 配两个渠道,types 不同,每个渠道的 model list 各列对应模型。
  **实例**(W3 D1 落地):
- `sub2api`(Anthropic Codex type)— `Codex-opus-4-7` / `Codex-sonnet-4-6` / etc
- `sub2api-openai`(OpenAI type)— `gpt-5.4` / `gpt-5.4-pro` / `codex` / `gpt-image-2`
- `SiliconFlow`(OpenAI type)— 余下的开源模型(deepseek/qwen/glm/kimi/...)
  **修复 commit**:运维操作,无 portal commit;在当前 new-api 后台 UI 配置。

### 15. 渠道 model_mapping 短名在渠道编辑/扩容后可能失效

**症状**:从 ai.silkroadai.io 调用 `deepseek-v4-flash`(W1 时代用过的短名)→ `503 no available channel for model X under group default`。canonical 名 `deepseek-ai/DeepSeek-V4-Flash` 同样的 sk-xxx 通。
**真实行为**:new-api 渠道的 `model_mapping` 字段是个 JSON,把客户传来的 model name 在路由前 transform 成 canonical。这个字段在 channel 编辑、PUT 不带它时,**可能被静默清掉**;也可能在 SiliconFlow 上游模型清单大幅扩容(W3 D1 后 117 → 291)时被覆盖。
**影响**:任何 W1 时代公开过的短名,客户/前端/SDK/文档示例还在用 → 静默 503,看不到投诉但流量在掉。
**解决**:

- 任何渠道改动后,跑全 W1 短名清单(`deepseek-v4-flash` 等)的回归 e2e
- `model_mapping` 字段在 admin UI 编辑 channel 时必须确认还在
- 长期:portal 后台测试覆盖加入「短名清单回归」step
  **首次发现**:W3 D2 Batch B(2026-05-03),`docs/W3-D2-VERIFICATION.md` F1。
  **修复**:W3 D2.5 Batch D(2026-05-03)用 `scripts/rebuild-channel-model-mapping.ts` 重建 SiliconFlow 渠道 model_mapping。该脚本可复用 — 任何渠道编辑或上游扩容后跑一次 `pnpm tsx scripts/rebuild-channel-model-mapping.ts <channel_id> --apply` 即可。
  **额外发现(W3 D2.5 实测,gotcha #15 的延伸)**:`model_mapping` 仅做"上游 forward 时的名字翻译",**不影响路由匹配**。要让 portal 客户能用短名调用,**短名必须同时出现在 `channel.models` 字段里**(路由器按字面查找),否则 503 `no available channel`。脚本已经把短名 append 到 `models`。
  **Tier 优先级**(SiliconFlow 多变体的同短名冲突):`Pro/X` > `vendor/X` > `LoRA/X`。Pro 默认胜出(客户充的是真金白银,free tier 限速会变成 cryptic 错误)。

### 16. 改密 / token version 机制 — verifySession 每次多 1 DB read

**现状**:为支持"改密即时踢登所有设备",jwt payload 带 `tv` 字段(= `User.session_token_version` 当时快照),`getCurrentUser` 内每次多查一次 User 表读 `session_token_version` 比对,不等返回 `null`。`signSession(userId)` 也内部读一次 User 表把当前 tv 写进 payload。
**触发 tv++ 的事件**:reset-password endpoint(W3 D4)、未来主动 logout-all-devices endpoint。
**影响**:Auth 热路径每请求 +1 DB read(getCurrentUser 本来就要查 user,等于 select 多一字段,几乎零额外成本;signSession 是写路径不在热路径)。目前无 cache。
**缓解(W4-W5)**:redis 缓存 `User.session_token_version`,失效策略 = bcrypt rehash(reset password)/ 主动 logout 时主动 bust。
**首次发现**:W3 D4 引入(本特性),`docs/W3-D4-FORGOT-PASSWORD-VERIFICATION.md` F4。

### 17. OAuth `state` / `pkce` cookie 必须在 callback 出口清掉(成功 + 失败两条路都清)

**现状**:`/api/auth/oauth/google/start` 写两个短命 httpOnly cookie:`oauth_google_state`(CSRF 校验)+ `oauth_google_pkce`(PKCE code_verifier),maxAge=600s。`/api/auth/oauth/google/callback` 在 **每条**返回路径(success / state mismatch / google_denied / id_token 错误 / provision 失败)都通过 `buildResponse() → clearOAuthCookies()` 把两个 cookie 设回 maxAge=0。
**为什么重要**:这两个值是单次使用的安全凭据。如果失败路径忘清,攻击者诱导受害者再次访问 callback URL 时还能拿到旧 verifier,放大 CSRF / replay 窗口。
**正确写法**:任何新 OAuth provider 的 callback 都走"集中出口函数"模式 — 成功失败都 return 同一个 helper 构造的 response,helper 内 unconditionally 清 cookie。**不要**只在 happy path 末尾清。
**首次发现**:W3 D6 引入(本特性),`docs/W3-D6-GOOGLE-OAUTH-VERIFICATION.md` F3。

### 20. server-side `toLocaleString` 必须显式 `timeZone: 'Asia/Shanghai'`

**问题**:`new Date(ts).toLocaleString('zh-CN')` 没指定 timeZone 时,**locale 决定格式语言('zh-CN' 即 yyyy/M/d HH:mm:ss),timeZone 完全独立 — 默认跟随 server 的 `process.env.TZ`**。Docker 容器(includes our portal in `/opt/silkroadai-portal/docker-compose.prod.yml`)默认 `TZ=UTC`,所以 server component(SSR)渲染出的 `2026/5/23 15:52` 其实是 UTC 时间,在北京客户那里实际是 23:52。客户看到 15:52 以为是下午,但 ta 北京时间 15:52 没用过 API,引起投诉。

**正确写法**:`new Date(ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })`。把 timeZone 显式写出来,不依赖 server `TZ` 环境变量。`toLocaleDateString` 同理。

**为什么不能改 server TZ env**:

1. 不能保证所有部署环境一致(dev / CI / prod)
2. 副作用太大 — server TZ 会影响 cron 调度、JWT timestamps、DB query 时间窗等所有依赖 `new Date()` 的逻辑;改它要全链路重测
3. **代码层 explicit timeZone 才是 deterministic 写法**

**Client component 是否需要?** 严格不需要(`toLocaleString` 在浏览器端跑,自动用 browser TZ,客户在北京 = Asia/Shanghai = 正确)。但**加上 `{ timeZone: 'Asia/Shanghai' }` 仍然推荐**,因为:(a) 全站统一 = 客户在海外访问也看北京时间 = 跟 operator/支持文档一致;(b) 任何被改写成 SSR 的 client component 自动免疫这个 bug。

**首次发现**:2026-05-23 客户报告 /usage 时间对不上(task #22)。一次性扫全仓修了 9 处:`usage/page.tsx` `balance/page.tsx` `keys/keys-list.tsx` `ImageModal.tsx` (×2) + reseller 3 处 + `UserSubscriptions.tsx` + `admin/subscriptions/page.tsx`。**新增任何时间显示都必须带 `{ timeZone: 'Asia/Shanghai' }`,review 时把这条当硬性 checklist**。

### 21. proxy 翻译/改写 body 时必须同步改 Content-Type(别让 `forwardHeaders` 把原 multipart CT 带给 JSON body)

**症状**:`/v1/images/edits` 用 **multipart/form-data** + 正确 Gemini 模型 → new-api 返 `500 {"message":"multipart: NextPart: bufio: buffer full"}`(数据形态不同也可能是 `NextPart: EOF`,同一 bug 两副面孔)。`x-new-api-version` / `x-oneapi-request-id` 响应头证明错误来自 new-api 不是 portal。

**根因**:`src/app/v1/[...path]/route.ts` 的翻译分支(`handleImagesDalle` / `handleGeminiImage`)命中 Gemini 模型时把 body 换成 `JSON.stringify(generateContent payload)`,但 fetch 用 `headers: forwardHeaders(req)`。`forwardHeaders` **只剥** host/content-length/connection/keep-alive/transfer-encoding,**不剥 `Content-Type`** → 原 multipart 请求的 `Content-Type: multipart/form-data; boundary=----xxx` 被原样带给 JSON body。new-api 信这个头,把 JSON 当 multipart 解析、找不到 boundary 一路读爆缓冲。

**解决**:翻译/改写 body 后 **Content-Type 必须跟 body 的真实形态一致**。本仓用 `jsonForwardHeaders(req)`(= `forwardHeaders` + `h.set('content-type','application/json')`)给两处 generateContent fetch。`Headers.set` 是覆盖(不是追加),原 multipart CT 连 boundary 一起被替掉。

**对比正确的几条**:`forwardToNewApi`(JSON 透传,原请求本就是 JSON,CT 匹配)、`forwardMultipart`(非 Gemini multipart 透传,**显式 `headers.delete('content-type')`** 让 fetch 按重建的 FormData 重生 boundary)—— 这两条本来就对,所以 bug 只在「body 被换成 JSON 但 CT 没改」的翻译分支。

**通用规则**:任何 proxy 层「读入一种 body 形态、转发另一种 body 形态」的地方(JSON↔multipart↔stream),都要把 `Content-Type`(+ 必要时 `Content-Length`)按出口 body 重设,不能无脑透传入口的头。

**首次发现**:2026-06-08 客户 multipart 改图 500(W9 D4 images hotfix-2,`hotfix-multipart-content-type-brief.md`)。修复 commit:见 `fix/proxy-multipart-translate-content-type`。

---

## 不要做的事(避免误改)

- ❌ 不要改 `src/lib/easy-pay/`、`src/lib/wxpay/`、`src/lib/alipay/`、`src/lib/stripe/` — 支付层是从 Sub2ApiPay 继承的,稳定可靠,改了就要重测全部支付链路
- ❌ 不要改 `src/lib/order/{fee,status,timeout,code-gen,limits}.ts` — 订单工具函数,继承,不动
- ❌ 不要改 `src/app/api/easy-pay/notify/route.ts` 的 webhook 框架 — 只改它内部 `handlePaymentNotify` 调用的下游函数
- ❌ 不要把 `NEWAPI_ADMIN_TOKEN` 或 `PORTAL_JWT_SECRET` hardcode 进任何代码,只能在 .env 里
- ❌ 不要在测试里调真实的 new-api(除了 `src/lib/newapi/__tests__/client.smoke.test.ts`),用 mock
- ❌ 不要直接写 SQL,所有数据库操作走 Prisma
- 2026-12-05 确认按完善版方案 C 定制 new-api 计费，遵循本文件「项目核心定位」的独立开发约定。
- ❌ 不要从 API rotate `NEWAPI_ADMIN_TOKEN`(`GET /api/user/token` 是 rotate,会让 .env 当前值失效)— 见 gotcha #13
- ❌ 不要尝试 admin 直接给客户改 access_token(PUT 静默丢)— 见 gotcha #10

---

## 分支与发布规则 — **必读**

- **`main`**:只用于同步上游变更,保持为 upstream mirror。不要在 `main` 上做本项目业务改动,也不要从 `main` 直接上线。
- **`dev`**:日常开发与集成分支。本项目自研改动、从上游同步来的变更、merge/rebase 冲突解决,都在 `dev` 完成。
- **`prod`**:线上发布分支。只有 `dev` 测试通过后,才把确认要上线的内容同步到 `prod`;VPS 生产部署必须拉 `prod`。
- **发布顺序**:upstream → `main` → 合入 `dev` 并解决冲突 → 测试验证 → 同步到 `prod` → VPS 手动部署。

---

## 编码规范

- **TypeScript strict** — 不允许 `any`,用 `unknown` + zod 校验
- **错误处理** — 自定义 Error 类带 status code,别 throw 字符串
- **API route** — 入口先 zod parse,出口 NextResponse.json
- **数据库** — 所有 mutation 走 Prisma transaction(`$transaction`)
- **commit message** — 用 conventional commits:
    - `feat(auth): add login endpoint`
    - `fix(litellm): handle key not found`
    - `chore: update deps`
- **临时分支** — 需要拆任务时用 `feat/xxx` / `fix/xxx`,最终先合回 `dev`;不要绕过 `dev` 直接进 `prod`

---

## 常用命令

```bash
# 开发
pnpm install
pnpm dev                  # localhost:3002

# 数据库
docker compose -f docker-compose.dev.yml up -d  # 启动本地 postgres
pnpm prisma migrate dev --name <change_desc>    # 新 migration
pnpm prisma studio                              # 开 GUI 查数据
pnpm prisma migrate reset                       # ⚠️ 危险:清库重建

# 测试
pnpm vitest                                     # watch 模式
pnpm vitest run                                 # 单次
pnpm vitest run src/lib/newapi                  # 跑某目录(B3 之后)
# 真实 new-api 烟雾测试需要 SSH 隧道:
ssh -4 -fN -L 3000:127.0.0.1:3000 -o ServerAliveInterval=60 root@82.29.71.122

# 渠道 model_mapping 重建(防 gotcha #15 回归)
pnpm tsx scripts/rebuild-channel-model-mapping.ts <channel_id>           # dry-run 看 diff
pnpm tsx scripts/rebuild-channel-model-mapping.ts <channel_id> --apply   # 实际 PUT
# 任何渠道编辑(admin UI 改 models / key / config)或上游扩容后必须跑一次,
# 否则 W1 时代客户用过的短名(deepseek-v4-flash 等)会静默 503

# 邮件 e2e debug 模式(W3 D4 forgot-password / W3 D5 邮箱验证用)
EMAIL_DEBUG_LOG=/tmp/mail-debug.log pnpm dev
# 然后 forgot-password 调用后,resetUrl(含裸 token)会 append 到 /tmp/mail-debug.log
# 让 e2e 脚本能拿到 token(DB 只存 sha256 hash,不可恢复)。prod 永远不要 set 这个 env

# Lint + 类型检查
pnpm tsc --noEmit
pnpm lint

# 部署到当前 VPS(上线后)
# ⚠️ CI 实际**不**自动部署 — `.github/workflows/ci.yml` 只跑 typecheck/lint/test;
#    `release.yml` 仅在 `v*` tag 触发 Docker 镜像 push 到 dockerhub。
#    prod 更新后必须手动 deploy(W7 D4 PR-R 实测确认 — 2026-05-09):
ssh -4 root@82.29.71.122
# 登录后按 deploy/部署与运维手册.md 执行备份,再显式 build/up portal:
cd /opt/silkroadai-portal
git switch prod && git pull --ff-only origin prod
docker compose -f docker-compose.prod.yml build portal
docker compose -f docker-compose.prod.yml up -d portal
# 注:实际 VPS 路径是 /opt/silkroadai-portal(不是 silkroad-portal),
#     实际 compose 文件是 docker-compose.prod.yml,服务名 portal。线上不从 main 发布。
#     API 副本/Seedance 已由 profile 隔离;标准发布仍显式写 portal,不要启用可选 profile。
```

上线前配置检查提醒:

- 用户说「上线前检查」「部署前检查」时,必须核对 VPS 真实配置 `/opt/silkroadai-portal/.env`,不要只看仓库模板。
- 新服务器可先 `cp .env.prod.example .env`,但所有 `CHANGE_ME` 必须人工填真实值。
- Google/GitHub 登录必查:`APP_URL` / `NEXT_PUBLIC_APP_URL` / `BRAND_COOKIE_DOMAIN` / `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` / `GOOGLE_OAUTH_REDIRECT_URI` / `GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET` / `GITHUB_OAUTH_REDIRECT_URI`。
- 生产 Google redirect 必须逐字为 `https://llmroute.club/api/auth/oauth/google/callback`,并且 Google Cloud Console OAuth Web Client 里也要填同一个 URI。
- 生产 GitHub callback 必须逐字为 `https://llmroute.club/api/auth/oauth/github/callback`,并且 GitHub OAuth App 的 Authorization callback URL 里也要填同一个 URI。
- OAuth 变量是运行时变量,改完重启 portal 即可;如果同时改了任意 `NEXT_PUBLIC_*`,必须按
  `deploy/部署与运维手册.md` 重新 `build portal`,再 `up -d portal`。Compose 会从 `.env` 传公开 build args。
- 验证命令:`curl -I https://llmroute.club/api/auth/oauth/google/start`,期望 302 到 `accounts.google.com`;`curl -I https://llmroute.club/api/auth/oauth/github/start`,期望 302 到 `github.com/login/oauth/authorize`。
- 支付上线必查:`PAYMENT_PROVIDERS=easypay` / `ENABLED_PAYMENT_TYPES=alipay,wxpay` / `EASY_PAY_PID=2026072211025295` / `EASY_PAY_PKEY` / `EASY_PAY_API_BASE=https://zpayz.cn` / `EASY_PAY_NOTIFY_URL=https://llmroute.club/api/easy-pay/notify` / `EASY_PAY_RETURN_URL=https://llmroute.club/pay/result`。`EASY_PAY_API_BASE` 不带末尾 `/`;`EASY_PAY_PKEY` 不进 git,只填 VPS `.env`。
- zpayz 易支付对应关系:创建支付走 `POST /mapi.php`(不是 `/submit.php`),notify 是 `GET /api/easy-pay/notify?...` 且必须返回纯 `success`;成功响应的 `payurl` / `qrcode` / `img` 都已兼容。zpayz 文档订单查询示例是 GET 带 `key`,代码当前为避免密钥进 URL 日志用 POST 查询;查询不是入账主路径,上线 smoke 若发现不兼容再调整。

---

## 环境变量速查(`.env`)

最少需要这些才能跑起来:

```bash
DATABASE_URL="postgresql://portal:devpass123@localhost:5433/silkroadai_portal_dev"

# new-api 后端(B3 主链路)— 本地通过 SSH 隧道:
#   master存在时: ssh -O forward llmroute-newapi；否则: ssh -fN llmroute-newapi（运维手册7.3）
NEWAPI_BASE_URL="http://127.0.0.1:3000"
NEWAPI_ADMIN_TOKEN="<在当前 new-api 后台个人设置生成,密码管理器存档>"
NEWAPI_ADMIN_USER_ID=1                            # root 通常是 1
NEWAPI_QUOTA_PER_USD=500000                       # 1 USD = 500k quota(new-api 默认)
USD_TO_CNY_RATE=7.2

PORTAL_JWT_SECRET="本地随便生成 64 字节 hex"
ADMIN_TOKEN="本地随便生成 32 字节 hex"

# W9 D3:客户自定义 OSS 凭证的 AES-256-GCM 加密 key(64 hex = 32 bytes)。
# ⚠️ 一旦投产且有客户保存过 OSS 配置就【不可更换】(换了已存 secret 全解不开)。
# 生成:openssl rand -hex 32 ;prod 已生成并存 1Password。
PORTAL_OSS_ENC_KEY="本地随便生成 64 hex(openssl rand -hex 32)"

NEXT_PUBLIC_APP_URL="http://localhost:3002"
APP_PORT=3002
```

完整列表见 `.env.example`;生产模板见 `.env.prod.example`,当前生产操作见 `deploy/部署与运维手册.md`。
LiteLLM 时代的 `LITELLM_*` 变量保留作 fallback,W3 D1 关停后可删。

---

## 项目外部依赖说明

- **new-api**: 当前部署在 `82.29.71.122`,容器端口发布到宿主机 `172.17.0.1:3000`,Portal 通过
  `host.docker.internal:3000` 访问;公网 `api.llmroute.club` 已启用 API-only Nginx virtual host 和
  Cloudflare cache bypass。正式渠道/模型尚未上货,真实模型调用待配置后验收
- ~~**LiteLLM**~~ — Stopped at W3 D1 (2026-05-02), container deprecated, config archived
- **Sub2API**: 部署在 VPS,作为 new-api 的一个 Custom 渠道上游(portal 不直接调)
- **易支付**: zpayz (`https://zpayz.cn`),支付宝充值/callback 已在当前生产验证;PID/KEY 只放生产 `.env`
- **SMTP**: 代码支持腾讯企业邮箱,但当前新服务器账号/密码为空,验证与找回邮件不可用
- **Cloudflare**: apex/`www`/`api` 均为显式 A 记录、橙云 + Full (strict);`api` 已启用 Cache Rule
  `Bypass LLmRoute API`;平台 R2、`images` 子域仍待配置

---

## 推荐的工作循环

```
1. 看 _bootstrap/docs/WEEK1-CHECKLIST.md 知道今天做什么
2. 起一个 feat/xxx 分支
3. Codex 写代码 → 写测试 → 跑测试
4. commit + push
5. 更新本文件「当前进度」区域
6. 下一个任务
```

---

## 遇到事情该问谁

- **战略决策、架构变更、跨服务排查、外部调研** → 用 Cowork(silkroadai-project-memory.md 那个对话)
- **项目内部具体编码、debug、重构、git 操作、跑命令** → 用 Codex(就是你)
- **客户跑过来问业务问题** → 用户自己处理(LLmRoute 微信)

---

**版本**: 2.5
**最后更新**: 2026-09-03

## 上游同步 2026-09-14（已验收，待部署）

- 先输出并提交 `docs/UPSTREAM-SYNC-2026-09-14.md`（`3ec550f`），再把 `main@3f6b407` 的 #459–#464 合入 dev（`8a4c378`）；main 与 origin/main、upstream/main 相同，不包含项目自定义提交。
- 本批接入视频非 2xx 失败任务识别、未传比例不再注入 16:9、we-token 三个 provider 等待响应头超时 300 秒、两条 Image 2.0 线路仅 low/medium，以及默认关闭的 Image 2.5 两个带 quality 白名单候选 provider。无 migration/env/依赖/服务器配置变更。
- 自定义防回归为 `e54cd75`：非 2xx 只接受已知任务状态；Enterprise 失败/过期仅允许 pending 且 billed=false 的条件更新，避免迟到失败覆盖已完成/已计费记录；读写异常或状态变化返回可重试 503，不假报已失败。成功计费不改，不宣称完整终态单向状态机已重构。
- 原始上游回归保留，旧实现负对照真实复现比例注入、错误状态、超时与质量放行问题，以及 15 项迟到失败/写异常/过期保护失败；修复后通过。完整测试 309 files / 4177 passed / 1 既有 skipped（含真实只读 new-api smoke），两套 Prisma validate、typecheck、构建通过；lint 0 error / 93 个既有 warnings。
- 本地构建价格页因 PostgreSQL `127.0.0.1:5433` 不可达进入已有降级，不能冒充数据库页面或真实数据库并发验收。现有 SSH 隧道只读查全 7 条 new-api 渠道，未发现使用本批变化的图片适配器；不等于验证 Enterprise 客户独立 key。
- 定价发布、逐档历史 UI、持久 token、拓扑、固定 SKU、默认关闭开关、Nginx 隔离均保留；用户 `.env`、`.idea/vcs.xml` 与未跟踪需求文档未改。按规则仅将已验收 dev fast-forward 到 prod 作为待部署版本，本轮没有登录 VPS 或实际发布；生产运行镜像未切换。后续发布须重新用生产配置构建，并复查价格页、功能开关及运行不变量。

## 生产发布 2026-09-14（10:53 已上线）

- operator 随后明确「部署到线上吧」，`prod@4413e61` 已按生产 Compose 构建、隔离备份恢复验收后只切换 Portal；上节为部署前历史记录。运行镜像 `sha256:6c8d7e47ec47f11a7e525fd8fc4aab729c7b01dee6f337c8434b1ba671237b58`，后续纯文档提交不重建镜像。
- 北京时间 10:53:24–10:53:39 切换，源站采样首次失败至恢复为 9.425 秒，Portal restart count 0；PostgreSQL/new-api/MySQL 容器身份、镜像与启动时间未变，成功读取启动日志且 error/fatal/failed 为 0。
- 备份目录 `/opt/backups/silkroadai-portal/releases/upstream-20260914-022302/`（0700），`.env.bak.upstream-20260914-022302` 与库备份0600；gzip 和真实隔离恢复通过。旧 Git `b092641`，回滚标签 `silkroadai-portal-portal:rollback-upstream-20260914-022302`；本次没有触发回滚。
- 77条migration checksum均匹配，无新增migration/env/配置。29模型、35价格版本、6档次、21Key摘要不变，new-api价格/计费选项不变，发布jobs/writes/active/in_flight为0；全部13用户均newapi计费、持久token真实身份鉴权通过，拓扑错误为0。
- 50/50源站公网检查通过；管理员已有Key普通/Python-urllib两类UA模型列表均200、4模型和现行价格一致；固定图价仍¥1/¥1.5/¥2。真实价格页及Kimi发布预览通过；API/MySQL四字典一致，专用只读权限与固定RSA公钥保持；没有真实价格发布或收费调用。
- 首轮候选误要求已下架gpt-5.4出现在价格页，核实旧版同样不显示后改用当前在售模型重验14项全通过，业务数据没改。Image2.5/Batch继续显式false、入口503，临时容器/库/含密文件清理已核实。完整证据及未验收边界见 [发布报告](docs/DEPLOY-2026-09-14.md)。

## SSH 隧道连接检查修正（2026-09-14）

- 用户执行旧 `ssh -O check ... || ssh -fN ...` 后3000不通：master PID22713存活且SSH TCP已建立，但没有本地3000监听；curl立即拒绝连接。旧命令只能证明master存在，不能证明转发存在。
- 已在原master执行 `ssh -O forward llmroute-newapi` 补齐转发，重复执行同样成功；状态接口、127.0.0.1/localhost首页和实际JS资源全部200。无服务器变更或重启，不属于BBR慢问题。
- 日常显式分支：master存在时执行 `ssh -O forward -o ExitOnForwardFailure=yes llmroute-newapi`，不存在时执行 `ssh -fN -o ExitOnForwardFailure=yes llmroute-newapi`；转发失败直接显示错误。随后验证 `/api/status` 的真实JSON。运维SSH如禁用转发，必须同时指定 `ControlPath=none`、`ControlMaster=no`、`ClearAllForwardings=yes`，避免在同一control socket创建不带转发的持久master。详见 [隧道记录](docs/SSH-TUNNEL-REPAIR-2026-09-11.md) 和运维手册7.3。

## 上游同步 2026-09-14 第二轮（#465，待部署）

- 17:28起核对新增`33ebe6b`（北京时间13:31:32），main与origin/main/upstream/main一致；先提交 [合并前报告](docs/UPSTREAM-SYNC-2026-09-14-02.md) 为`87991df`，再合并`a9ec989`，无文本冲突。两个上游文件原样保留，保护路径相对原dev没有差异。
- 唯一运行时变化是ominiapi25移除xhigh/max限制，接收全部五档及auto/空值；响应合成、计量和metadata过滤均为既有实现，本批只新增相关测试。无migration/env/依赖/服务器配置变化，llmway25限制不变。
- 本地四项旧auto/空值拒绝断言按新规格迁为一次调用成功、auto透传/空省略、响应low196及上传字节检查，提交`cc2cf6f`；其余22项保护不变。相同上游测试配旧registry为53通过/3失败，新registry56/56；C2PA案例两边均通过，不是新能力。
- 完整测试309 files / 4178 passed / 1既有skipped（含真实只读new-api smoke3/3）；Image2.5共98项、metadata15项通过。typecheck、两套Prisma validate、构建通过，lint0 error/93既有warnings。价格页构建仍因本地PG5433不可达进入已有降级，不冒称本批生产页面或真图验收。
- 通过后按规则dev→prod fast-forward并推送，作为待发布版本；本轮未登录VPS或部署，线上应用仍为上午`4413e61`。Image2.5/Batch继续关闭。上游注释承认低画质按xhigh计量，其“operator接受”不属于本项目用户授权；metadata字符串fixture也不能证明像素保真、官方签名或来源，禁止据此启用收费或宣传已验收。

## 生产发布 2026-09-15（#465，09:22 已上线）

- operator 明确「上线吧」后，`prod@047e64c` 已构建、隔离恢复验收并只切换 Portal；镜像 `sha256:0efc20216cc25f8585668d752f842621c27e5cb40f9cd62892e277f50f712ca9`。上节待部署为历史状态；后续纯文档提交不重建镜像。
- 09:22:20–09:22:35 切换，源站采样中断 8.124 秒；Portal restart count 0、日志 error 为 0，三项依赖身份/镜像/启动时间不变。77 条 migration 正常，无新增 migration/env/配置。
- 备份目录 `/opt/backups/silkroadai-portal/releases/upstream-20260915-011013/`，环境备份 `.env.bak.upstream-20260915-011013`，回滚标签 `silkroadai-portal-portal:rollback-upstream-20260915-011013`。真实隔离恢复及 14 项候选检查通过，临时容器/数据库/含密文件已清理；本次未回滚。
- 50/50 网络检查通过；13/13 用户持久 token 身份匹配，两类 UA 模型列表均 200；真实价格页、Kimi 只读预览、API/MySQL 四字典核验正常。29 模型、35 价格版本、6 档次、21 Key 及远端价格/计费选项不变，发布 jobs/writes/active/in_flight 为 0。
- Image 2.5/Batch 继续显式 false，生产调度器未关闭；本次未发布真实价格或收费调用。运维 SSH 使用独立连接，不复用用户隧道 master。完整证据见 [发布报告](docs/DEPLOY-2026-09-15.md)。

## 成本加价工作台（2026-09-15，dev 开发完成，未部署）

- `/admin/pricing` 新增保存上游报价、充值额度换算、上游倍率、自有加价、批量预览/发布工作台。完整成本独立存储，保存不修改 new-api 或客户售价；旧「批量填成本」更名「旧版参考成本」，保留实现并说明边界。
- 新 migration `20260915090000_add_pricing_cost_rules` 只增加成本草稿/版本历史两表、索引、约束和禁止覆盖历史的触发器。保存使用版本检查和既有发布协调锁；批量最多 30 条，一条失败整批回滚。
- 新 v2 发布意图聚合多模型字典写，沿用持久写日志、API/MySQL 双读和不确定请求保护。全部核验后目录同事务生效；v1 原签名与恢复继续可用。成本配置/版本/映射/规格纳入签名并在写前核对；多字典切换期间仍可能有短暂混合倍率，不宣称 new-api 原子改价。
- 普通文字输入输出和已配置同名固定图片 SKU 可按成本发布，固定 SKU 不改尺寸/渠道。缓存、多规格原生图片及视频保存/试算可用，但未验证的实际价格发布明确阻止；视频不会被强改成按秒扣费。固定图公开文档移除静态金额，指向当前价格页。
- 完整测试 313 files / 4307 passed / 1 既有 skipped（含真实只读 smoke），typecheck/构建通过，lint 0 error / 93 既有 warnings。隔离 PostgreSQL 16 的 14 项真实迁移/API/并发/回滚验证通过；53 张既有表行列摘要不变。浅色/深色浏览器验证成本保存刷新、文字/图片/视频试算及缺少持久化核验时拒绝预览。
- 本轮未登录 VPS、未部署或改变生产价格；用户既有 `.env`、`.idea/vcs.xml` 和未跟踪需求文档保持。回滚旧 worker 前必须处理完成 v2 发布意图与不确定写入；新增成本历史保留。详情见 [成本工作台报告](docs/COST-PRICING-WORKFLOW-2026-09-15.md)。

## 成本定价工作台生产发布（2026-09-15，14:06 已上线）

- operator 明确「做好并测试通过后直接上线」，持续授权已补入分支规则；上节未发布状态为开发阶段历史。`dev@b39681d` fast-forward 至 prod 并部署，镜像 `sha256:69896fe3eacebec7c3acc8b81ad65dc5fe1ef8c1e8dd967722f4399b58a37382`；后续文档提交不重建镜像。
- 313 files / 4307 passed / 1 skipped、typecheck、Prisma 和生产构建通过，lint 0 error / 93 既有 warnings。生产备份克隆完成17项主检查、2条成本真实保存及历史版本、文字+2K混合v2签名预览；只读代理阻止上游写请求，临时资源全部清理。
- 先迁移后切换：生产78条migration全完成、checksum一致；新增成本两表为空，历史保护trigger正常。14:05:56–14:06:11切换，失败样本首尾约6.8秒，Portal restart0、日志error0，PostgreSQL/new-api/MySQL身份和启动时间不变。
- 50/50源站公网、13/13持久token鉴权、两种UA真实模型列表、成本GET及API/MySQL价格双读通过。29模型/35价格版本/6档次/21Key和远端计费选项摘要不变，发布jobs/writes/active/in_flight均0；未填真实成本、未改价或收费。
- 备份目录 `/opt/backups/silkroadai-portal/releases/cost-pricing-20260915-033010/`，环境备份 `.env.bak.cost-pricing-20260915-033010`，回滚标签 `silkroadai-portal-portal:rollback-cost-pricing-20260915-033010`（旧应用047e64c）。有非终态v2任务或不确定写入时禁止旧worker回滚；新增表和历史保留。
- 普通文字输入输出、普通单价图片和现有固定图片SKU可按成本预览发布；缓存报价、多规格原生图片及视频真实价格发布仍受限制，视频当前仅保存与试算。生产调度器正常、Image2.5/Batch继续false，环境/Nginx/Cloudflare不变。完整结果见 [发布报告](docs/DEPLOY-COST-PRICING-2026-09-15.md)。

## Portal 分组一键清理生产发布（2026-09-15，16:10 已上线）

- 按持续部署授权发布 `prod@04868d4`，运行镜像 `sha256:78480acc3fe4ada4ac5cde3e3ea3ff39300b5d6f6be1a9e0d6ec36f9bffd2bf4`；后续纯文档提交不重建镜像。分组列表「删除」现在一次预览确认即可清理本档全部模型关联，空映射的启用模型自动下架；默认档替代在同一对话框选择。旧 DELETE 接口保护语义保留。
- 新入口只清理 Portal 分组与本 tier 映射，保留模型实体、其他档次、其他租户、价格/成本历史、已有 Key、用户 `allowed_tier_keys` 与客户倍率记录；不会修改 new-api。仅获准目标档次的客户需另行分配可用档次，不得清空最后白名单而意外放开权限。
- 完整分页渠道及分组选项核对区分 missing/present/unknown，隐藏分组和零倍率仍算存在；present/unknown 为提示，管理员可确认只清理 Portal。HMAC 预览绑定操作者、租户、目标、默认替代、模型/Key 身份状态及来源证据，十分钟过期；Serializable 事务内先取价格发布锁，全部清理/默认替代一起提交或回滚。
- 最终完整测试 316 files / 4387 passed / 1 既有 skipped、typecheck、两套 Prisma、格式和生产构建通过，lint 0 error / 93 既有 warnings。11 项本地真实 PostgreSQL/API 验证通过；生产备份克隆 19 项候选检查及真实 HTTP 的 3 个模型关联清理、1 个下架、默认替代通过，历史/Key/权限/倍率摘要保持，临时资源全部清理。
- 备份目录 `/opt/backups/silkroadai-portal/releases/group-retire-20260915-075852/`，环境备份 `.env.bak.group-retire-20260915-075852`；回滚标签 `silkroadai-portal-portal:rollback-group-retire-20260915-075852`（旧应用 `b39681d`）。16:10:43–16:10:58 切换，监测 25 样本/12 次失败，失败样本首尾跨度7.92秒，为约8秒观测失败窗口。
- 生产 78 条 migration 无变化、checksum 一致，Portal restart0/日志error0，三项依赖未重启，环境、九张目录/成本/价格/Key/倍率表和用户白名单摘要不变，发布 jobs/writes/active/in_flight 均 0。调度器正常，Image2.5/Batch 继续 false。
- 50/50源站公网检查通过；13/13客户非JWT持久token鉴权和user ID匹配、new-api计费13/13、拓扑异常全部0。普通与urllib真实Key模型列表均200/4模型，3条报价0mismatch；固定图片目录与new-api仍¥1/¥1.5/¥2，公开价格页21活动模型全部显示，两个关闭入口503。
- 生产新入口仅执行预览：匿名401、管理员200；「GPT-特惠反代」当前影响7模型/下架1，15 Key/14 active，canApply=true、无阻止项、来源present。没有生产 apply，没有实际删分组、改价或收费。
- 本次审计发现prepare的MySQL CLI默认latin1，JSON备份中文有损，导致6项raw hash与UTF-8驱动不一致。现场SQL二进制SHA与驱动raw一致，未发现价格差异；有损历史备份不可作为恢复源、未用于覆盖。四主价格字典已通过切换前候选无损canonical摘要与发布后API/数据库前后比较，附加中文配置仅能声称同CLI前后等价，不能泛称所有new-api选项逐字节不变。详情见 [功能与上线报告](docs/CHANNEL-GROUP-RETIREMENT-2026-09-15.md)。

## 分组删除同时撤销客户 Key（2026-09-16，09:29 已上线）

- 按持续授权发布 `prod@fd595f4`；镜像 `sha256:acd88e3dd1799f7c483c0dc4792e3385bf941ee3af0c9bbe13d1057ef300e858`，后续纯文档提交不重建。分组删除现在先持久化任务、逐把核对客户/token/group并撤销，管理记录缺失且旧凭据拒绝才确认；全部确认后才清理本档模型关联。其他分组/租户、余额及历史保留。
- 新migration `20260916010000_add_channel_group_retirement_jobs` 仅增加任务与Key状态两表；任务不存原始凭据。未完成任务与建Key、注册/OAuth首Key、迁组、目录和价格发布协调；平台历史null用户纳入，其他租户严格隔离。超时、缓存仍接受和远端成功后SQL失败可恢复；未知远端结果不能停止释放锁或回滚旧应用。
- 320 files / 4545 passed / 1既有skipped，typecheck/Prisma/构建/格式通过，lint0 error/93既有warnings。实PG协调7项、任务10项、注册/OAuth真实P2002故障9组核查及CUA流程通过；生产备份克隆22项通过，零Key真实HTTP任务完成后临时资源清理。真实客户Key撤销未作为上线测试执行。
- 备份目录 `/opt/backups/silkroadai-portal/releases/group-key-revocation-20260916-011953/`；环境备份 `.env.bak.group-key-revocation-20260916-011953`；回滚标签 `silkroadai-portal-portal:rollback-group-key-revocation-20260916-011953`（旧应用04868d4）。生产79条migration全部完成，09:29:42–09:29:58切换，失败样本跨度7.92秒；Portal restart0/日志error0，依赖未重启。
- 50/50网络检查、13/13持久授权、两类UA模型列表200/4模型、API/MySQL价格双读通过。九张既有业务表/客户白名单/环境保持；29模型35价格版本5分组21Key、11项配置UTF-8原始字节不变。历史已删除档次仍有14把active Key，为已知遗留状态，不得误报拓扑异常全0。
- 新入口生产仅preview，2把目标Key均ready、默认替代保护正常；两张新任务表为空，未撤销任何生产Key。已删除的GPT特惠分组遗留Key范围问题尚未获答复，不自动批量撤销。入口为「删除任务与遗留 Key」；详细证据见 [功能与发布报告](docs/CHANNEL-GROUP-KEY-REVOCATION-2026-09-15.md)。

## 遗留 Key 自动识别发布（2026-09-16，11:24 已上线）

- 按持续授权发布 `prod@cb8aa91`，镜像 `sha256:c017bf2edc931a77a4fe00001b9d93a2ab0cb9da277d9496d8285704538812f5`；后续纯文档提交不重建。遗留Key清理不再手填已删除group，按持久客户/token绑定读取当前归属并展示确认；匹配历史冲突、多组、别的启用档占用或身份未知均阻止。
- 全远端记录缺失时走签名绑定的archiveOnly任务，重新确认客户身份/记录缺失/凭据拒绝后只归档，不发DELETE；重现或缓存仍接受不得完成。普通历史任务兼容。无migration/env/new-api源码/价格配置变更，79条migration保持。
- 首轮生产克隆捕获平台固定UUID被RFC版本校验拒绝，增加平台常量精确兼容和三项红→绿回归；首轮未切换。最终320 files / 4639 passed / 1既有skipped，类型/Prisma/构建/格式通过，lint0 error/93既有warnings；实PG合成HTTP7场景、最终克隆23项通过。
- 最终备份 `/opt/backups/silkroadai-portal/releases/orphan-auto-20260916-031652/`，环境备份 `.env.bak.orphan-auto-20260916-031652`，回滚标签 `rollback-orphan-auto-20260916-031652` 对应旧运行fd595f4。11:24:06–11:24:21仅切换Portal，13/25失败样本跨度8.424秒，restart0/日志error0，依赖未重启。
- 50/50网络、13/13持久授权、两类UA模型列表200/4模型、价格双读通过。九表/环境/白名单及11项计费选项UTF-8原始字节保持；29模型35价格5分组21Key不变。真实自动预览200：`gpt特惠分组 → GPT-特惠反代`，15Key=14ready+1already_absent，canApply=true，来源current_keys（不冒称历史原名证明）。任务表仍0，未实际清理这批Key，14活动遗留Key仍保留。详见 `docs/ORPHAN-KEY-AUTO-DISCOVERY-2026-09-16.md`。

## 上游集成 2026-10-25（开发候选，发布结果另记）

- 用户确认继承上游功能并保留LLmRoute定制；固定上游48f914ba的55提交先出逐提交报告，再在dev合并。33个冲突逐文件三方审计，原回退标签backup/pre-upstream-clean-20261025保留。
- 模型广场采用上游vendored前端，许可证/原MIT来源/版权说明随上游保留；不修改new-api后端源码。实际两入口共用新广场，Portal当前目录、明确分组及完整人民币报价不被上游原始倍率/最低价/旧缓存覆盖。
- Key到期能力接入，有限额度默认关闭；保存失效Key设置不自动重新启用，避免覆盖new-api后台停用。空版本new-api先只读探测PAT能力，明确缺路由才legacy+proof，不能猜版本并重签。
- 新回调、自动对账、Gemini内部适配器默认关闭；视频提交默认不重发；充值/赠送、GPU产品、现有渠道规格和Seedream Pro既有阈值保留。详细开关、测试取舍与回滚限制见docs/UPSTREAM-SYNC-2026-10-25.md。
- 最终源码候选完整测试6261 passed / 3 skipped / 0 failed，类型/lint0error/构建通过；真实new-api只读smoke已用当前凭据在隔离代理中通过，不执行收费调用或凭据迁移。正式发布结果见下一节。

## 上游 55 提交发布与主机恢复（2026-10-25）

- 已于北京时间15:52上线应用`5a0e613e`，运行标签`silkroadai-portal-portal:release-5a0e613e`；VPS manifest digest为`8cc5be5ce4ff0a877e994010e501e4e951c7e71cc9e41787437d2ee1692e8296`，配置digest为`c05d9ac2c098b39b63e85065e704baef39683e0dd09308f8b08d94cd71fcea40`，18层及配置字节已核验。后续文档/测试提交不重建应用镜像。
- 生产构建期间曾发生服务失联；软重启未恢复，经operator单独授权的一次硬重启后恢复原站并逐表核对数据，再继续发布。具体根因尚未确认，不能断言OOM。**现役4GB生产VPS不再执行重型编译**；使用独立原生amd64构建、校验产物后仅load与`--no-build`发布。
- 新完整CI全部通过；克隆库86→88迁移、17表旧记录保留、41模型/69份报价及权限拒绝通过。生产两迁移成功，88 applied/0活动unfinished，1条旧rolled-back历史保持。3个存量opaque授权通过身份核对，真实Key公网模型列表200。未做收费生成或支付验收。
- VPS项目目录`/opt/silkroadai-portal`是归档而非Git checkout；prod源码在`/opt/llmroute-portal-source.git`。当前Portal使用`/opt/llmroute-releases/5a0e613e/source/docker-compose.prod.yml`和`/opt/llmroute-releases/5a0e613e/release.json`，project directory仍为原项目目录。保持原环境、端口、卷、网关优先级和new-api后端；Nginx仅增加Gemini内部入口公网404。
- 最新发布前备份`/opt/backups/silkroadai-portal/releases/upstream-final-20261025-073943/`，已在operator Mac保存0700/0600副本并验证SHA256/gzip。旧镜像`release-2445fe88`及`rollback-upstream-final-20261025-073943`回退标签保留；回退应用保留新可空列，不为回退代码恢复整库覆盖后续交易。
- 新有限Key额度、Enterprise callback/reconcile、Gemini内部适配器及原Batch/Image2.5继续默认关闭。候选容器、克隆库和候选凭据已清理，只读代理停止；故障构建器保持stopped/restart=no，缓存暂留取证，未删除业务卷。
- 完整证据和回退命令见`docs/DEPLOY-UPSTREAM-2026-10-25.md`；故障与数据恢复边界见`docs/PRODUCTION-RECOVERY-2026-10-25.md`。公网切换采样间隙10.443秒，Portal restart0；本次正式切换未再次重启new-api、两PG或Redis。

## 模型卡片排版修复发布（2026-10-25，19:57）

- 当前运行应用更新为`04f0bdf1`，标签`silkroadai-portal-portal:release-04f0bdf1`；VPS manifest为`6e2cea14a804a9aba934421f39a4d0f1b1e8e2c29cf929bc41649b2dab0b5c28`。仅修改前端布局：卡片共享内容行、按列表容器宽度排布、价格间距及窄屏页脚换行；报价/授权/计费计算未改。
- 完整6258项非联机测试、类型、lint0error、本机及独立原生amd64构建通过。线上20卡片价格和金额纵向偏差0px，390px无横向溢出。生产业务摘要、环境和88条迁移保持，Portal restart0，依赖未重启。
- 活动Compose文件为`/opt/llmroute-releases/04f0bdf1/source/docker-compose.prod.yml`与`/opt/llmroute-releases/04f0bdf1/release.json`；project directory/env位置不变，继续`--no-build --no-deps --pull never`只发布Portal。
- 最新备份`/opt/backups/silkroadai-portal/releases/model-layout-20261025-113233/`；旧应用5a0e613e与回退标签`rollback-model-layout-20261025-113233`保留。先前停用的临时BuildKit已保存日志/配置/4个元数据DB后清理，业务卷与其他构建器未动；取证文件在`upstream-final-20261025-073943/failed-builder-forensics/`。
- 详情见`docs/MODEL-CARD-LAYOUT-2026-10-25.md`。后续文档/构建流程提交不重建应用镜像，禁止再在这台4GB生产VPS重型编译。

## 客户官方价专属倍率（2026-11-19，已发布）

- 运行应用源 `4f5bdff04781e7507254ebb85297841bddf95cfa`，镜像 `release-4f5bdff0`；生产 94 applied、0 unfinished，保留 1 条既有 rolled-back migration。完整版本、验收与切换中断记录见 `docs/RELEASE-CUSTOMER-PRICING-2026-11-19.md`。
- 客户专属价按官方参考乘客户倍率，模型规则优先于客户分组规则，不叠加公开倍率；无新规则时保留原公开价或旧客户倍率。用户端标识固定为「专属倍率:0.2x」。发布本身未调整任何客户价格或 Key，未做收费调用。
- 通过 new-api 原生内部模型组及渠道副本执行，继续禁止改 new-api 源码。type61 仅支持静态 Key 安全复制；封装登录凭据必须拒绝或按明确恢复流程处理，不能读取/持久化供应商 Key。
- 新绑定生效后，禁止直接回滚不认识这些绑定的旧 Portal。必须先恢复/撤销并核对原生配置，或执行两侧一致性恢复。
- 后续部署必须先将 Nginx 接入已验收的临时实例，再排空旧主实例。禁止直接让唯一入口等待 630 秒退出宽限；本次曾因此发生约 7 分半中断，16:08:01 恢复入口，16:12:31 回到正式主实例。具体步骤以当前运维手册为准。
