/**
 * 主站火山方舟原生视频入口(/api/v3/contents/generations/tasks)→ new-api doubao 插件原生路由。
 *
 * 为什么走原生路由:doubao 插件的 openai_video 协议(POST /v1/videos)只从顶层取 model / prompt /
 * seconds / images,其余参数必须放在 metadata 里;顶层的 videos、resolution、ratio、duration 等会被
 * 静默丢掉,参考视频根本到不了上游。插件的原生路由 `/api/v3/contents/generations/tasks` 把
 * 整个火山方舟请求体原样交给上游,客户按火山官方格式(甚至官方 SDK)调用即可。
 *
 * 本模块基本只做转发:请求体和 Authorization 原样带过去,鉴权、限流、选渠道、按真实 usage 计费全在
 * new-api。只在四处介入:
 *  - 提交带 `callback_url` → 400。插件会把它原样交给上游,上游回调会带上游任务号和上游模型名
 *    (泄露中间层身份,#271 同一条规则),而我们没有自己的回调投递。
 *  - 查询响应里的 `model`:new-api 返回的是上游原始返回体,只替换了任务号,`model` 会是上游模型名
 *    (artsdance-*,厂商标识,不对客)。按 UPSTREAM_TO_CLIENT_MODEL 改回对客名。
 *  - 查询响应缺 `status` 时补上。插件只在轮询拿到上游返回体后才更新任务数据:首次轮询前只有
 *    `{id}`;轮询阶段判失败(上游 404、超时)时数据也不更新。不补的话客户永远等不到终态。
 *  - 供应商账户类报错(余额不足、预扣冻结、上游限流)改成中性提示,见 `maskSupplierAccountError`。
 *    原文是「账户余额不足」「请充值」,客户会以为是自己没钱,而且带出供应商的按秒价格。
 *
 * 与火山官方的差异(见《视频模型兼容1.0》):
 *  - 任务号是 new-api 的 `task_` 加 32 位字符,不是火山的 `cgt-` 形。官方 SDK 不校验格式。
 *  - 插件只声明了提交和查询两条路由,取消、删除、列出任务一律 404;不支持 `callback_url`。
 *
 * 部署配套:宿主机 Nginx 的 API 子域只把提交和单任务查询两条路径转到 portal;middleware.ts 的
 * matcher 已排除 `api/v3/`(带 base64 参考图的大请求体不会被 10MB 缓冲截断)。
 */
import { NextRequest, NextResponse } from 'next/server';
import { forwardHeaders, STRIP_RESPONSE_HEADERS } from '@/lib/proxy/forward';
import {
    rejectUnsupportedCustomerPricingRequest,
    fetchWithCustomerPricingAdmission,
} from '@/lib/customer-pricing/request-guard';
import { partnerForRequest, partnerRelayError, partnerRelayFetch } from '@/lib/partner/relay';
import {
    beginCapture,
    captureJsonResponse,
    captureResponse,
    isMediaCaptureSkipped,
    parseModelAndStream,
    recordRequestBody,
} from '@/lib/reqlog/capture';

const NEWAPI_BASE_URL = process.env.NEWAPI_BASE_URL || 'http://localhost:3000';
/**
 * 不带插件前缀的原生路径:new-api 按所选渠道绑定的插件执行(doubao 或 llmroute_seedance),
 * 查询由任务自己的插件应答,所以渠道改绑插件时 Portal 不用跟着改。
 */
const PLUGIN_TASKS_PATH = '/api/v3/contents/generations/tasks';
/** new-api 通用任务查询:按 Key 所属用户读任务记录,返回 new-api 自己维护的任务状态。 */
const TASK_RECORD_PATH = '/v1/video/generations';
const TASKS_PATH = '/contents/generations/tasks';

/**
 * 上游模型名 → 对客模型名。必须与 new-api 渠道的模型重定向逐条互逆
 * (渠道里是 对客名 → 上游名);加模型时两处一起改。
 */
export const UPSTREAM_TO_CLIENT_MODEL: Readonly<Record<string, string>> = {
    'artsdance-2-5-pro-260801': 'doubao-seedance-2-5-260628',
    'artsdance-2-5-pro-261101': 'doubao-seedance-2-5-260628',
    'artsdance-2-0-pro-260801': 'doubao-seedance-2-0-260128',
    'artsdance-2-0-pro-261101': 'doubao-seedance-2-0-260128',
    'artsdance-2-0-fast-260801': 'doubao-seedance-2-0-fast-260128',
    'artsdance-2-0-mini-260801': 'doubao-seedance-2-0-mini-260615',
    // Flash: 渠道 model_mapping 把对客名映射到上游名,这里做逆映射。
    'artsdance-2-5-flash-261101': 'doubao-seedance-flash-261101',
};

/** new-api 公开任务号是 `task_` 加随机字符;只放行安全字符,防止拼进上游路径时被改写。 */
const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type ArkNativeVideoRoute = { kind: 'submit' } | { kind: 'query'; taskId: string };

