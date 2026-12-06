/**
 * 主站火山方舟原生视频入口单测。
 * 契约:只认提交与单任务查询;请求体和鉴权头原样转给 new-api doubao 插件的原生路由;
 * 响应只改写 `model`(上游名 → 对客名),其余字节不动;new-api 不可达 → 502 且不暴露内网地址。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { PartnerPricingError } from '@/lib/partner/errors';

const relay = vi.hoisted(() => ({ identify: vi.fn(), fetch: vi.fn() }));
vi.mock('@/lib/partner/relay', () => ({
    partnerForRequest: relay.identify,
    partnerRelayFetch: relay.fetch,
    partnerRelayError: (error: PartnerPricingError) =>
        Response.json(
            { error: { code: 'partner_insufficient_balance', message: error.message } },
            { status: error.status },
        ),
}));

// Ordinary-customer relay fixtures; dedicated-price verification has its own tests.
vi.mock('@/lib/customer-pricing/request-guard', () => ({
    fetchWithCustomerPricingAdmission: (_req: unknown, url: string, init: RequestInit) => fetch(url, init),
    rejectUnsupportedCustomerPricingRequest: vi.fn(async () => null),
}));

// reqlog capture mock:默认关(与 prod 开关 off 一致);捕获接线用例里单独开。
const mockBeginCapture = vi.fn<(...args: unknown[]) => unknown>(() => null);
const mockRecordRequestBody = vi.fn<(...args: unknown[]) => void>();
const mockCaptureJsonResponse = vi.fn<(...args: unknown[]) => void>();
const mockIsMediaCaptureSkipped = vi.fn(() => false);
vi.mock('@/lib/reqlog/capture', () => ({
    beginCapture: (...a: unknown[]) => mockBeginCapture(...a),
    recordRequestBody: (...a: unknown[]) => mockRecordRequestBody(...a),
    isMediaCaptureSkipped: () => mockIsMediaCaptureSkipped(),
    parseModelAndStream: (raw: string) => {
        try {
            const o = JSON.parse(raw) as { model?: unknown };
            return { model: typeof o.model === 'string' ? o.model : null, streamed: false };
        } catch {
            return { model: null, streamed: false };
        }
    },
    captureResponse: (_cap: unknown, upstream: Response) =>
        new Response(upstream.body, { status: upstream.status, headers: upstream.headers }),
    captureJsonResponse: (...a: unknown[]) => mockCaptureJsonResponse(...a),
}));

import {
    handleArkNativeVideo,
    hasCallbackUrl,
    maskSupplierAccountError,
    matchArkNativeVideoPath,
    rewriteUpstreamModel,
} from '../ark-native';

const NEWAPI_BASE = process.env.NEWAPI_BASE_URL || 'http://localhost:3000';

const mockFetch = vi.fn();
beforeEach(() => {
    vi.clearAllMocks();
    relay.identify.mockResolvedValue(null);
    global.fetch = mockFetch as typeof fetch;
});

function makeReq(method: string, path: string, body?: string): NextRequest {
    return new NextRequest(`https://api.llmroute.club/api/v3${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-cust', 'content-length': '999' },
        body,
    });
}

const SUBMIT_BODY = JSON.stringify({
    model: 'doubao-seedance-2-5-260628',
    content: [
        { type: 'text', text: '一只猫在雪地里走' },
        { type: 'video_url', video_url: { url: 'https://example.com/ref.mp4' }, role: 'reference_video' },
    ],
    resolution: '720p',
    ratio: '16:9',
    duration: 5,
});

it('routes native partner submissions through billing and preserves its balance error', async () => {
    relay.identify.mockResolvedValueOnce({ user: { tenant_id: 'partner-a' } });
    relay.fetch.mockRejectedValueOnce(new PartnerPricingError('代理运营余额不足。', 402));
    const req = makeReq('POST', '/contents/generations/tasks', SUBMIT_BODY);

    const res = await handleArkNativeVideo(req, { kind: 'submit' });

    expect(relay.fetch).toHaveBeenCalledWith(
        req,
        `${NEWAPI_BASE}/api/v3/contents/generations/tasks`,
        expect.objectContaining({ method: 'POST', body: SUBMIT_BODY }),
    );
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: { code: 'partner_insufficient_balance' } });
    expect(mockFetch).not.toHaveBeenCalled();
});

it('queries accepted partner tasks and their status using the same relay identity', async () => {
    relay.identify.mockResolvedValueOnce({ user: { tenant_id: 'partner-a' } });
    relay.fetch
        .mockResolvedValueOnce(Response.json({ id: 'task_abc' }))
        .mockResolvedValueOnce(Response.json({ data: { status: 'IN_PROGRESS' } }));
    const req = makeReq('GET', '/contents/generations/tasks/task_abc');

    const res = await handleArkNativeVideo(req, { kind: 'query', taskId: 'task_abc' });

    expect(relay.fetch).toHaveBeenNthCalledWith(
        2,
        req,
        `${NEWAPI_BASE}/v1/video/generations/task_abc`,
        expect.objectContaining({ method: 'GET' }),
    );
    expect(await res.json()).toMatchObject({ id: 'task_abc', status: 'running' });
    expect(mockFetch).not.toHaveBeenCalled();
});

describe('matchArkNativeVideoPath', () => {
    it('只认 POST 提交和 GET 单任务查询,容忍尾斜杠', () => {
        expect(matchArkNativeVideoPath('POST', '/contents/generations/tasks')).toEqual({ kind: 'submit' });
        expect(matchArkNativeVideoPath('POST', '/contents/generations/tasks/')).toEqual({ kind: 'submit' });
        expect(matchArkNativeVideoPath('GET', '/contents/generations/tasks/task_AbC123')).toEqual({
            kind: 'query',
            taskId: 'task_AbC123',
        });
    });

    it('取消、删除、列表、其他路径和不安全的任务号都不放行', () => {
        expect(matchArkNativeVideoPath('GET', '/contents/generations/tasks')).toBeNull();
        expect(matchArkNativeVideoPath('DELETE', '/contents/generations/tasks/task_abc')).toBeNull();
        expect(matchArkNativeVideoPath('POST', '/images/generations')).toBeNull();
        expect(matchArkNativeVideoPath('GET', '/models')).toBeNull();
        expect(matchArkNativeVideoPath('GET', '/contents/generations/tasks/a/b')).toBeNull();
        expect(matchArkNativeVideoPath('GET', '/contents/generations/tasks/..')).toBeNull();
        expect(matchArkNativeVideoPath('GET', '/contents/generations/tasks/a%2Fb')).toBeNull();
    });
});

describe('rewriteUpstreamModel', () => {
    it('四个上游名改回对客名,其余字段原样', () => {
        const out = rewriteUpstreamModel(
            JSON.stringify({ id: 'task_x', model: 'artsdance-2-0-mini-260801', usage: { completion_tokens: 10 } }),
        );
        expect(JSON.parse(out!)).toEqual({
            id: 'task_x',
            model: 'doubao-seedance-2-0-mini-260615',
            usage: { completion_tokens: 10 },
        });
        for (const [upstream, client] of [
            ['artsdance-2-5-pro-260801', 'doubao-seedance-2-5-260628'],
            ['artsdance-2-5-pro-261101', 'doubao-seedance-2-5-260628'],
            ['artsdance-2-0-pro-260801', 'doubao-seedance-2-0-260128'],
            ['artsdance-2-0-pro-261101', 'doubao-seedance-2-0-260128'],
            ['artsdance-2-0-fast-260801', 'doubao-seedance-2-0-fast-260128'],
        ]) {
            expect(JSON.parse(rewriteUpstreamModel(JSON.stringify({ model: upstream }))!).model).toBe(client);
        }
    });

    it('不需要改写时返回 null:已是对客名、没有 model、非 JSON、数组', () => {
        expect(rewriteUpstreamModel(JSON.stringify({ model: 'doubao-seedance-2-5-260628' }))).toBeNull();
        expect(rewriteUpstreamModel(JSON.stringify({ id: 'task_x' }))).toBeNull();
        expect(rewriteUpstreamModel('not json')).toBeNull();
        expect(rewriteUpstreamModel(JSON.stringify([{ model: 'artsdance-2-5-pro-260801' }]))).toBeNull();
    });

    it('对应表漏掉的上游名原样返回,但留告警', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(rewriteUpstreamModel(JSON.stringify({ model: 'artsdance-3-0-pro-261001' }))).toBeNull();
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    it('原型链上的键不当成对应表条目', () => {
        for (const model of ['constructor', '__proto__', 'toString']) {
            expect(rewriteUpstreamModel(JSON.stringify({ model }))).toBeNull();
        }
    });
});

describe('hasCallbackUrl', () => {
    it('非空 callback_url 算带了,包括转义写法的键名', () => {
        expect(hasCallbackUrl(JSON.stringify({ model: 'm', callback_url: 'https://example.com/cb' }))).toBe(true);
        expect(hasCallbackUrl('{"model":"m","callback\\u005furl":"https://example.com/cb"}')).toBe(true);
    });

    it('没传、null、空串、非 JSON 都不算', () => {
        expect(hasCallbackUrl(JSON.stringify({ model: 'm' }))).toBe(false);
        expect(hasCallbackUrl(JSON.stringify({ model: 'm', callback_url: null }))).toBe(false);
        expect(hasCallbackUrl(JSON.stringify({ model: 'm', callback_url: '' }))).toBe(false);
        expect(hasCallbackUrl('not json')).toBe(false);
    });
});

describe('handleArkNativeVideo', () => {
    it('提交:转给插件原生路由,请求体和鉴权头原样,响应原样', async () => {
        mockFetch.mockResolvedValueOnce(
            new Response('{"id":"task_abc"}', { status: 200, headers: { 'content-type': 'application/json' } }),
        );
        const res = await handleArkNativeVideo(makeReq('POST', '/contents/generations/tasks', SUBMIT_BODY), {
            kind: 'submit',
        });
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(`${NEWAPI_BASE}/api/v3/contents/generations/tasks`);
        expect(init.method).toBe('POST');
        const headers = init.headers as Headers;
        expect(headers.get('authorization')).toBe('Bearer sk-cust');
        expect(headers.get('content-length')).toBeNull();
        expect(await new Response(init.body).text()).toBe(SUBMIT_BODY);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('{"id":"task_abc"}');
    });

    it('查询:GET 不带请求体,返回里的上游模型名改回对客名', async () => {
        mockFetch.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    id: 'task_abc',
                    model: 'artsdance-2-5-pro-260801',
                    status: 'succeeded',
                    content: { video_url: 'https://v.example.com/a.mp4' },
                    usage: { completion_tokens: 83485, total_tokens: 83485 },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const res = await handleArkNativeVideo(makeReq('GET', '/contents/generations/tasks/task_abc'), {
            kind: 'query',
            taskId: 'task_abc',
        });
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(`${NEWAPI_BASE}/api/v3/contents/generations/tasks/task_abc`);
        expect(init.method).toBe('GET');
        expect(init.body).toBeUndefined();
        expect(mockFetch).toHaveBeenCalledTimes(1); // 已有 status,不补查
        expect(res.headers.get('content-type')).toBe('application/json');
        expect(await res.json()).toEqual({
            id: 'task_abc',
            model: 'doubao-seedance-2-5-260628',
            status: 'succeeded',
            content: { video_url: 'https://v.example.com/a.mp4' },
            usage: { completion_tokens: 83485, total_tokens: 83485 },
        });
    });

    it('new-api 报错原样透传(JSON 和纯文本)', async () => {
        mockFetch.mockResolvedValueOnce(
            new Response('{"error":{"code":"invalid_api_key","message":"bad key"}}', {
                status: 401,
                headers: { 'content-type': 'application/json' },
            }),
        );
        const r1 = await handleArkNativeVideo(makeReq('POST', '/contents/generations/tasks', SUBMIT_BODY), {
            kind: 'submit',
        });
        expect(r1.status).toBe(401);
        expect(await r1.text()).toBe('{"error":{"code":"invalid_api_key","message":"bad key"}}');

        mockFetch.mockResolvedValueOnce(new Response('bad request', { status: 400 }));
        const r2 = await handleArkNativeVideo(makeReq('GET', '/contents/generations/tasks/task_abc'), {
            kind: 'query',
            taskId: 'task_abc',
        });
        expect(r2.status).toBe(400);
        expect(await r2.text()).toBe('bad request');
    });

    it('new-api 不可达 → 502,报错里不带内网地址', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mockFetch.mockRejectedValueOnce(new Error(`connect ECONNREFUSED ${NEWAPI_BASE}`));
        const res = await handleArkNativeVideo(makeReq('POST', '/contents/generations/tasks', SUBMIT_BODY), {
            kind: 'submit',
        });
        expect(res.status).toBe(502);
        const text = await res.text();
        expect(JSON.parse(text).error.code).toBe('upstream_unreachable');
        expect(text).not.toContain(NEWAPI_BASE);
        warn.mockRestore();
    });

    it('开启请求日志时记下请求体和模型名;text-only 模式不记视频', async () => {
        const cap = { id: 'cap-1' };
        mockBeginCapture.mockReturnValueOnce(cap);
        mockFetch.mockResolvedValueOnce(new Response('{"id":"task_abc"}', { status: 200 }));
        await handleArkNativeVideo(makeReq('POST', '/contents/generations/tasks', SUBMIT_BODY), { kind: 'submit' });
        expect(mockBeginCapture).toHaveBeenCalledWith(expect.anything(), '/api/v3/contents/generations/tasks');
        expect(mockRecordRequestBody).toHaveBeenCalledWith(cap, SUBMIT_BODY, 'doubao-seedance-2-5-260628', false);

        vi.clearAllMocks();
        mockIsMediaCaptureSkipped.mockReturnValueOnce(true);
        mockFetch.mockResolvedValueOnce(new Response('{"id":"task_abc"}', { status: 200 }));
        await handleArkNativeVideo(makeReq('POST', '/contents/generations/tasks', SUBMIT_BODY), { kind: 'submit' });
        expect(mockBeginCapture).not.toHaveBeenCalled();
    });

    it('提交带 callback_url → 400,不打 new-api;开日志时记下这次拒绝', async () => {
        const body = JSON.stringify({ ...JSON.parse(SUBMIT_BODY), callback_url: 'https://example.com/cb' });
        const res = await handleArkNativeVideo(makeReq('POST', '/contents/generations/tasks', body), {
            kind: 'submit',
        });
        expect(res.status).toBe(400);
        const json = await res.json();
        expect(json.error.code).toBe('InvalidParameter');
        expect(json.error.param).toBe('callback_url');
        expect(mockFetch).not.toHaveBeenCalled();

        const cap = { id: 'cap-2' };
        mockBeginCapture.mockReturnValueOnce(cap);
        await handleArkNativeVideo(makeReq('POST', '/contents/generations/tasks', body), { kind: 'submit' });
        expect(mockCaptureJsonResponse).toHaveBeenCalledWith(
            cap,
            400,
            expect.objectContaining({ error: expect.anything() }),
        );
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it('callback_url 为 null 照常转发', async () => {
        const body = JSON.stringify({ ...JSON.parse(SUBMIT_BODY), callback_url: null });
        mockFetch.mockResolvedValueOnce(new Response('{"id":"task_abc"}', { status: 200 }));
        const res = await handleArkNativeVideo(makeReq('POST', '/contents/generations/tasks', body), {
            kind: 'submit',
        });
        expect(res.status).toBe(200);
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    describe('查询缺 status 时补上', () => {
        const record = (status: string) =>
            new Response(JSON.stringify({ code: 'success', data: { task_id: 'task_abc', status, fail_reason: 'x' } }), {
                status: 200,
            });
        const query = () =>
            handleArkNativeVideo(makeReq('GET', '/contents/generations/tasks/task_abc'), {
                kind: 'query',
                taskId: 'task_abc',
            });

        it('首次轮询前只有 {id}:补 queued,补查走 new-api 通用任务查询并带客户鉴权', async () => {
            mockFetch.mockResolvedValueOnce(new Response('{"id":"task_abc"}', { status: 200 }));
            mockFetch.mockResolvedValueOnce(record('SUBMITTED'));
            const res = await query();
            expect(mockFetch).toHaveBeenCalledTimes(2);
            const [url, init] = mockFetch.mock.calls[1] as [string, RequestInit];
            expect(url).toBe(`${NEWAPI_BASE}/v1/video/generations/task_abc`);
            expect((init.headers as Headers).get('authorization')).toBe('Bearer sk-cust');
            expect(await res.json()).toEqual({ id: 'task_abc', status: 'queued' });
        });

        it('轮询阶段判失败:补 failed 和通用错误,不透出 fail_reason', async () => {
            mockFetch.mockResolvedValueOnce(new Response('{"id":"task_abc"}', { status: 200 }));
            mockFetch.mockResolvedValueOnce(record('FAILURE'));
            const json = await (await query()).json();
            expect(json.status).toBe('failed');
            expect(json.error.code).toBe('task_failed');
            expect(json.error.message).toContain('task_abc');
            expect(JSON.stringify(json)).not.toContain('"x"');
        });

        it('SUCCESS、未知状态、补查失败都原样返回', async () => {
            for (const second of [
                record('SUCCESS'),
                record('UNKNOWN'),
                new Response('not found', { status: 404 }),
                new Response('not json', { status: 200 }),
            ]) {
                mockFetch.mockReset();
                mockFetch.mockResolvedValueOnce(new Response('{"id":"task_abc"}', { status: 200 }));
                mockFetch.mockResolvedValueOnce(second);
                expect(await (await query()).text()).toBe('{"id":"task_abc"}');
            }
            mockFetch.mockReset();
            mockFetch.mockResolvedValueOnce(new Response('{"id":"task_abc"}', { status: 200 }));
            mockFetch.mockRejectedValueOnce(new Error('boom'));
            expect(await (await query()).text()).toBe('{"id":"task_abc"}');
        });

        it('原生查询报错时不补查', async () => {
            mockFetch.mockResolvedValueOnce(new Response('{"error":{"message":"nope"}}', { status: 404 }));
            const res = await query();
            expect(res.status).toBe(404);
            expect(mockFetch).toHaveBeenCalledTimes(1);
        });
    });
});

/** new-api 转来的上游报错:外层 message 是整段上游 JSON(2026-11-10 生产原文)。 */
function relayed(code: string, inner: string, outerCode = 'invalid_request'): string {
    return JSON.stringify({
        error: {
            code: outerCode,
            message: JSON.stringify({ error: { code, message: inner, type: 'api_error' } }),
        },
    });
}
const PREFREEZE = '账户余额不足，视频生成按秒预扣冻结：1.2元/秒 × 5秒 = 6元';
const LOW_BALANCE = '当前余额较低，任务过多，请充值';

