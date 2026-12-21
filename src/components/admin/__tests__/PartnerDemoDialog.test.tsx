import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultDemoConfig, type DemoAction, type DemoInfo } from '@/lib/partner/demo-types';
import { PartnerDemoDialog, partnerDemoLabel, readDemoConfig, requestDemo } from '../PartnerDemoDialog';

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