/** path 是 /api/v3 之后的部分。只认提交与单任务查询,其余(取消、删除、列表)返回 null。 */
export function matchArkNativeVideoPath(method: string, path: string): ArkNativeVideoRoute | null {
    const p = path.replace(/\/+$/, '');
    if (method === 'POST' && p === TASKS_PATH) return { kind: 'submit' };
    if (method === 'GET' && p.startsWith(`${TASKS_PATH}/`)) {
        const taskId = p.slice(TASKS_PATH.length + 1);
        if (TASK_ID.test(taskId)) return { kind: 'query', taskId };
    }
    return null;
}

function parseRecord(text: string): Record<string, unknown> | null {
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        return null;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    return body as Record<string, unknown>;
}

/** 提交体带了非空 `callback_url`(按解析后的键判断,`\u` 转义的键名也算)。不是 JSON 时交给 new-api 报错。 */
export function hasCallbackUrl(text: string): boolean {
    const record = parseRecord(text);
    if (!record || !Object.hasOwn(record, 'callback_url')) return false;
    const value = record.callback_url;
    return value !== null && value !== undefined && value !== '';
}

/** 响应体 `model` 是上游名时改回对客名;不是 JSON 对象或无需改写时返回 null(调用方原样返回)。 */
export function rewriteUpstreamModel(text: string): string | null {
    const record = parseRecord(text);
    if (!record || typeof record.model !== 'string') return null;
    const client = Object.hasOwn(UPSTREAM_TO_CLIENT_MODEL, record.model)
        ? UPSTREAM_TO_CLIENT_MODEL[record.model]
        : undefined;
    if (!client) {
        // 对应表漏了新模型时,上游名会漏给客户;日志里留个信号,不阻断客户。
        if (/artsdance/i.test(record.model))
            console.warn('[ark-native] upstream model has no client mapping', { model: record.model });
        return null;
    }
    return JSON.stringify({ ...record, model: client });
}

/**
 * new-api 任务状态 → 火山状态。只补得出的状态:SUCCESS 却缺 status 说明任务数据异常,
 * 编一个 succeeded 也给不出成片地址,原样返回。
 */
const NEWAPI_TO_ARK_STATUS: Readonly<Record<string, string>> = {
    NOT_START: 'queued',
    SUBMITTED: 'queued',
    QUEUED: 'queued',
    IN_PROGRESS: 'running',
    FAILURE: 'failed',
};

/**
 * 查询响应缺 `status` 时,用 new-api 通用任务查询补上(见文件头)。已有 status、补查失败或
 * 状态补不出时原样返回 text。失败原因不透给客户(可能含上游信息),只给通用说明和任务号。
 */
export async function fillMissingStatus(
    text: string,
    req: NextRequest,
    taskId: string,
    partner = false,
): Promise<string> {
    const record = parseRecord(text);
    if (!record || record.status !== undefined) return text;
    let taskStatus: unknown;
    try {
        const url = `${NEWAPI_BASE_URL}${TASK_RECORD_PATH}/${taskId}`;
        const init = {
            method: 'GET',
            headers: forwardHeaders(req),
        };
        const res = partner ? await partnerRelayFetch(req, url, init) : await fetch(url, init);
        if (!res.ok) return text;
        const envelope = parseRecord(await res.text());
        const data = envelope?.data;
        if (data && typeof data === 'object' && !Array.isArray(data)) {
            taskStatus = (data as Record<string, unknown>).status;
        }
    } catch {
        return text;
    }
    const status =
        typeof taskStatus === 'string' && Object.hasOwn(NEWAPI_TO_ARK_STATUS, taskStatus)
            ? NEWAPI_TO_ARK_STATUS[taskStatus]
            : undefined;
    if (!status) return text;
    const filled: Record<string, unknown> = { ...record, status };
    if (status === 'failed' && filled.error === undefined) {
        filled.error = {
            code: 'task_failed',
            message: `video generation failed; contact support with task id ${taskId}`,
        };
    }
    return JSON.stringify(filled);
}

/** 供应商自己账户的问题(余额、欠费、预扣冻结、上游 Key 失效)。与客户账户无关,客户也处理不了。 */
const SUPPLIER_ACCOUNT_STATUSES = new Set([401, 402, 403]);
const SUPPLIER_ACCOUNT_WORDS = /余额|充值|欠费|预扣|冻结|balance|recharge|top[ -]?up|arrear|insufficient/i;

/**
 * 上游(供应商)报错经 new-api 转来时,外层 `error.message` 是一整段 JSON 字符串;new-api 自己的报错
 * (客户 Key 无效、客户余额不足 `insufficient_user_quota`、无可用渠道)是普通文本,不在此列。
 * 只改写供应商账户类报错:它们会让客户以为是自己没钱,还带出供应商的按秒价格。参数错误、
 * 内容审核等客户需要看到的上游报错原样透传。返回 null 表示原样返回。
 */
