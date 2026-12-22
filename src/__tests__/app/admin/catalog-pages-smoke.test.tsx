import { describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

// /admin/models + /admin/pricing are 'use client' pages using next/navigation
// hooks; mock them so renderToString produces the initial (loading) markup
// under node. They sit behind the (console) server auth gate (covered by the
// P1 console-layout test) — this is a pure render smoke.
const navigation = vi.hoisted(() => ({ query: '' }));
vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(navigation.query),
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

    it('opens classified pricing by default and keeps billing reference tools accessible without SSR network calls', () => {
        const network = vi.fn().mockRejectedValue(new Error('SSR network is sealed'));
        vi.stubGlobal('fetch', network);
        try {
            const html = renderToString(<PricingPage />);
            expect(html).toContain('统一定价');
            expect(html).toContain('模型与规格价格');
            expect(html).toContain('官方基础价');
            expect(html).toContain('售卖规则');
            expect(html).toContain('价格总览');
            expect(html).toContain('全部计费类型');
            expect(html).toContain('文本模型');
            expect(html).toContain('视频按 Token');
            expect(html).toContain('视频按秒');
            expect(html).not.toContain('图片按张');
            expect(html).toContain('按次计费');
            expect(html).toContain('按次计费');

            navigation.query = 'view=diagnostics';
            const diagnostics = renderToString(<PricingPage />);
            expect(diagnostics).toContain('核查 new-api 实际计费与目录价格');
            expect(diagnostics).toContain('计费核对');
            expect(diagnostics).not.toContain('全部计费类型');
            expect(diagnostics).not.toContain('计费基准配置');
            expect(network).not.toHaveBeenCalled();
        } finally {
            navigation.query = '';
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
