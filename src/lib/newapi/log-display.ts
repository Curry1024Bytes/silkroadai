/**
 * 客户日志【展示层】纯helpers —— 折叠重试中间失败 + 错误文案脱敏。
 *
 * 客户看到的调用日志会被三类"中间失败"噪音污染:
 *   1. new-api 内部 failover:同一请求多次尝试用【同一 request_id】记多行(失败渠道 + 成功渠道);
 *   2. proxy 尺寸重试(#224):是【新 request_id】;
 *   3. image-adapter 守门拒(#317 起):按张计费渠道只接盈利档,其余一律 503 让 new-api 换渠道。
 * 折叠后只保留最终结果;并把错误文案脱敏(隐藏 adobe / we-token 等上游来源)成友好中文。
 * 纯函数、client-safe、无副作用 —— dashboard 页 + /logs 页 + /api/portal/logs 都复用。
 */
import { isAigasSeedanceCallModel, pluginCallPrice } from '@/lib/aigas-seedance-call';
import { pickMessages, type Locale } from '@/lib/i18n';
import { logsMessages } from '@/lib/i18n/messages/logs';

/**
 * 该失败行是不是 image-adapter 的内部 failover 信号(客户不该看见)。
 *
 * 适配器(ch154 ominiapi 按张计费)priority 最高 → **全站 97% 的 gpt-image 请求先打它**,
 * 非盈利档(1k / 2k-低质)当场 503 让 new-api 换 azure 渠道 —— 客户照常拿到图,但 new-api
 * 会为这次尝试记一条 type=5。08-04 单日 **42.6 万条**,把客户日志页刷屏。
 *
 * 只认适配器独有的 `other.error_code === 'upstream_unavailable'`,不会误伤别的 5xx。
 * 规则 1(request_id 配对)理论上能吃掉它们,但**依赖失败行与成功行落在同一取数窗口**:
 * dashboard 分开取 type=2 / type=5(150 / 50 条),这类噪音把 50 条错误位全占满、对应成功
 * 却在窗口外 → 折叠不掉。所以这里改成不依赖分页的无条件规则。
 *
 * 安全性:实测抽样 500 条中 94% 有同 request_id 的成功行(本就该藏);剩余 6%(全渠道都失败)
 * **100% 在别的渠道另有同 request_id 的错误行** —— 那条带真实原因(内容安全 / 坏图)且已被
 * sanitizeLogContent 友好化,所以藏掉本行不会让客户失去唯一解释。
 */
function isAdapterFailoverNoise(other: string | null | undefined): boolean {
    if (!other || !other.includes('upstream_unavailable')) return false; // 快路径:绝大多数行直接跳过 JSON.parse
    try {
        return (JSON.parse(other) as { error_code?: unknown }).error_code === 'upstream_unavailable';
    } catch {
        return false;
    }
}

/**
 * 折叠"失败了但重试 / failover 成功"的中间失败行。规则:
 *   1. 失败行的 request_id 出现在成功集合里 = 该请求最终成功 → 藏掉失败行(new-api failover);
 *   2. 失败行是 "size must use"(proxy 尺寸重试)且同期(180s 内)有成功 → 藏掉;
 *   3. 失败行是 image-adapter 守门拒(见 isAdapterFailoverNoise)→ 无条件藏掉。
 * 真失败(内容拒绝等,独立 request_id、无对应成功)照常返回。仅影响展示,不改计费 / 结果判定。
 */
export function collapseRetriedFailures<
    S extends { request_id: string; created_at: number },
    E extends { request_id: string; created_at: number; content: string; other?: string | null },
>(consume: readonly S[], errors: readonly E[]): E[] {
    const succeededRids = new Set(consume.map((l) => l.request_id).filter(Boolean));
    const successTimes = consume.map((l) => l.created_at).sort((a, b) => a - b);
    const hasSuccessWithin = (t: number, sec: number) => successTimes.some((st) => st >= t && st <= t + sec);
    return errors.filter((e) => {
        if (e.request_id && succeededRids.has(e.request_id)) return false; // failover 中间失败
        if (/size must use/i.test(e.content) && hasSuccessWithin(e.created_at, 180)) return false; // proxy 尺寸重试
        if (isAdapterFailoverNoise(e.other)) return false; // image-adapter 守门拒
        return true;
    });
}