export function maskSupplierAccountError(
    status: number,
    text: string,
): { status: number; body: { error: { code: string; message: string; type: string } } } | null {
    if (status < 400) return null;
    const outer = parseRecord(text)?.error;
    if (!outer || typeof outer !== 'object' || Array.isArray(outer)) return null;
    const message = (outer as Record<string, unknown>).message;
    if (typeof message !== 'string') return null;
    const inner = parseRecord(message)?.error;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return null;
    const innerMessage = (inner as Record<string, unknown>).message;
    const words = typeof innerMessage === 'string' && SUPPLIER_ACCOUNT_WORDS.test(innerMessage);
    if (status === 429)
        return {
            status: 429,
            body: {
                error: {
                    code: 'rate_limit_exceeded',
                    message: 'video generation is busy, please retry later',
                    type: 'api_error',
                },
            },
        };
    if (!SUPPLIER_ACCOUNT_STATUSES.has(status) && !words) return null;
    return {
        status: 503,
        body: {
            error: {
                code: 'service_unavailable',
                message: 'video generation is temporarily unavailable, please retry later',
                type: 'api_error',
            },
        },
    };
}

export async function handleArkNativeVideo(req: NextRequest, route: ArkNativeVideoRoute): Promise<NextResponse> {
    const clientPath = route.kind === 'submit' ? TASKS_PATH : `${TASKS_PATH}/${route.taskId}`;
    const upstreamUrl =
        route.kind === 'submit'
            ? `${NEWAPI_BASE_URL}${PLUGIN_TASKS_PATH}`
            : `${NEWAPI_BASE_URL}${PLUGIN_TASKS_PATH}/${route.taskId}`;

    // 与 /v1 同一开关:text-only 模式下视频不记。
    const cap = isMediaCaptureSkipped() ? null : beginCapture(req, `/api/v3${clientPath}`);

    let body: string | undefined;
    if (route.kind === 'submit') {
        // 要检查 callback_url,请求体总是读进内存(Nginx 上限 100MB,与 /v1 大请求体同量级)。
        body = await req.text();
        if (cap) recordRequestBody(cap, body, parseModelAndStream(body).model, false);
        if (hasCallbackUrl(body)) {
            const errBody = {
                error: {
                    code: 'InvalidParameter',
                    message: 'callback_url is not supported; poll GET /api/v3/contents/generations/tasks/{id} instead',
                    param: 'callback_url',
                    type: 'BadRequest',
                },
            };
            if (cap) captureJsonResponse(cap, 400, errBody);
            return NextResponse.json(errBody, { status: 400 });
        }
    }

    let partner: boolean;
    try {
        partner = (await partnerForRequest(req)) !== null;
    } catch (err) {
        return partnerRelayError(err);
    }
    if (!partner) {
        const pricingError = await rejectUnsupportedCustomerPricingRequest(req, body, `/api/v3${clientPath}`);
        if (pricingError) return pricingError;
    }

    let upstream: Response;
    try {
        const init = { method: req.method, headers: forwardHeaders(req), body };
        upstream = partner
            ? await partnerRelayFetch(req, upstreamUrl, init)
            : await fetchWithCustomerPricingAdmission(req, upstreamUrl, init);
    } catch (err) {
        if (partner) return partnerRelayError(err);
        console.warn('[ark-native] new-api unreachable', { err: err instanceof Error ? err.message : String(err) });
        const errBody = {
            error: {
                code: 'upstream_unreachable',
                message: 'service temporarily unavailable, please retry',
                type: 'api_error',
            },
        };
        if (cap) captureJsonResponse(cap, 502, errBody);
        return NextResponse.json(errBody, { status: 502 });
    }

    let text = await upstream.text();
    const headers = new Headers();
    upstream.headers.forEach((value, key) => {
        if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) headers.set(key, value);
    });
    const masked = maskSupplierAccountError(upstream.status, text);
    if (masked) {
        // 原文只进服务端日志,方便 operator 知道该给供应商充值了。
        console.warn('[ark-native] supplier account error masked', {
            route: route.kind,
            status: upstream.status,
            body: text.slice(0, 500),
        });
        if (cap) captureJsonResponse(cap, masked.status, masked.body);
        return NextResponse.json(masked.body, { status: masked.status });
    }
    if (route.kind === 'query' && upstream.ok) text = await fillMissingStatus(text, req, route.taskId, partner);
    // 204/205/304 不允许带响应体,构造 Response 会抛错。
    const finalBody = NULL_BODY_STATUSES.has(upstream.status) ? null : (rewriteUpstreamModel(text) ?? text);
    if (cap) return captureResponse(cap, new Response(finalBody, { status: upstream.status, headers }));
    return new NextResponse(finalBody, { status: upstream.status, headers });
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);