describe('maskSupplierAccountError', () => {
    it('402 预扣冻结 → 503 中性提示,不带金额和「充值」', () => {
        const out = maskSupplierAccountError(402, relayed('402', PREFREEZE));
        expect(out?.status).toBe(503);
        const text = JSON.stringify(out?.body);
        expect(text).not.toMatch(/余额|充值|元|1\.2/);
        expect(out?.body.error.code).toBe('service_unavailable');
    });

    it('上游 429 → 仍是 429,只换成中性文案', () => {
        const out = maskSupplierAccountError(429, relayed('429', LOW_BALANCE, 'rate_limit_exceeded'));
        expect(out?.status).toBe(429);
        expect(out?.body.error.code).toBe('rate_limit_exceeded');
        expect(JSON.stringify(out?.body)).not.toMatch(/余额|充值/);
    });

    it('上游 401/403(供应商 Key 失效)→ 503,不让客户以为是自己的 Key', () => {
        for (const status of [401, 403])
            expect(maskSupplierAccountError(status, relayed(String(status), 'invalid api key'))?.status).toBe(503);
    });

    it('其他状态码只在提到余额、充值时改写', () => {
        expect(maskSupplierAccountError(400, relayed('400', '余额不足'))?.status).toBe(503);
        expect(maskSupplierAccountError(500, relayed('500', 'insufficient balance'))?.status).toBe(503);
        expect(maskSupplierAccountError(400, relayed('400', 'resolution 480p is not supported'))).toBeNull();
        expect(maskSupplierAccountError(400, relayed('400', 'content violates the safety policy'))).toBeNull();
    });

    it('new-api 自己的报错(普通文本 message)原样透传,包括客户余额不足', () => {
        for (const [status, body] of [
            [403, '{"error":{"code":"insufficient_user_quota","message":"用户额度不足","type":"new_api_error"}}'],
            [401, '{"error":{"code":"invalid_api_key","message":"bad key"}}'],
            [503, '{"error":{"code":"model_not_found","message":"no available channel"}}'],
            [429, '{"error":{"code":"rate_limit","message":"too many requests"}}'],
        ] as const)
            expect(maskSupplierAccountError(status, body)).toBeNull();
    });

    it('成功响应、非 JSON、缺字段都不改', () => {
        expect(maskSupplierAccountError(200, relayed('402', PREFREEZE))).toBeNull();
        expect(maskSupplierAccountError(402, 'payment required')).toBeNull();
        expect(maskSupplierAccountError(402, '{"error":"x"}')).toBeNull();
        expect(maskSupplierAccountError(402, '{"error":{"message":"not json"}}')).toBeNull();
    });

    it('接入提交:客户拿到中性报错,原文只进服务端日志', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mockFetch.mockResolvedValueOnce(
            new Response(relayed('402', PREFREEZE), { status: 402, headers: { 'content-type': 'application/json' } }),
        );
        const res = await handleArkNativeVideo(makeReq('POST', '/contents/generations/tasks', SUBMIT_BODY), {
            kind: 'submit',
        });
        expect(res.status).toBe(503);
        const text = await res.text();
        expect(text).not.toMatch(/余额|充值|预扣/);
        expect(warn).toHaveBeenCalledWith(
            '[ark-native] supplier account error masked',
            expect.objectContaining({ status: 402, body: expect.stringContaining('预扣冻结') }),
        );
        warn.mockRestore();
    });
});