/** 客户日志错误文案脱敏 + 友好化:隐藏上游来源(adobe / we-token / zhiyunai 等),把常见错误映射成
 *  客户能看懂、能行动的文案(`locale` 决定中 / 英,默认中文)。仅作用于【展示】,不改计费 / 真实结果判定。
 *  服务端调用,原文不进浏览器。 */
export function sanitizeLogContent(content: string, locale: Locale = 'zh'): string {
    if (!content) return content;
    const t = pickMessages(logsMessages, locale).sanitized;
    const c = content.toLowerCase();
    if (/image_unsafe|content rejected|appear to be unsafe|safety system|content_policy|\badobe\b/.test(c)) {
        return t.unsafe;
    }
    if (/size must use|invalid size|must be multiples of 16|edges must be multiples/.test(c)) {
        return t.badSize;
    }
    if (/负载已饱和|overloaded|do request failed|temporarily unavailable|no available channel|\b429\b/.test(c)) {
        return t.busy;
    }
    return content.replace(/\b(adobe|we-token|zhiyunai|nexaxis|amutes|vakv|midou|czeq)\b/gi, t.upstream);
}

/** 名字看着像不像生图模型(粗粒度启发式)。仅当日志行缺 `other`/model_price 时,`isPerImageBilled`
 *  拿它兜底。client-safe 纯字符串匹配(不引 server-only 的 import-catalog)。 */
export function isImageModel(model: string): boolean {
    const m = (model || '').toLowerCase();
    return m.includes('image') || m.includes('dall-e') || m.includes('imagen');
}

function logPricing(other: string | null | undefined) {
    if (!other) return null;
    try {
        return JSON.parse(other) as { model_price?: unknown; billing_unit?: unknown } | null;
    } catch {
        return null;
    }
}

export function parseModelPrice(other: string | null | undefined): number | null {
    const price = logPricing(other)?.model_price;
    return typeof price === 'number' ? price : null;
}

// Tiered expressions can report model_price=0 for either unit. Prefer the
// settled unit, falling back to ModelPrice only on legacy logs.
function fixedBilling(other: string | null | undefined): boolean | null {
    const row = logPricing(other);
    if (row?.billing_unit === 'request') return true;
    if (row?.billing_unit === 'token') return false;
    return typeof row?.model_price === 'number' ? row.model_price >= 0 : null;
}

export function isModelPriceBilled(other: string | null | undefined): boolean {
    return fixedBilling(other) ?? false;
}

/** 从日志行 `other` 取缓存 token 数:`cache_tokens` = 缓存读(命中),`cache_creation_tokens` =
 *  缓存写(创建)。取不到 / 解析失败 → 0/0。注意语义随上游而异:Anthropic 面(usage_semantic=
 *  anthropic)`prompt_tokens` 不含缓存部分(读写单列),OpenAI 面 cached 含在 prompt 里 ——
 *  展示层只如实分列显示,不做加总推断。 */
export function parseCacheTokens(other: string | null | undefined): { read: number; write: number } {
    if (!other) return { read: 0, write: 0 };
    try {
        const o = JSON.parse(other) as { cache_tokens?: unknown; cache_creation_tokens?: unknown };
        return {
            read: typeof o.cache_tokens === 'number' && o.cache_tokens > 0 ? o.cache_tokens : 0,
            write:
                typeof o.cache_creation_tokens === 'number' && o.cache_creation_tokens > 0
                    ? o.cache_creation_tokens
                    : 0,
        };
    } catch {
        return { read: 0, write: 0 };
    }
}

/**
 * type=6 同时承载两种退款：任务失败全额退款，以及出片后的实际用量结算退款。
 * 结算退款的 other 会带预扣/实际 quota；旧版本或某些 adaptor 只把结算原因写进 content。
 * 解析失败时必须按普通失败退款处理，不能把一条未知退款展示成客户可见的消费抵扣。
 */
export interface SettlementRefundLog {
    type: number;
    other?: string | null;
    content?: string | null;
}

export interface SettlementRefundDetails {
    preConsumedQuota: number | null;
    actualQuota: number | null;
}

const SETTLEMENT_REFUND_REASONS = ['任务用量表达式结算', 'adaptor计费调整', 'token重算：tokens='];

function finiteNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value);
        if (Number.isFinite(n)) return n;
    }
    return null;
}

