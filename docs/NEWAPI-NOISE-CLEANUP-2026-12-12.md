# new-api 缺价噪音清理执行记录（2026-12-12）

状态：计划内清理与最终只读验收已完成。19 个渠道 / 75 处关联已清理，两条 Portal 模型已停用；23:18:13 最终快照与清理前严格比较通过，两把图片 Key 的内网/公网模型列表共四次检查均为 200。预警由 431 降至 360，未归零。后续只读核查已精确分类为 359 项计费单位为空、1 项表达式不兼容，尚未修改这些配置，见 [剩余提示核查](NEWAPI-REMAINING-PRICE-WARNINGS-2026-12-12.md)。期间曾短暂新增、随后移除一条非目标 Key，其来源未能确认，差异证据已保留。

需求来源：[原需求文档](2026-12-12-newapi缺价噪音清理-需求文档.md)。用户已明确授权执行指定清理及 Portal 两条模型停用；无需重复确认相同操作范围。

## 当前生产核对

- 目标主机 `llmroute-new`（DS7898），实际 hostname 为 `DS7898`。
- Portal 运行镜像 `llmroute-portal:cff0b61e73f6ce5de69dacac311aba47d094bdc6`；new-api 返回版本 `v1.0.0-rc.51-llmroute.3`。
- 需求表内 19 个渠道 ID、名称、启用状态及目标模型成员关系全部匹配：17 个不同模型名、75 处渠道模型关联。每个渠道移除后仍有其他模型。
- 19 个目标渠道的 model_mapping 为空；所有已读取渠道的映射均未涉及这些目标模型名。
- Portal 中目标模型共 8 条，只有 `gpt-image-2.5-flare`、`gpt-image-2.5-sunburst` 启用，两者现有映射均为渠道 29。另 6 条停用，其余 9 个名字未出现在目录。
- 近 14 天目标模型消费日志中，仅 `gpt-image-2.5-sunburst` 有 1 条记录，渠道 29，时间为北京时间 2026-12-09 11:07:29；未发起新生成请求。
- Portal 表内仅找到 1 把该图片档次的 active 客户 Key（new-api token ID 739），调用内网 new-api 和公网 `api.llmroute.club` 的 GET `/v1/models` 均为 200，均列出 `gpt-image-2`、`gpt-image-2.5-flare`、`gpt-image-2.5-sunburst`。其 new-api 元数据为 status=1、unlimited_quota=true、expired_time=-1、无模型限制。
- 第二把为同用户的 Portal 内部图片 token（ID 740，`portal-internal-gpt-img通用分组`），不是第二把客户 Key。清理前两把 token 的内网及公网 GET `/v1/models` 共 4 次均为 200、模型列表相同；均为 status=1、无限 token 配额、永不过期、无模型限制。通过现有用户 PAT 读取既有内部 Key，仅在容器内存中用于检查，没有轮换或落盘明文。

## 同步预览前后对比

通过生产 POST `/api/admin/newapi-sync?dryRun=true` 得到 HTTP 200、dryRun=true、blocked=null。未调用实际同步接口。

| 项目       | 清理前 | 清理后 |
| ---------- | -----: | -----: |
| 缺价类预警 |    431 |    360 |
| 将上架     |     21 |     21 |
| 导入待定价 |     19 |     10 |
| 映射更新   |     16 |     16 |
| 价格更新   |     24 |     22 |
| 明细项目   |     80 |     69 |

预警展示的首批原因已是“Portal 档次尚未设置统一计费单位”。启用档次中 23 个 billing_unit 为空、6 个为 token、2 个为 second。生产版本 readSyncPrice 在显式收到 null billing_unit 时直接返回该原因，因此不能沿用原文档“删除 17 个名字即可让全部预警归零”的结论。尚未逐一分类全部 431 项。

本次授权清理仍可解决这批不售模型的渠道残留；其余档次计费单位属于另一个配置问题，未擅自设置，也未补价格。

原需求根因段分类亦需校正：删除清单为 12 个 GPT 系名字/56 处关联和 5 个 Claude 名字/19 处关联；不是“15 个 GPT 系/60 + 3 个 Claude/15”。删除清单本身合计 17/75 正确。两个 Opus 名字的单独缺价原因尚未重新分类。

## 已保存备份与完整性

服务器端私有目录：`/opt/backups/llmroute-operations/newapi-noise-20261212/`，目录权限 0700，JSON 权限 0600。

- `before.json`：渠道配置投影、计费/分组配置、Portal 模型、价格、档次、脱敏 Key 元数据及预览。
- `preflight.json`：逐渠道删除/保留清单、只读 Key 检查及消费记录摘要。
- `plan.json`：从需求表提取的精确清理清单。
- `SHA256SUMS`：上述三份文件校验值。

