# AIGAS Seedance 火山视频目录扩展（2026-12-19）

## 范围与来源

只读核对 AIGAS `GET /api/pricing`，按 `vendor_id=8`、`tags` 含视频、支持 `openai-video`、开放给 `default` 组且 `billing_mode` 为 `per_second` 或 `per_request` 筛选。此次快照版本为 `f67279ee4584df778ca0dbe4c78f0429`：**47 个按秒型号、6 个按次型号**。

此前 `deploy/newapi/aigas-seedance.mjs` 声明了 35 个按秒型号，其中 33 个仍在此目录快照中，另有两个 720p Flash SKU 已不在上游筛选结果中：`sd-2.5-flash-720P`、`sd-2.5-flash-720-novideo`。现已删除这两个过期声明；再补入缺失的 14 个按秒和全部 6 个按次型号后，两个插件合计与快照中的 53 个型号一一对应，互不重叠。快照不代表实时可用性。

## 本次代码接入

- [按秒插件](../deploy/newapi/aigas-seedance.mjs) `aigas-seedance` 0.3.1 声明 47 个按秒型号，使用 `seconds`。原组「SD特惠」映射 33 个 SKU、43 种参考视频与分辨率组合。新增 14 个按秒 SKU 可推导单一分辨率，暂存等候采购核验。
- [独立按次插件](../deploy/newapi/aigas-seedance-per-call.mjs) `aigas-seedance-per-call` 1.0.1 声明下列六个原名型号，使用 `openai_video` 异步任务协议。提交预估与成功结算均报告 `calls=1`，同一任务计一次。时长和分辨率只校验生成规格。`sd-2.0-720-900` 只支持 15 秒且至少提供一张参考图。
- 两个插件按型号校验画幅与水印，并检查时长、请求型号、参考素材类型及非空地址。排队、处理中和失败的轮询均跳过最终用量。失败退款由 new-api 处理。
- 仅主站在分组、渠道、Key 范围、目录和实际生效的按次售价均通过核验时允许调用。代理站暂不开放。无价、错组、渠道混用或价格不一致时不按普通模型价格兜底。Portal 不直接请求供应商。
- 旧版 Flash 720p 两个 SKU 仅用于历史查询、归属校验后下载、日志与毛利归并。渠道 21 查询到两款各 4 和 9 笔历史成功任务，均按 `sd-2.5-flash` 展示。按次 `sd-2.5-flash-720anci` 单列。`sd-2.5-限时特价` 两个型号继续保留。

新增的按秒 SKU：

```text
sd-2-vip-1080-novideo
sd-2-vip-4k-novideo
sd-2.5-4K-novideo
sd-2.5-官方版-1080p
sd-2.6-1080
sd-2.6-1080-novideo
sd-2.6-4k
sd-2.6-4k-novideo
sd-2.6-720
sd-2.6-720-novideo
sd-2.6-flash-1080
sd-2.6-flash-1080-novideo
sd-2.6-flash-720
sd-2.6-flash-720-novideo
```

新增的按次 SKU：

```text
sd-2.0-720-900
sd-2.0-720P-官转版
sd-2.5-480-fixed
sd-2.5-720-301010vip
sd-2.5-flash-720anci
sd-2.6-flash-720-fixed
```

## 按次接入和定价顺序（需另行执行）