/** 返回结算退款的可公开计费细节；普通失败退款和坏数据返回 null。 */
export function parseSettlementRefundDetails(log: SettlementRefundLog): SettlementRefundDetails | null {
    if (log.type !== 6) return null;

    if (log.other) {
        try {
            const parsed = JSON.parse(log.other) as Record<string, unknown>;
            const preConsumedQuota = finiteNumber(parsed.pre_consumed_quota);
            const actualQuota = finiteNumber(parsed.actual_quota);
            if (preConsumedQuota !== null && actualQuota !== null) {
                return { preConsumedQuota, actualQuota };
            }
        } catch {
            // 旧日志的 other 可能损坏；继续用 content 的兼容判据。
        }
    }

    const content = log.content || '';
    if (SETTLEMENT_REFUND_REASONS.some((reason) => content.includes(reason))) {
        return { preConsumedQuota: null, actualQuota: null };
    }
    return null;
}

export function isSettlementRefund(log: SettlementRefundLog): boolean {
    return parseSettlementRefundDetails(log) !== null;
}

/** type=6 退款的两种来源:出片后按实际用量结算退还差额,或任务失败全额退还预扣。 */
export type RefundKind = 'settlement' | 'failure';

export function refundKindOf(log: SettlementRefundLog): RefundKind | null {
    if (log.type !== 6) return null;
    return isSettlementRefund(log) ? 'settlement' : 'failure';
}

/** 失败退款配上预扣行时,预扣行的说明(预扣行标「失败」、金额 ¥0)。 */
export const FAILED_VIDEO_REFUND_NOTE = logsMessages.zh.refunds.failed;
export function failedVideoRefundNote(locale: Locale = 'zh') {
    return pickMessages(logsMessages, locale).refunds.failed;
}

/** 失败退款找不到预扣行时(在别的页、日期范围外或导出批次外),单独退款行的说明。 */
export function unmatchedFailureRefundContent(refund: string, locale: Locale = 'zh'): string {
    return pickMessages(logsMessages, locale).refunds.unmatched(refund);
}

/** 结算退款行的客户可见说明。formatQuota 由 server 侧传入，避免在共享展示 helper 中读取环境变量。 */
export function settlementRefundContent(
    log: SettlementRefundLog & { quota: number },
    formatQuota: (quota: number) => string,
    locale: Locale = 'zh',
): string {
    const m = pickMessages(logsMessages, locale).refunds;
    const refund = formatQuota(Math.abs(log.quota));
    const details = parseSettlementRefundDetails(log);
    if (details && details.preConsumedQuota !== null && details.actualQuota !== null) {
        return (
            m.settlementNote(refund) +
            m.amounts(formatQuota(details.preConsumedQuota), formatQuota(details.actualQuota))
        );
    }
    return m.settlementNote(refund);
}

/** 图片日志按实际结算单位展示，仅在旧日志缺少计费信息时根据模型名判断。 */
export function isPerImageBilled(other: string | null | undefined, model: string): boolean {
    const m = (model || '').toLowerCase();
    const fixed = fixedBilling(other);
    if (fixed !== null) return isImageModel(m) && fixed;
    if (/^gpt-image-2-[124]k$/.test(m)) return true;
    if (m.includes('gpt-image')) return false; // gpt-image 族按 token 计费,即使缺 other 也要显示 token
    return isImageModel(m);
}

/**
 * 视频任务(new-api Task Plugin,按 tokens、按秒或按次计费)的客户可见计费明细。
 *
 * 一个视频任务在 new-api 记两行,同一个 `task_id`、各自一个 request_id:
 *   - 提交时按插件预估的 tokens 预扣(type=2,无 `pre_consumed_quota`);
 *   - 完成后按上游返回的实际 tokens 结算差额:多了补扣(type=2),少了退还(type=6)。
 *     这一行的 `other` 带 `pre_consumed_quota` / `actual_quota`,整笔账都在这里。
 * 按秒任务通常仅在提交时记一条扣费，不能把它说成 tokens 预估或已生成完成。
 *
 * 单价 = 命中档位在计费表达式里的系数 × 分组倍率,还原成 ¥/1M tokens 后只保留 6 位小数
 * (分组倍率是 12 位小数的近似值,原始乘积带 1e-11 的尾巴)。还原出的单价必须能复算出 new-api
 * 实际记的 quota,否则不给单价,只给 tokens 和金额 —— 宁可少显示,不显示一条对不上的公式。
 *
 * 只出公开信息:不含渠道、上游模型名、上游任务号、表达式原文和分组倍率本身。
 */
