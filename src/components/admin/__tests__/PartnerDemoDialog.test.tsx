import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { simulateDemo } from '@/lib/partner/demo-simulation';
import { defaultDemoConfig, type DemoAction, type DemoInfo } from '@/lib/partner/demo-types';
import { ManualDemoForm, PartnerDemoDialog, partnerDemoLabel, readDemoConfig, requestDemo } from '../PartnerDemoDialog';

const tenantId = '33ec3666-51ed-4456-acdb-7d4a6b620a98';
const endpoint = `/api/admin/tenants/${tenantId}/demo`;
const signal = new AbortController().signal;
const disabled: DemoInfo = { revision: 3, status: 'off', session: null, now: 0 };

afterEach(() => vi.unstubAllGlobals());

describe('per-tenant demo configuration', () => {
    it.each(['zh', 'en'] as const)('explains the isolated demo and waits for the selected tenant (%s)', (locale) => {
        const network = vi.fn();
        vi.stubGlobal('fetch', network);
        const html = renderToStaticMarkup(
            <PartnerDemoDialog
                tenantId={tenantId}
                brandName="Demo A"
                active={true}
                locale={locale}
                isDark={locale === 'en'}
                onStatus={vi.fn()}
                onClose={vi.fn()}
            />,
        );
        expect(html).toContain('Demo A');
        expect(html).toContain(locale === 'zh' ? '模拟不会调用模型或扣除真实余额' : 'No model calls or real charges');
        expect(html).toContain(locale === 'zh' ? '示例数据' : 'Sample data');
        expect(html).toContain(locale === 'zh' ? '代理无法切换到真实账目' : 'partner cannot switch to live records');
        expect(html).not.toContain('<form');
        expect(network).not.toHaveBeenCalled();
        expect(
            new Set(
                (['off', 'running', 'paused', 'expired'] as const).map((status) => partnerDemoLabel(locale, status)),
            ).size,
        ).toBe(4);
    });

    function form() {
        const data = new FormData();
        for (const [key, value] of Object.entries(defaultDemoConfig)) {
            if (Array.isArray(value)) value.forEach((model) => data.append(key, model));
            else data.set(key, String(value));
        }
        return data;
    }

    it('passes whole yuan, seconds and selected model types, including zero days of history', () => {
        const data = form();
        expect(readDemoConfig(data, 'zh')).toEqual(defaultDemoConfig);
        data.set('historyDays', '0');
        data.set('models', 'image');
        data.set('initialBalance', '12345');
        expect(readDemoConfig(data, 'en')).toEqual({
            ...defaultDemoConfig,
            historyDays: 0,
            models: ['image'],
            initialBalance: 12345,
        });
    });

    it.each([
        ['dailyMin', '2500'],
        ['intervalMax', '4'],
        ['intervalMin', '61'],
        ['historyDays', ''],
        ['durationDays', '31'],
        ['customers', '0'],
        ['customers', '500.5'],
        ['models', 'all'],
    ])('rejects invalid %s=%s', (name, value) => {
        const data = form();
        data.set(name, value);
        expect(readDemoConfig(data, 'zh')).toBeTypeOf('string');
    });

    it('loads uncached status and targets only this tenant with the last seen revision', async () => {
        const fetcher = vi.fn().mockImplementation(async () => Response.json(disabled));
        vi.stubGlobal('fetch', fetcher);
        expect(await requestDemo(tenantId, 'zh', signal)).toEqual(disabled);
        expect(fetcher).toHaveBeenCalledWith(endpoint, { method: 'GET', cache: 'no-store', signal });
        const changes: DemoAction[] = [
            { action: 'configure', revision: 3, config: defaultDemoConfig },
            { action: 'pause', revision: 4 },
            { action: 'resume', revision: 5 },
            { action: 'reset', revision: 6 },
            { action: 'disable', revision: 7 },
        ];
        for (const change of changes) {
            await requestDemo(tenantId, 'zh', signal, change);
            expect(fetcher).toHaveBeenLastCalledWith(
                endpoint,
                expect.objectContaining({
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(change),
                }),
            );
        }
        expect(fetcher).toHaveBeenCalledTimes(1 + changes.length);
    });

    it('reports conflicts without retrying a stale or destructive operation', async () => {
        const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 409 }));
        vi.stubGlobal('fetch', fetcher);
        await expect(requestDemo(tenantId, 'zh', signal, { action: 'reset', revision: 1 })).rejects.toThrow(
            '重新打开窗口',
        );
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('rejects incomplete status responses before enabling controls', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...disabled, status: 'running' })));
        await expect(requestDemo(tenantId, 'en', signal)).rejects.toThrow('Unable to verify');
    });
});