```text
99a7d0e04bbb71d49a77fcf6ebc18f423ed55f5561edac3f680eae44baad2637  before.json
b0d0b982acb49eb6983843e80fd433475ddf6269c2cb7f891e799055ead1ca94  preflight.json
8e0b130987e333f0d62f10d70528b6cecf53fd0919c46b2d13f02ede046c480c  plan.json
```

这些是本次精确配置回滚材料，不是完整数据库灾备。未保存供应商 Key、管理凭据或客户 Key 明文到上述文件；文件仍含内部配置/价格，不应公开。

Mac 副本 `~/Backups/LLmRoute/operations/newapi-noise-20261212/` 已于本轮成功完成传输，`before.json`、`preflight.json`、`plan.json` 三项 SHA256 全部通过。清理前 22:44:53 再次全量核对渠道、选项、Portal 模型/价格/档次/Key 元数据，均与备份一致。

一次性操作脚本在本机 `/tmp/llmroute-noise-cleanup-20261212/cleanup.cjs`，清单同目录 `plan.json`。修正后的续执行脚本已传至服务器备份目录 `cleanup-resume.cjs`，SHA256 已验证为 `027952b6ce058963085f7410ba12c57db594ed470140e351f0d32d55a60c061f`。脚本支持 `audit`、`resume`、`verify` 等模式；任何续执行前必须先查执行日志，不能盲目再次 apply/resume。

## 已执行步骤与中断点

以下均为北京时间：

- 22:46:19，经 Portal 现有事务管理 API 将 `gpt-image-2.5-sunburst`、`gpt-image-2.5-flare` 的 `enabled` 改为 false，响应确认成功。价格历史与映射保留。
- 同时渠道 29 经 new-api API 删除 7 个目标名字，回读仅保留 `gpt-image-2`。
- 首个渠道回读触发保护停止：操作脚本将原 `model_mapping=null` 以空字符串发送，new-api 保存为 `""`。映射内容依旧为空，其他渠道字段未变化。22:46:49 快照核对仅发现上述模型列表、空映射表示以及两条 Portal 状态变化；选项、价格、档次和 Key 元数据未变化。
- 后续脚本已修正为不传 `model_mapping`，其余 18 个渠道仅提交 id/models/group；渠道 29 的空映射差异单独记录。续执行先验证部分状态和原 5 条日志，避免重放两条 Portal PUT 和渠道 29 PUT。
- 修正脚本上传及哈希确认后，发出了复制到容器并执行 `resume` 的 SSH 命令；SSH 退出 255，无输出。**是否执行到后续渠道尚未确认**，不能把无输出当作未执行。
- 标准 SSH control socket 随后消失，直连/独立连接/本机现有代理均握手或连接超时。同期公网登录页返回 HTTP 200。已请 operator 恢复 SSH；没有证据认定服务器业务故障。

## 23:00 续执行结果

- operator 恢复 SSH 后，读取原日志确认仍只有两条 Portal 停用和渠道 29 PUT，容器脚本仍为旧版本，没有上次续执行记录。
- 核对服务器 `cleanup-resume.cjs` 的 SHA256 与本机一致，复制至容器并通过语法检查。`resume` 先验证原 5 条日志、所有渠道和目录的部分执行状态，以及选项/价格/档次/Key 元数据与备份一致，然后才继续。
- 剩余 18 个渠道逐个 PUT、逐个回读比较均通过：31/32/33/34/35/36/37/38/39/40/41/45/46/47/48/53/51/54。合计包括渠道 29 在内，19 个渠道、75 处关联完成，`apply-result.json` 时间为 `2026-12-12T15:00:08.087Z`（北京时间 23:00:08）。
- 随后执行 `verify`，先保存 `after.json`。全部渠道模型列表精确符合预期，17 个目标名字在所有渠道中无残留；渠道数不变；选项、Portal 价格和档次对比通过。渠道 29 的空映射表示差异已单列。
- 验证在 Portal Key 元数据全表比较处停止：`Unexpected difference tokens`。由于这一检查发生在最终目录逐行比较与 `keyChecks` 之前，不能声称最终目录全量对比或两把 Key 的清理后检查通过。两条 Portal 停用已由写入响应和 resume 前的状态对比确认。
- 读取 Key 差异的 SSH 命令未返回，连接退出 255；标准 control socket 再次消失，重连超时。公网管理 API 的只读预览/目录请求返回 403，未取得额外验收数据。没有为此更改认证或入口配置。

## 中断时的验收待办（现已完成，见下一节）