1. 先核对现有渠道、模型别名、分组、在途任务及 Key 白名单。在 new-api 单独安装并启用按次插件，检查这六个型号的用量定义只有 `calls`，类型 `number`、单位 `count`。不要把六个型号追加到按秒插件或原渠道。
2. 在 new-api 配置唯一可用分组「SD特惠-按次」，`GroupRatio` 为数字 `1`。新建专属任务插件渠道，只绑定该组、上述插件和完整六个型号，按原名透传，不设置别名或跨组重试。供应商凭据在受控配置中单独录入，不复制导出旧渠道密钥。按次型号不可出现在其他启用渠道的 `models` 或别名映射中。
3. 在 Portal 同步分组并预览目录变化，核对渠道唯一、分组单位为 `call`、非默认档，确认后同步。新分组按精确名称初始化单位；已有同名档位需人工核实，未启用时先确认启用。无价型号应生成待定价草稿，不对客展示。
4. 在「价格与毛利 → 模型定价 → 统一定价 → 模型与规格价格 → 按次计费」选该组，先逐个录入已核实的采购价（元/次），再设置固定售价，或在采购价齐备后按分组加价。无加价规则时只录采购价不会改售价。首个售价发布成功只激活对应型号，其余无价型号仍为草稿。
5. 每个 SKU 的插件表达式为 `tier("base", u("calls") * K)`。倍率为 1 时，`K = 人民币每次售价 / USD_TO_CNY_RATE`；该参数是 new-api 技术计费单位到人民币的换算，不是真实美元汇率。售价必须为可精确结算的正数。保存时带配置版本，核对持久配置和运行表达式，再写目录价格。生产改价时同步维护本地价格台账，区分上游报价、采购录入值和真实扣款。

### 未确认发布

按 SKU 查 `admin_audit_logs` 的 `seedance_call_price_intent`，核对版本、档次、渠道、前后价格及时间。终态记录 `seedance_call_price_confirmed` 或 `seedance_call_price_rejected` 的 `target` 指向这条 intent 的 ID。若缺终态，后续同型号售价写入会被拦截。应先查原请求的服务端终态，对照 new-api 持久配置、运行值及 Portal 目录、待定价映射和规则记录，按实际差异处理；不能靠一次回读宣告成功、直接解锁或重放请求。

## 主站任务日志视图（2026-12-21 隔离验证）

[通用模板](../deploy/newapi-customer-video-logs.sql) 同时纳入代理平台 `llmroute_partner_aigas` 和 `llmroute_partner_seedance`。本批主站只需在 `customer_tasks` 的原有筛选条件末尾追加一个分支。下列只读查询根据 PostgreSQL 15 已核对的视图定义生成候选 SQL，供发布前审核。摘要取自固定 `search_path` 下的 `pg_get_viewdef`，返回零行时需重新比对当前定义。

```sql
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog;
WITH source AS (
    SELECT pg_get_viewdef('portal_sd_video.customer_tasks'::regclass, true) AS definition
)
SELECT 'CREATE OR REPLACE VIEW portal_sd_video.customer_tasks WITH (security_barrier = true) AS '
       || rtrim(definition, ';')
       || $filter$ OR (t.platform = 'aigas-seedance-per-call' AND t."group" = 'SD特惠-按次');$filter$
       AS candidate_sql
FROM source
WHERE md5(definition) = 'cb2d54000c73bc1afcee75f5f4e39fc7';
COMMIT;
```

隔离库按线上定义及只读角色权限建立基线，插入 28 条合成任务。候选连续应用两次，原 9 条日志逐列一致，新增 10 条对应六款按次、其他账户和不同状态。按账户和任务号查询时只返回所属任务，失败和未完成任务无成片地址。按次的 `output_seconds` 为空。额度耗尽 Key 使用的 `delivery_tasks` 仍仅含原 6 条按秒样本。两份视图均有 `security_barrier`，只读角色访问底表、写入视图均被拒绝。

## 开放前置条件

2026-12-20 的六款隔离实扣与成片验收详见本地私有价格台账。2026-12-21 的插件修订在断网的 `llmroute/new-api:v1.0.0-rc.51-llmroute.5-amd64` 镜像中通过原生校验和 2,556 项回放（主站按秒 1,194、主站按次 168、代理按秒构建产物 1,194）。Portal 相关 32 个测试文件共 1,076 项通过，类型检查通过。

生产待办包括核准六款售价、检查实际渠道与基线、配置独立分组和插件、审核主站日志视图、核对结算与交付。正式配置和收费测试均需授权。任务超时先按 Request ID 或任务 ID 查终态，交付失败只重试交付。

目录把 `sd-2-vip-4k-novideo` 报为 `720p`，尽管名称和描述写了 4K；插件暂按目录规格限制为 720p，需在实测或供应商确认后再决定是否调整。