export type VideoTaskPhase = 'estimate' | 'charge' | 'settle_extra' | 'settle_refund';

export interface VideoTaskBilling {
    taskId: string | null;
    phase: VideoTaskPhase;
    billingUnit: 'tokens' | 'seconds' | 'calls';
    unitCnyPerCall?: number | null;
    /** 本行计费所用 tokens:预扣行是预估值,结算行是实际值。 */
    tokens: number;
    seconds: number | null;
    resolution: string | null;
    videoInput: 'none' | 'video' | null;
    ratio: string | null;
    requestPath: string | null;
    /** ¥ / 1M tokens;复算对不上时为 null。 */
    unitCnyPer1M: number | null;
    unitCnyPerSecond: number | null;
    /** 结算行才有:预扣与实际总额(¥)。 */
    preConsumedCny: number | null;
    actualCny: number | null;
}

function decodeBase64Utf8(value: string): string | null {
    try {
        const binary = atob(value);
        return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
    } catch {
        return null;
    }
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 计费表达式里命中档位的 tokens 系数(`tier("720p·none", u("tokens") * 33.12 / 1000000)`)。 */
function tierTokenCoefficient(expr: string, tier: string): number | null {
    const re = new RegExp(
        `tier\\("${escapeRegExp(tier)}",\\s*u\\("tokens"\\)\\s*\\*\\s*([0-9]+(?:\\.[0-9]+)?)\\s*/\\s*1000000\\s*\\)`,
    );
    const match = re.exec(expr);
    return match ? Number(match[1]) : null;
}

function tierSecondCoefficient(expr: string, tier: string): number | null {
    const match = new RegExp(
        `tier\\("${escapeRegExp(tier)}",\\s*u\\("seconds"\\)\\s*\\*\\s*([0-9]+(?:\\.[0-9]+)?)\\s*\\)`,
    ).exec(expr);
    return match ? Number(match[1]) : null;
}

function record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

export function parseVideoTaskBilling(
    log: { type: number; quota: number; model_name?: string; other?: string | null },
    units: { quotaPerUsd: number; quotaPerCny: number },
): VideoTaskBilling | null {
    const { quotaPerUsd, quotaPerCny } = units;
    if (
        !log.other ||
        !Number.isFinite(quotaPerCny) ||
        !Number.isFinite(quotaPerUsd) ||
        !(quotaPerCny > 0) ||
        !(quotaPerUsd > 0) ||
        !Number.isFinite(log.quota) ||
        log.quota < 0 ||
        (log.type !== 2 && log.type !== 6)
    )
        return null;
    let other: Record<string, unknown>;
    try {
        other = JSON.parse(log.other) as Record<string, unknown>;
    } catch {
        return null;
    }
    if (!other || typeof other !== 'object' || Array.isArray(other)) return null;
    if (other.is_task !== true || other.billing_mode !== 'tiered_expr') return null;
    const facts = record(other.usage_facts);
    const tokens = finiteNumber(facts?.tokens);
    const seconds = finiteNumber(facts?.seconds);
    const perCall = isAigasSeedanceCallModel(log.model_name ?? '');
    if (perCall && (facts?.calls !== 1 || tokens !== null || seconds !== null)) return null;
    if (!perCall && !(tokens !== null && tokens > 0) && !(seconds !== null && seconds > 0)) return null;

    const preConsumedQuota = finiteNumber(other.pre_consumed_quota);
    const actualQuota = finiteNumber(other.actual_quota);
    const settled = preConsumedQuota !== null && preConsumedQuota >= 0 && actualQuota !== null && actualQuota >= 0;
    if (log.type === 6 && !settled) return null;
    // 本行对应的总额 quota:预扣行就是本行,结算行是实际总额。
    const totalQuota = settled ? actualQuota : log.quota;

    let unitCnyPer1M: number | null = null;
    let unitCnyPerSecond: number | null = null;
    const ratio = finiteNumber(other.group_ratio);
    const tier = typeof other.matched_tier === 'string' ? other.matched_tier : null;
    const expr = typeof other.expr_b64 === 'string' ? decodeBase64Utf8(other.expr_b64) : null;
    const tokenCoefficient = expr && tier ? tierTokenCoefficient(expr, tier) : null;
    const secondCoefficient = expr && tier ? tierSecondCoefficient(expr, tier) : null;
    let callCoefficient: number | null = null;
    if (perCall && expr && tier === 'base') {
        try {
            callCoefficient = pluginCallPrice(expr);
        } catch {
            // A nonstandard expression cannot verify the billed unit price.
        }
    }
    let unitCnyPerCall: number | null = null;
    const billingUnit = perCall
        ? 'calls'
        : seconds !== null && seconds > 0 && (secondCoefficient !== null || !(tokens && tokens > 0))
          ? 'seconds'
          : 'tokens';
    const phase: VideoTaskPhase = !settled
        ? billingUnit !== 'tokens'
            ? 'charge'
            : 'estimate'
        : log.type === 6
          ? 'settle_refund'
          : 'settle_extra';
    const coefficient = perCall ? callCoefficient : billingUnit === 'seconds' ? secondCoefficient : tokenCoefficient;
    const quantity = perCall ? 1 : billingUnit === 'seconds' ? seconds! : tokens!;
    const divisor = billingUnit === 'tokens' ? 1_000_000 : 1;
    const settlementMatches =
        !settled ||
        Math.abs((log.type === 6 ? preConsumedQuota - actualQuota : actualQuota - preConsumedQuota) - log.quota) <= 1;
    if (coefficient !== null && ratio !== null && ratio >= 0 && settlementMatches) {
        // 表达式结果按 new-api 计费单位计:quota = 结果 × quotaPerUsd × 分组倍率。
        const unit = Number(((coefficient * ratio * quotaPerUsd) / quotaPerCny).toFixed(6));
        if (Number.isFinite(unit) && Math.abs((quantity * unit * quotaPerCny) / divisor - totalQuota) <= 1) {
            if (perCall) unitCnyPerCall = unit;
            else if (billingUnit === 'seconds') unitCnyPerSecond = unit;
            else unitCnyPer1M = unit;
        }
    }

    // Historic SD SKUs contain the output resolution. A non-novideo SKU permits reference
    // video but does not prove one was supplied, so never infer a positive reference from it.
    const sku = /^(?:sd-2-(?:mini|fast|vip)|sd-2\.5(?:-flash)?)-(480|720|1080)p?(?:-novideo)?$/i.exec(
        log.model_name ?? '',
    );
    const resolution =
        typeof facts?.resolution === 'string' && /^(?:[1-9]\d{2,3}p|[1-9]\d?k)$/i.test(facts.resolution)
            ? facts.resolution.toLowerCase()
            : sku
              ? `${sku[1]}p`
              : null;
    const videoInput =
        facts?.video_input === 'video'
            ? 'video'
            : facts?.video_input === 'none' || (sku && /-novideo$/i.test(log.model_name!))
              ? 'none'
              : null;
    const aspect = facts?.ratio ?? facts?.aspect_ratio;
    const requestPath =
        typeof other.request_path === 'string' &&
        /^\/(?:v1\/videos|v1\/video\/generations|api\/v3\/contents\/generations\/tasks)$/.test(other.request_path)
            ? other.request_path
            : null;
    // Calls and seconds are also used by audio tasks. Only accept video request paths, or
    // known historic SD SKUs when their old log has no request path at all.
    if (billingUnit === 'seconds' && !requestPath && (!sku || typeof other.request_path === 'string')) return null;
    if (perCall && !requestPath && typeof other.request_path === 'string') return null;
    return {
        taskId: typeof other.task_id === 'string' && /^task_[A-Za-z0-9]+$/.test(other.task_id) ? other.task_id : null,
        phase,
        billingUnit,
        tokens: tokens !== null && tokens > 0 ? tokens : 0,
        seconds: seconds !== null && seconds > 0 ? seconds : null,
        resolution,
        videoInput,
        ratio: typeof aspect === 'string' && /^[1-9]\d{0,2}:[1-9]\d{0,2}$/.test(aspect) ? aspect : null,
        requestPath,
        unitCnyPer1M,
        unitCnyPerSecond,
        ...(perCall && { unitCnyPerCall }),
        preConsumedCny: settled ? preConsumedQuota / quotaPerCny : null,
        actualCny: settled ? actualQuota / quotaPerCny : null,
    };
}