1. 不再执行 apply/resume，清理写入已经完成。先读取 `after.json` 与 `before.json` 的 token 差异，区分新增、删除和字段变化，调查来源；不要把并发变化直接当作本操作修改，也不要忽略未知差异。
2. 执行两把图片 Key 的清理后内网/公网 GET `/v1/models` 检查，应保留 `gpt-image-2`；比对远端 token 状态、分组、配额模式、有效期和模型限制。检查目录仅两条 enabled/updated_at 变化。
3. 读取/重新生成 dry-run，记录实际告警变化和目标模型是否还有待更新草稿项。原 431 项告警的剩余计费单位问题不纳入本次改价范围，未点击“确认同步”。
4. 将最终快照、日志、Key 检查和验收结果复制到服务器私有备份目录，再传至 Mac 校验。清理前备份已经两端校验通过，清理后证据目前仍在 Portal 容器工作目录。

本轮未执行实际目录同步、价格/分组/token 修改、SQL 写入、源码部署、业务重启、提交或推送；没有真实收费推理验收。现有清理前 GET `/v1/models` 验证只证明鉴权和模型列表，不能替代图片生成验收。

## 最终验收与差异解释（23:18–23:22）

- Clash 直连规则加载后恢复 SSH；没有再次执行 apply/resume，也没有重放清理写入。
- 原 `after.json`（23:00:22）对比清理前快照，仅新增 token 992：Claude Kiro 档次、disabled、限制模型 `claude-opus-5-5`。原有 token 无删除、无字段变化。23:18:13 新的 `final-snapshot.json` 中这条记录已不存在，token 元数据全表重新与原始备份完全一致。
- 没有操作该 token，也没有以“允许任意 token 变化”放宽验收。读取目标相关管理员审计记录为空，无法确认这次临时新增/移除的操作来源；不能断言为客户行为，也不能归因于本次清理。`token-drift-evidence.json` 保存中间差异。
- 在保留原始 `after.json` 的前提下，对 `final-snapshot.json` 执行原 verify 的严格比较：19 个目标渠道精确符合预期，75 处关联被移除，17 个模型名在所有渠道中无残留，渠道总数不变。渠道 29 的 `model_mapping: null → ""` 仍作为已知空映射表示变化单列。
- new-api 分组/计费选项、Portal 价格/档次/Key 元数据不变；全部目录逐行比较仅两条目标模型的 `enabled=false` 与对应 `updated_at` 变化。其余模型及非目标渠道均不变。
- Token 739（客户 Key）和 740（Portal 内部 Key）在内网 new-api 与公网 `api.llmroute.club` 的 GET `/v1/models` 四次均为 HTTP 200，列表均仅 `gpt-image-2`。状态、分组、配额模式、有效期、模型限制与清理前一致。
- 清理后 dry-run 为 360 项缺价预警，`blocked=null`；不是原需求预期的归零。所展示的首批原因仍为“Portal 档次尚未设置统一计费单位”，未逐项分类全部预警，未设置单位或价格。
- 验收脚本最初用子串匹配统计到 19 条“目标预览项”，其中错误包含 `gpt-6-astra` 等合法名称。补充检查改用完整模型 slug，精确结果为 5 条 update：`gpt-image-2.0/2.5/2.6/2.6-flare/2.6-sunburst`。这些是已停用模型的历史待定价草稿清理建议，after 均为“没有渠道映射、状态未上架”；不是目标模型仍在可售渠道中。原始结果未覆盖，准确分类见 `verification-supplement.json`。

## 最终证据备份

服务器与 Mac 私有备份目录中均已保存并完成 SHA256 校验：

- 第一组：`after.json`、`apply-result.json`、`journal.json`、`key-checks-before.json`、`resume-baseline.json`、`image-group-tokens.json`，对应 `SHA256SUMS.after`，六项全通过。
- 最终组：`final-snapshot.json`、`final-verification.json`、`key-checks-after.json`、`token-drift-evidence.json`、`verification-supplement.json`，对应 `SHA256SUMS.final`，五项全通过。
- 目录权限 0700、上述数据及校验文件 0600；清理前的三个文件和原始校验清单保留。
- 两次证据传输分别为 2,216,072 字节 / 17.53 秒与 1,129,981 字节 / 11.83 秒，均通过新建的 DIRECT SSH 连接完成。

SSH 配置、持续性测试与验证边界见 [SSH 直连配置记录](SSH-DIRECT-2026-12-12.md)。本轮仅验证鉴权和模型列表，未执行收费图片生成；360 项剩余预警、临时 token 来源和长期 SSH 稳定性均不能据此认定已解决。
