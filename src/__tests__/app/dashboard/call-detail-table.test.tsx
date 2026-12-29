/**
 * 客户控制台三合一 — CallDetailTable SSR smoke (brief §3 + §5).
 *
 * renderToString gives the initial (page 1, collapsed) render. Asserts the
 * column contract: 成功/失败 badges, ¥ from quota, friendly duration, tokens
 * (with 生图 token=0 → "—"), error content surfaced, and first-page-only
 * pagination. Click-driven page changes / expand are interactivity left to
 * manual smoke (same shallow pattern as the other authenticated component
 * tests).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { CallDetailTable, type CallRow } from '@/app/(authenticated)/dashboard/call-detail-table';
import { LocaleProvider } from '@/lib/i18n/client';

const state = vi.hoisted(() => ({ expanded: null as number | null }));
vi.mock('react', async (load) => {
    const react = await load<typeof import('react')>();
    return {
        ...react,
        useState: (initial: unknown) => react.useState(initial === null ? state.expanded : initial),
    };
});

beforeEach(() => {
    state.expanded = null;
});

function row(o: Partial<CallRow> = {}): CallRow {
    return {
        id: o.id ?? 1,
        createdAt: o.createdAt ?? 1_700_000_000,
        model: o.model ?? 'gpt-5.4',
        tokenName: o.tokenName ?? 'prod-openai',
        requestId: o.requestId ?? '202607052055427215383818268d9d6Zl7iiHJo',
        useTimeMs: o.useTimeMs ?? 1200,
        promptTokens: o.promptTokens ?? 100,
        completionTokens: o.completionTokens ?? 200,
        cacheReadTokens: o.cacheReadTokens ?? 0,
        cacheWriteTokens: o.cacheWriteTokens ?? 0,
        perImageBilled: o.perImageBilled ?? false,
        quota: o.quota ?? 500_000,
        costCny: o.costCny ?? 0.2,
        type: o.type ?? 2,
        refundKind: o.refundKind ?? null,
        content: o.content ?? '',
        video: o.video ?? null,
    };
}

describe('<CallDetailTable /> SSR', () => {
    it('empty rows → empty state', () => {
        const html = renderToString(<CallDetailTable rows={[]} />);
        expect(html).toContain('暂无调用记录');
    });

    it('success row (type=2) → 成功 + ¥ from server-passed costCny (not client-derived)', () => {
        // costCny is computed server-side (correct FX) and passed in; this client
        // island must render it verbatim. Re-deriving from quota in the browser
        // would bake the stale client default (500k/7.2) and over-display ¥ ~2×.
        const html = renderToString(<CallDetailTable rows={[row({ type: 2, quota: 28_570, costCny: 0.2 })]} />);
        expect(html).toContain('成功');
        expect(html).not.toContain('失败');
        expect(html).toMatch(/\$(<!-- -->)?0\.20/);
        // client-side quotaToCny(28570) with stale defaults would render ¥0.41 — guard against regression
        expect(html).not.toContain('0.41');
        expect(html).toContain('1.2s');
        expect(html).toContain('100 / 200');
    });

    it('surfaces the key alias (token_name) + request id per row (customer ask)', () => {
        const html = renderToString(renderRow({ tokenName: 'test-claude', requestId: '20260705ABCDEF0123456789' }));
        // Key column header + value
        expect(html).toContain('Key');
        expect(html).toContain('test-claude');
        // Request ID column header + value + copy affordance
        expect(html).toContain('Request ID');
        expect(html).toContain('20260705ABCDEF0123456789');
        expect(html).toContain('复制');
    });

    it('empty request id → "—" (no copy button, no blank cell)', () => {
        const html = renderToString(renderRow({ tokenName: '', requestId: '' }));
        expect(html).toContain('—');
    });

    it('error row (type=5) → 失败 + error content surfaced (展开/hover 详情)', () => {
        const html = renderToString(
            renderRow({ type: 5, quota: 0, content: 'rate limit exceeded', model: 'claude-opus-4-8' }),
        );
        expect(html).toContain('失败');
        expect(html).toContain('claude-opus-4-8');
        // content surfaced via the badge title attr (also expandable on click)
        expect(html).toContain('rate limit exceeded');
    });

    it('settlement refund row → -¥ amount + 结算退款 label + explanation', () => {
        const html = renderToString(
            renderRow({
                type: 6,
                refundKind: 'settlement',
                costCny: -0.0498,
                content: '按实际用量结算，退还多扣的 $0.0498（预扣 $0.9347，实际 $0.8849）',
            }),
        );
        expect(html).toContain('结算退款');
        expect(html).toContain('-$0.0498');
        expect(html).not.toContain('$-');
        expect(html).toContain('预扣 $0.9347');
        expect(html).not.toContain('失败');
    });

    it('unmatched failure refund row → -¥ amount + 失败退款 label', () => {
        const html = renderToString(
            renderRow({
                type: 6,
                refundKind: 'failure',
                costCny: -2,
                content: '视频任务未生成成功，已自动退还预扣的 $2.00。',
            }),
        );
        expect(html).toContain('失败退款');
        expect(html).toContain('-$2.00');
        expect(html).toContain('bg-status-warning-bg'); // 退款 chip,不是成功/失败 chip
        expect(html).not.toContain('bg-status-success-bg');
        expect(html).not.toContain('bg-status-error-bg');
    });

    it('按张计费的生图行(perImageBilled)→ token 显示 "—"(即使上游报了噪声 token)', () => {
        const html = renderToString(
            renderRow({
                model: 'gemini-3-pro-image-preview',
                perImageBilled: true,
                promptTokens: 31,
                completionTokens: 765,
                useTimeMs: 800,
            }),
        );
        expect(html).toContain('gemini-3-pro-image-preview');
        expect(html).toContain('—');
        expect(html).not.toContain('31 / 765'); // 噪声 token 不外显
    });

    it('按 token 计费的生图行(gpt-image-2, perImageBilled=false)→ 如实显示 token(客户被计费的依据)', () => {
        const html = renderToString(
            renderRow({ model: 'gpt-image-2', perImageBilled: false, promptTokens: 3054, completionTokens: 196 }),
        );
        expect(html).toContain('gpt-image-2');
        expect(html).toContain('3,054 / 196');
    });

    it('有缓存读写 → Tokens 列渲染缓存副行(参照 new-api;prompt-cache 重度用户"输入 2 却 ¥0.07"的解释)', () => {
        const html = renderToString(
            renderRow({
                model: 'claude-opus-5',
                promptTokens: 2,
                completionTokens: 272,
                cacheReadTokens: 127_885,
                cacheWriteTokens: 178,
            }),
        );
        expect(html).toContain('2 / 272');
        expect(html).toContain('缓存读 127,885');
        expect(html).toContain('缓存写 178');
    });

    it('无缓存(读写都 0,绝大多数调用)→ 不渲染缓存副行(表格不加噪)', () => {
        const html = renderToString(renderRow({ cacheReadTokens: 0, cacheWriteTokens: 0 }));
        expect(html).not.toContain('缓存读');
        expect(html).not.toContain('缓存写');
    });

    it('paginates — first 20 rows only, pager controls present', () => {
        const rows = Array.from({ length: 25 }, (_, i) => row({ id: i + 1, model: `mdl-${i + 1}` }));
        const html = renderToString(<CallDetailTable rows={rows} />);
        expect(html).toContain('mdl-20'); // last row on page 1
        expect(html).not.toContain('mdl-21'); // page 2 not rendered initially
        expect(html).toContain('上一页');
        expect(html).toContain('下一页');
        expect(html).toContain('页');
    });
});

function renderRow(o: Partial<CallRow>) {
    return <CallDetailTable rows={[row(o)]} />;
}

describe('<CallDetailTable /> video detail', () => {
    const video: NonNullable<CallRow['video']> = {
        taskId: `task_${'x'.repeat(32)}`,
        phase: 'charge',
        billingUnit: 'seconds',
        tokens: 0,
        seconds: 4,
        resolution: '480p',
        videoInput: 'none',
        ratio: '16:9',
        requestPath: '/v1/videos',
        unitCnyPer1M: null,
        unitCnyPerSecond: 0.125,
        preConsumedCny: null,
        actualCny: null,
        elapsedSec: 207,
    };
    const secondsRow = () => row({ model: 'sd-2-mini', costCny: 0.5, video });

    it('shows the video spec and task duration with an accessible dialog control', () => {
        const html = renderToString(<CallDetailTable rows={[secondsRow()]} />);
        expect(html).toContain('480p · 无参考视频 · 4 秒');
        expect(html).toContain('3m 27s');
        expect(html).not.toContain('100 / 200');
        expect(html).toContain('title="视频任务明细"');
        expect(html).toContain('aria-haspopup="dialog"');
        expect(html).not.toContain('<dialog');
        expect(html).not.toContain('任务信息');
    });

    it('does not substitute HTTP request latency for an unknown seconds-task duration', () => {
        const html = renderToString(
            renderRow({ ...secondsRow(), useTimeMs: 12_300, video: { ...video, elapsedSec: null } }),
        );
        expect(html).not.toContain('12.3s');
        expect(html).toContain('480p · 无参考视频 · 4 秒');
    });

    it('renders the shared billing detail in a dialog, including requested ratio and the verified formula', () => {
        state.expanded = 1;
        const html = renderToString(<CallDetailTable rows={[secondsRow()]} />);
        for (const value of [
            '任务信息',
            '计费依据',
            '请求画幅',
            '16:9',
            '任务耗时（含排队）',
            '4 秒 × $0.125 = $0.50',
        ]) {
            expect(html).toContain(value);
        }
        const dialog = html.match(/<dialog id="([^"]+)"/);
        expect(dialog).not.toBeNull();
        expect(html).toContain(`aria-controls="${dialog?.[1]}"`);
        expect(html).toContain(`aria-labelledby="${dialog?.[1]}-title"`);
        expect(html).toContain('aria-label="关闭视频任务明细"');
        expect(html.match(/<tr[\s>]/g)).toHaveLength(2);
        expect(html).not.toContain('错误详情');
    });

    it('shows official video billing tokens even when the raw token columns are empty', () => {
        const html = renderToString(
            renderRow({
                model: 'doubao-seedance-2-5-260628',
                promptTokens: 0,
                completionTokens: 0,
                video: { ...video, billingUnit: 'tokens', phase: 'estimate', tokens: 58_245, seconds: null },
            }),
        );
        expect(html).toContain('0 / 58,245');
        expect(html).toContain('预扣');
    });

    it('uses the shared settlement breakdown rather than error details for a video refund', () => {
        state.expanded = 1;
        const html = renderToString(
            renderRow({
                ...secondsRow(),
                type: 6,
                refundKind: 'settlement',
                costCny: -0.25,
                video: { ...video, phase: 'settle_refund', preConsumedCny: 0.75, actualCny: 0.5 },
            }),
        );
        expect(html).toContain('-$0.25');
        expect(html).toContain('<dialog');
        expect(html).toContain('实际消费');
        expect(html).toContain('退还金额');
        expect(html).not.toContain('错误详情');
    });

    it('keeps the failed/refunded non-video explanation when no billing detail is available', () => {
        state.expanded = 1;
        const html = renderToString(renderRow({ type: 6, costCny: 0, content: '视频任务失败，已退款', video: null }));
        expect(html).toContain('错误详情');
        expect(html).toContain('视频任务失败，已退款');
        expect(html).not.toContain('任务信息');
    });

    it('supports English specs and expanded details without Chinese or provider-origin labels', () => {
        state.expanded = 1;
        const html = renderToString(
            <LocaleProvider locale="en">
                <CallDetailTable rows={[secondsRow()]} />
            </LocaleProvider>,
        );
        for (const value of [
            'Task information',
            'Billing basis',
            'Requested aspect ratio',
            'Task duration (including queueing)',
            'no reference video',
        ]) {
            expect(html).toContain(value);
        }
        expect(html).not.toMatch(/[\u4e00-\u9fff]|reported by the provider/);
    });
});

describe('<CallDetailTable /> English locale', () => {
    const en = (rows: CallRow[]) =>
        renderToString(
            <LocaleProvider locale="en">
                <CallDetailTable rows={rows} />
            </LocaleProvider>,
        );

    it('empty state in English', () => {
        expect(en([])).toContain('No requests in this period');
    });

    it('headers, badges, cache subline, pager and copy affordance in English', () => {
        const rows = [row({ id: 1, cacheReadTokens: 127_885 }), row({ id: 2, type: 5, content: 'boom', quota: 0 })];
        const html = en(rows);
        expect(html).toContain('Latency');
        expect(html).toContain('Tokens (prompt / completion)');
        expect(html).toContain('>Success<');
        expect(html).toContain('Failed');
        expect(html).toContain('Cache read 127,885');
        expect(html).toContain('2 rows · page 1 / 1');
        expect(html).toContain('Previous');
        expect(html).toContain('Copy full Request ID');
        for (const zh of ['成功', '失败', '缓存读', '上一页', '时长']) expect(html, zh).not.toContain(zh);
    });
});