describe('superadmin manual demo calls', () => {
    const manual = { action: 'manual', revision: 5, seed: 42, customerId: 2, model: 'video' } as const;
    function snapshot(status: 'running' | 'paused', initialBalance = 1000): DemoInfo {
        const start = Date.parse('2026-12-21T12:00:00+08:00');
        return {
            status,
            revision: 6,
            now: start + 500,
            session: {
                seed: manual.seed,
                config: {
                    ...defaultDemoConfig,
                    initialBalance,
                    customers: 2,
                    historyDays: 0,
                    models: ['image', 'video'],
                },
                startedAt: start,
                expiresAt: start + 86_400_000,
                pauses: status === 'paused' ? [{ start, end: null }] : [],
                manual: [{ at: start + 500, customerId: manual.customerId, model: manual.model }],
            },
        };
    }

    function render(info: DemoInfo, locale: 'zh' | 'en', submitted: boolean) {
        return renderToStaticMarkup(
            <ManualDemoForm
                info={info}
                locale={locale}
                isDark={locale === 'en'}
                saving={false}
                dirty={true}
                submitted={submitted}
                onCall={vi.fn()}
            />,
        );
    }

    it.each(['running', 'paused'] as const)(
        'uses the saved customer and model choices while %s, even with a draft',
        (status) => {
            const info = snapshot(status);
            const html = render(info, 'zh', false);
            const aliases = simulateDemo(info.session!, info.now).customers.map((customer) => customer.name);
            expect(html).toContain('模拟一笔');
            expect(html).toContain('已保存的配置');
            expect(html).toContain('保留未保存的修改');
            expect(html).toContain(aliases[0]);
            expect(html).toContain(aliases[1]);
            expect(html.match(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g)).toHaveLength(2);
            expect(html).toContain('GPT Image 2');
            expect(html).toContain('Seedance 2.0');
            expect(html).not.toContain('GPT-5.5');
            expect(html).not.toContain('客户扣款');
        },
    );

    it('hides controls when off or expired even if the admin can still read old data', () => {
        expect(render(disabled, 'zh', false)).toBe('');
        expect(render({ ...snapshot('paused'), status: 'expired' }, 'zh', false)).toBe('');
    });

    it('puts a manual call only on the selected admin tenant and replays the confirmed charges', async () => {
        const fetcher = vi.fn().mockResolvedValue(Response.json(snapshot('paused')));
        vi.stubGlobal('fetch', fetcher);
        const response = await requestDemo(tenantId, 'zh', signal, manual);
        expect(fetcher).toHaveBeenCalledOnce();
        expect(fetcher).toHaveBeenCalledWith(
            endpoint,
            expect.objectContaining({ method: 'PUT', body: JSON.stringify(manual) }),
        );
        const alias = simulateDemo(response.session!, response.now).customers[manual.customerId - 1].name;
        expect(render(response, 'zh', true)).toContain(
            `${alias} · Seedance 2.0 · 客户扣款 ¥10.00，运营扣款 ¥6.00，利润 ¥4.00`,
        );
        expect(render(response, 'en', true)).toContain('Customer charge ¥10.00 · Operating cost ¥6.00 · Profit ¥4.00');
    });

    it('reports insufficient virtual funds without a charge', () => {
        const info = snapshot('running', 1);
        expect(render(info, 'zh', true)).toContain('虚拟余额不足，本次未扣款');
        expect(render(info, 'en', true)).toContain('Insufficient simulated funds. No charge.');
        expect(render(info, 'zh', true)).not.toContain('客户扣款');
    });

    it('does not report a different session or prior call as the result', async () => {
        const fetcher = vi.fn().mockImplementation(async () => Response.json(snapshot('running')));
        vi.stubGlobal('fetch', fetcher);
        for (const change of [{ seed: 1234 }, { customerId: 1 }, { revision: 6 }, { model: 'image' as const }]) {
            await expect(requestDemo(tenantId, 'en', signal, { ...manual, ...change })).rejects.toThrow(
                'Unable to verify',
            );
        }
    });

    it('explains the manual limit without retrying a charge', async () => {
        const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 429 }));
        vi.stubGlobal('fetch', fetcher);
        await expect(requestDemo(tenantId, 'zh', signal, manual)).rejects.toThrow('手动模拟已达上限');
        expect(fetcher).toHaveBeenCalledOnce();
    });
});
