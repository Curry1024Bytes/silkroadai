import { describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

// /admin/models + /admin/pricing are 'use client' pages using next/navigation
// hooks; mock them so renderToString produces the initial (loading) markup
// under node. They sit behind the (console) server auth gate (covered by the
// P1 console-layout test) — this is a pure render smoke.
vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(),
    usePathname: () => '/admin/models',
}));

import ModelsPage from '@/app/admin/(console)/models/page';
import PricingPage from '@/app/admin/(console)/pricing/page';
import ChannelGroupsPage from '@/app/admin/(console)/channel-groups/page';
import ModelPublishDialog from '@/components/admin/ModelPublishDialog';
import type { ModelPublishPreview } from '@/lib/admin/model-publish';

const PAGES = [
    ['/admin/models', ModelsPage],
    ['/admin/pricing', PricingPage],
] as const;

describe('admin catalog pages — SSR smoke (P2)', () => {
    it.each(PAGES)('%s renders without crashing', (_label, Page) => {
        const html = renderToString(<Page />);
        expect(html.length).toBeGreaterThan(0);
    });

    it('labels model import and publication directions explicitly', () => {
        const network = vi.fn().mockRejectedValue(new Error('SSR network is sealed'));
        vi.stubGlobal('fetch', network);
        try {
            const modelsHtml = renderToString(<ModelsPage />);
            expect(modelsHtml).toContain('同步到 new-api');
            expect(modelsHtml).toContain('从 new-api 导入');

            const groupsHtml = renderToString(<ChannelGroupsPage />);
            expect(groupsHtml).toContain('从 new-api 更新目录');
            expect(network).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('explains the buy/sell rate pricing model without touching the network', () => {
        const network = vi.fn().mockRejectedValue(new Error('SSR network is sealed'));
        vi.stubGlobal('fetch', network);
        try {
            const html = renderToString(<PricingPage />);
            expect(html).toContain('客户价 = 模型基础价(官方 $)× 售价率');
            expect(html).toContain('进货率');
            expect(html).toContain('模型基础价');
            expect(html).toContain('价格总览');
            expect(network).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('shows per-channel mapping decisions and starts with no selections', () => {
        const preview: ModelPublishPreview = {
            preview_token: 'test-preview',
            blocked: null,
            channels: [
                {
                    id: 21,
                    name: '视频渠道',
                    changes: [
                        { slug: 'new-model', status: 'eligible', reason: 'new_model', from: null, to: 'target-1' },
                        {
                            slug: 'same-model',
                            status: 'unnecessary',
                            reason: 'existing_channel_mapping',
                            from: 'existing-target',
                            to: 'existing-target',
                        },
                        {
                            slug: 'conflict-model',
                            status: 'blocked',
                            reason: 'mapping_conflict',
                            from: 'old-target',
                            to: 'new-target',
                        },
                    ],
                },
            ],
        };
        const renderPreview = (data: ModelPublishPreview) =>
            renderToString(
                <ModelPublishDialog
                    preview={data}
                    locale="zh"
                    isDark={false}
                    applying={false}
                    error=""
                    onCancel={vi.fn()}
                    onConfirm={vi.fn()}
                />,
            );

        const html = renderPreview(preview);
        expect(html).toContain('视频渠道 #21');
        expect(html).toContain('当前映射');
        expect(html).toContain('目标映射');
        expect(html).toContain('old-target');
        expect(html).toContain('new-target');
        expect(html).toContain('当前映射与目标冲突');
        expect(html).toContain('无需同步');
        expect(html).toContain('模型已登记，沿用渠道转发映射');
        expect(html).toContain('已选 0 条');
        expect(html).not.toContain('checked=""');
        const checkboxes = html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? [];
        expect(checkboxes).toHaveLength(3);
        expect(checkboxes[0]).not.toContain('disabled=""');
        expect(checkboxes[1]).toContain('disabled=""');
        expect(checkboxes[2]).toContain('disabled=""');
        expect(html).toMatch(/<button[^>]*disabled=""[^>]*>确认同步<\/button>/);

        const blocked = renderPreview({ ...preview, blocked: [{ code: 'invalid_default_count', count: 0 }] });
        expect(blocked).toContain('请检查启用档次');
        expect(
            blocked.match(/<input[^>]*type="checkbox"[^>]*>/g)?.every((input) => input.includes('disabled=""')),
        ).toBe(true);
    });
});
