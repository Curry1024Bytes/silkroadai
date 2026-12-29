/**
 * /pricing page SSR smoke — same shallow renderToString pattern as the
 * models-page test. Mocks prisma at the boundary (catalogModel + channelGroup)
 * so the page is deterministic without a DB.
 *
 * 契约:目录同源(effective_from 降序首条 = 现行价)/ HIDDEN_MODELS 不上表 /
 * 停用档次不挂公开价 / 无价模型不渲染 / DB 抖动渲染错误横幅不炸页。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import type { TieredPricingDetails } from '@/lib/admin/pricing-publish-types';

const mockFindManyCatalog = vi.fn();
const mockFindManyGroups = vi.fn();
const mockCurrentUser = vi.fn();
const mockMultipliers = vi.fn();
const mockGetOption = vi.fn();
const mockQuotes = vi.fn();
const mockHostTenant = vi.fn();
vi.mock('@/lib/tenant/resolve', () => ({ resolveTenantByHost: () => mockHostTenant() }));
vi.mock('@/lib/partner/model-pricing', () => ({ loadPartnerModelQuotes: (...args: unknown[]) => mockQuotes(...args) }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser: (...args: unknown[]) => mockCurrentUser(...args) }));
vi.mock('@/lib/newapi/client', () => ({ getOption: (...args: unknown[]) => mockGetOption(...args) }));
vi.mock('@/lib/newapi/user-tier-multiplier', () => ({
    listUserTierMultipliers: (...args: unknown[]) => mockMultipliers(...args),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        customerOfficialPriceRule: { count: async () => 0, findMany: async () => [] },
        catalogModel: { findMany: (...a: unknown[]) => mockFindManyCatalog(...a) },
        channelGroup: { findMany: (...a: unknown[]) => mockFindManyGroups(...a) },
    },
}));

import PricingPage from '@/app/pricing/page';

const price = (tier: string, opts: { in?: number | null; out?: number | null; img?: number | null } = {}) => ({
    tier,
    input_cny_per_1m: opts.in ?? null,
    output_cny_per_1m: opts.out ?? null,
    per_image_cny: opts.img ?? null,
});

const model = (slug: string, display_name: string, prices: ReturnType<typeof price>[]) => ({
    slug,
    display_name,
    upstream_map: Object.fromEntries(
        [...new Set(prices.map((row) => row.tier))].map((tier) => [tier, { channel_id: 1, upstream_model: slug }]),
    ),
    prices,
});

const videoTokenPrice = (tier: string, resolutions: string[], unsupported4kPrice: number) => ({
    ...price(tier),
    billing_details: {
        version: 1 as const,
        mode: 'video_token' as const,
        unit: 'cny_per_million_tokens' as const,
        cells: resolutions.flatMap((resolution) =>
            (['none', 'video'] as const).map((video_input) => ({
                resolution: resolution as '480p' | '720p' | '1080p' | '4k',
                video_input,
                price: resolution === '4k' ? unsupported4kPrice : 1,
            })),
        ),
    },
});

const GROUPS = [
    { key: 'pool', display_name: '默认(号池为主)', tier_level: 0 },
    { key: 'geminit3', display_name: 'geminit3', tier_level: 0 },
    { key: 'official', display_name: 'Claude官方稳定', tier_level: 1 },
];

beforeEach(() => {
    vi.clearAllMocks();
    mockHostTenant.mockReset().mockResolvedValue({ id: '00000000-0000-0000-0000-000000000001' });
    mockQuotes.mockReset();
    mockFindManyGroups.mockResolvedValue(GROUPS);
    mockCurrentUser.mockReset().mockResolvedValue(null);
    mockMultipliers.mockReset().mockResolvedValue([]);
    mockGetOption.mockReset().mockResolvedValue('{}');
});

const tieredPrice = (): ReturnType<typeof price> & { billing_details: TieredPricingDetails } => ({
    ...price('enterprise', { in: 0.8, out: 4.8 }),
    billing_details: {
        version: 1,
        mode: 'tiered_token',
        unit: 'cny_per_million_tokens',
        semantics: 'whole_request',
        tiers: [
            {
                name: 'base',
                min_input_tokens: null,
                max_input_tokens: 272000,
                min_inclusive: false,
                max_inclusive: false,
                rates: { input: 0.8, output: 4.8, cache_read: 0.08, cache_write: null, cache_write_1h: null },
            },
            {
                name: 'long',
                min_input_tokens: 272000,
                max_input_tokens: null,
                min_inclusive: true,
                max_inclusive: false,
                rates: { input: 1.6, output: 7.2, cache_read: 0.16, cache_write: null, cache_write_1h: null },
            },
        ],
    },
});

describe('<PricingPage /> SSR', () => {
    it.each([true, false])(
        'uses the verified partner scope (owner: %s) without multiplying a final price or displaying fixed conversion ratios',
        async (forOwner) => {
            mockHostTenant.mockResolvedValue({ id: 'partner', partner_owner_id: 'owner', status: 'active' });
            mockCurrentUser.mockResolvedValue({ id: forOwner ? 'owner' : 'customer', tenant_id: 'partner' });
            mockFindManyGroups.mockResolvedValue([{ ...GROUPS[0], newapi_group: 'standard', billing_unit: 'call' }]);
            mockFindManyCatalog.mockResolvedValue([
                model('gpt-5.5', 'Chat', [price('pool', { in: 32 })]),
                model('gpt-image', 'Image', [price('pool', { img: 99 })]),
            ]);
            mockQuotes.mockImplementation(async (_tenant, options) => ({
                openTiers: new Set(['pool']),
                prices: new Map([
                    ['gpt-5.5\u0000pool', price('pool', { in: options.forOwner ? 3.8 : 4.14 })],
                    ['gpt-image\u0000pool', price('pool', { img: 0.25 })],
                ]),
                ratios: new Map([
                    ['gpt-5.5\u0000pool', options.forOwner ? 0.38 : 0.414],
                    ['gpt-image\u0000pool', 0.9132],
                ]),
            }));
            const html = renderToString(await PricingPage());
            expect(mockQuotes).toHaveBeenCalledWith('partner', { forOwner });
            expect(mockGetOption).not.toHaveBeenCalled();
            expect(mockMultipliers).not.toHaveBeenCalled();
            expect(html).toContain(forOwner ? '$3.8' : '$4.14');
            expect(html).toContain(forOwner ? '0.38x' : '0.414x');
            expect(html).toContain('>按 Token<');
            expect(html).not.toContain(forOwner ? '$4.14' : '$3.8');
            expect(html).toContain('按次');
            expect(html).toContain('$0.25 / 次');
            expect(html).not.toMatch(/0\.9132|\$32|\$99|\$0\.25 \/ 张/);
        },
    );
    it('keeps the neutral group multiplier visible alongside model-specific billing details', async () => {
        mockGetOption.mockResolvedValue('{"standard":1}');
        mockFindManyGroups.mockResolvedValue([{ ...GROUPS[0], newapi_group: 'standard' }]);
        mockFindManyCatalog.mockResolvedValue([
            model('gpt-5.5', 'Chat', [price('pool', { in: 3 })]),
            model('dall-e', 'Image', [price('pool', { img: 0.2 })]),
            model('audio', 'Audio', [price('pool', { img: 0.1 })]),
            model('wan-video', 'Video', [
                Object.assign(price('pool'), {
                    billing_details: {
                        version: 1,
                        mode: 'media',
                        unit: 'cny_per_second',
                        default_price: 0.5,
                        resolution_prices: {},
                    },
                }),
            ]),
        ]);
        const html = renderToString(await PricingPage());
        expect(html.match(/>1x</g)).toHaveLength(4);
        for (const unit of ['按 Token', '按次', '按秒']) expect(html).toContain('>' + unit + '<');
        expect(html).not.toContain('>按张<');
        for (const text of ['$0.2 / 次', '$0.1 / 次', '$0.5 / 秒']) expect(html).toContain('>' + text + '<');
        expect(html).not.toContain('生图 $/张');
    });
    it('hides Seedance 2.5 4K while retaining Seedance 2.0 4K', async () => {
        mockFindManyCatalog.mockResolvedValue([
            model('doubao-seedance-2-5-260628', 'Seedance 2.5', [
                videoTokenPrice('pool', ['480p', '720p', '1080p', '4k'], 99),
            ]),
            model('seedance2.0-pro-720p', 'Seedance 2.0', [
                videoTokenPrice('pool', ['480p', '720p', '1080p', '4k'], 88),
            ]),
        ]);

        const html = renderToString(await PricingPage());

        expect(html).toContain('Seedance 2.5');
        expect(html).toContain('Seedance 2.0');
        expect(html).not.toContain('$99');
        expect(html).toContain('4k · 无参考视频 $88');
    });

    it('renders every resolution and the correct video unit and scheduled discount', async () => {
        const details = {
            version: 1,
            mode: 'media',
            unit: 'cny_per_second',
            default_price: null,
            resolution_prices: { '768p': 1, '1080p': 1.5 },
            scheduled_discount: { start: '22:00', end: '08:00', timezone: 'Asia/Shanghai', multiplier: 0.5 },
        };
        const row = { ...price('pool'), billing_details: details };
        mockFindManyCatalog.mockResolvedValue([model('video-test', 'Video Test', [row])]);
        const html = renderToString(await PricingPage());
        for (const text of ['768p', '1080p', '$1.5 / 秒', '22:00–08:00', '北京时间', '× 0.5'])
            expect(html).toContain(text);
        expect(html).not.toContain('价格暂时不可用');
    });
    it('shows verified uniform prices at every length and keeps the exact dedicated cache rate', async () => {
        mockCurrentUser.mockResolvedValue({ id: 'dedicated-customer' });
        mockMultipliers.mockResolvedValue([{ newapi_billing_group: 'Enterprise', multiplier: 0.18 }]);
        mockFindManyGroups.mockResolvedValue([
            { key: 'enterprise', display_name: '企业档', newapi_group: 'Enterprise', tier_level: 1 },
        ]);
        mockGetOption.mockResolvedValue('{"Enterprise":0.16}');
        const row = tieredPrice();
        row.billing_details.tiers = [{ ...row.billing_details.tiers[0], name: 'uniform', max_input_tokens: null }];
        mockFindManyCatalog.mockResolvedValue([model('gpt-5.5', 'GPT 5.5', [row])]);
        const html = renderToString(await PricingPage());
        expect(html).toContain('统一单价 · 不随输入长度变化');
        expect(html).toContain('所有输入长度均使用以下单价');
        expect(html).not.toContain('阶梯');
        expect(html).not.toContain('272,000');
        for (const amount of ['0.9', '5.4', '0.09'])
            expect(html).toMatch(new RegExp(`\\$(?:<!-- -->)?${amount.replace('.', '\\.')}<`));
    });
    it('renders full tier/cache prices with the exact whole-request threshold, not a misleading single quote', async () => {
        mockFindManyGroups.mockResolvedValue([
            { key: 'enterprise', display_name: '企业档', newapi_group: 'Enterprise', tier_level: 1 },
        ]);
        mockGetOption.mockResolvedValue('{"Enterprise":0.16}');
        mockFindManyCatalog.mockResolvedValue([model('gpt-5.5', 'GPT 5.5', [tieredPrice()])]);
        const html = renderToString(await PricingPage());
        expect(html).toContain('阶梯计费 · 此行显示首档');
        expect(html).toContain('完整输入 token &lt; 272,000');
        expect(html).toContain('完整输入 token ≥ 272,000');
        expect(html).toContain('整次请求按该档计费；不是分段累进');
        for (const amount of ['0.8', '4.8', '0.08', '1.6', '7.2', '0.16'])
            expect(html).toMatch(new RegExp(`\\$(?:<!-- -->)?${amount.replace('.', '\\.')}<`));
    });
    it('replaces public ratios for a dedicated customer in both scalar and full tier/cache quotes', async () => {
        mockCurrentUser.mockResolvedValue({ id: 'dedicated-customer' });
        mockMultipliers.mockResolvedValue([{ newapi_billing_group: 'Enterprise', multiplier: 0.18 }]);
        mockFindManyGroups.mockResolvedValue([
            { key: 'enterprise', display_name: '企业档', newapi_group: 'Enterprise', tier_level: 1 },
        ]);
        mockGetOption.mockResolvedValue('{"Enterprise":0.16}');
        mockFindManyCatalog.mockResolvedValue([
            model('gpt-5.5', 'GPT 5.5', [tieredPrice()]),
            model('gpt-5.4', 'GPT 5.4', [price('enterprise', { in: 0.4, out: 2.4 })]),
        ]);
        const html = renderToString(await PricingPage());
        for (const amount of ['0.9', '5.4', '0.09', '1.8', '8.1', '0.18', '0.45', '2.7'])
            expect(html).toMatch(new RegExp(`\\$(?:<!-- -->)?${amount.replace('.', '\\.')}<`));
        expect(html).not.toMatch(/\$(?:<!-- -->)?7\.2</);
        expect(mockMultipliers).toHaveBeenCalledWith('dedicated-customer');
    });
    it('does not substitute public prices when dedicated lookup or required public ratio verification fails', async () => {
        mockCurrentUser.mockResolvedValue({ id: 'dedicated-customer' });
        mockFindManyGroups.mockResolvedValue([
            { key: 'enterprise', display_name: '企业档', newapi_group: 'Enterprise', tier_level: 1 },
        ]);
        mockFindManyCatalog.mockResolvedValue([model('gpt-5.5', 'GPT 5.5', [tieredPrice()])]);
        mockMultipliers.mockRejectedValue(new Error('override unavailable'));
        expect(renderToString(await PricingPage())).toContain('当前无法获取价格表');
        mockMultipliers.mockResolvedValue([{ newapi_billing_group: 'Enterprise', multiplier: 0.18 }]);
        mockGetOption.mockResolvedValue('{}');
        const html = renderToString(await PricingPage());
        expect(html).toContain('当前无法获取价格表');
        expect(html).not.toContain('GPT 5.5');
    });
    it('fails closed on corrupt dynamic metadata rather than displaying first-tier scalar prices as fixed pricing', async () => {
        mockFindManyGroups.mockResolvedValue([{ key: 'enterprise', display_name: '企业档', tier_level: 1 }]);
        const row = tieredPrice();
        row.billing_details.tiers[1].min_inclusive = false;
        mockFindManyCatalog.mockResolvedValue([model('gpt-5.5', 'GPT 5.5', [row])]);
        const html = renderToString(await PricingPage());
        expect(html).toContain('当前无法获取价格表');
        expect(html).not.toContain('GPT 5.5');
    });
    it('renders vendor sections with per-tier prices (¥ trimmed, tier display names)', async () => {
        mockFindManyCatalog.mockResolvedValue([
            model('claude-opus-4-8', 'Claude Opus 4 8', [
                // 降序首条 = 现行价 ¥6;第二条是被取代的历史版本 ¥13.3714,不得渲染
                price('pool', { in: 6, out: 30 }),
                price('pool', { in: 13.3714, out: 66.8571 }),
                price('official', { in: 17, out: 85 }),
            ]),
            model('gemini-3.1-flash-image-preview', 'Gemini 3.1 Flash Image Preview', [
                price('geminit3', { img: 0.1 }),
            ]),
        ]);
        const html = renderToString(await PricingPage());

        expect(html).toContain('模型价格');
        // 厂商分组:Anthropic + Google 各一节
        expect(html).toContain('Anthropic');
        expect(html).toContain('Google');
        // 现行价渲染 + 历史价不渲染
        expect(html).toContain('$6');
        expect(html).toContain('$30');
        expect(html).toContain('$17');
        expect(html).not.toContain('13.3714');
        // 档次用 ChannelGroup.display_name
        expect(html).toContain('默认(号池为主)');
        expect(html).toContain('Claude官方稳定');
        // 生图按次:¥0.1
        expect(html).toContain('$0.1');
        // 模型名用 CatalogModel.display_name;slug 不再渲染(2026-11-09:对客只显示展示名)
        expect(html).toContain('Gemini 3.1 Flash Image Preview');
        expect(html).not.toContain('gemini-3.1-flash-image-preview');
    });

    it('skips HIDDEN_MODELS, disabled tiers, and models with no displayable price', async () => {
        mockFindManyCatalog.mockResolvedValue([
            // HIDDEN_MODELS(下架中,目录价还是错的)→ 不上表
            model('gpt-5.3-codex-spark', 'Gpt 5.3 Codex Spark', [price('official-gpt', { in: 1.04, out: 6.24 })]),
            // 只有停用档(不在 enabled ChannelGroup 里)有价 → 整个模型不上表
            model('gpt-image-2-4k', 'Gpt Image 2 4k', [price('official-image2-4k', { img: 0.5 })]),
            // 全无价 → 不上表
            model('gpt-5.2', 'Gpt 5.2', []),
            // 正常行,证明页面不是整个空的
            model('gpt-5.5', 'Gpt 5.5', [price('pool', { in: 1, out: 6 })]),
        ]);
        const html = renderToString(await PricingPage());

        // 断言用展示名:slug 不再渲染,所以排除项也按展示名核
        expect(html).toContain('Gpt 5.5');
        expect(html).not.toContain('Codex Spark');
        expect(html).not.toContain('1.04');
        expect(html).not.toContain('Gpt Image 2 4k');
        expect(html).not.toContain('Gpt 5.2');
        // 已标价模型计数只数上表的(JSX 文本节点间有 <!-- --> 注释,用正则)
        expect(html).toMatch(/共 (<!-- -->)?1(<!-- -->)? 个已标价模型/);
    });

    it('does not publish a historical tier price after that tier is removed from upstream_map', async () => {
        mockFindManyCatalog.mockResolvedValue([
            {
                ...model('gpt-5.5', 'Gpt 5.5', [price('pool', { in: 1, out: 6 })]),
                upstream_map: {},
            },
        ]);
        const html = renderToString(await PricingPage());
        expect(html).not.toContain('gpt-5.5');
        expect(html).toMatch(/共 (<!-- -->)?0(<!-- -->)? 个已标价模型/);
    });

    it('renders error banner (not a crash) when the DB read throws', async () => {
        mockFindManyCatalog.mockRejectedValue(new Error('db down'));
        const html = renderToString(await PricingPage());
        expect(html).toContain('当前无法获取价格表');
        expect(html).toContain('模型价格'); // chrome 仍在
    });
});

describe('/pricing — 登录客户按专属倍率显示(2026-10-23)', () => {
    const SESSION_USER = { id: 'u-1', newapi_user_id: 816, newapi_access_token: 'cust-token' };
    function catalog() {
        mockFindManyGroups.mockResolvedValue(
            GROUPS.map((g) => ({ ...g, newapi_group: g.key === 'official' ? 'official' : 'default' })),
        );
        mockFindManyCatalog.mockResolvedValue([
            model('claude-opus-4-8', 'Claude Opus 4 8', [
                price('pool', { in: 6, out: 30 }),
                price('official', { in: 17, out: 85 }),
            ]),
        ]);
    }

    it('anonymous: no banner, list prices', async () => {
        catalog();
        const html = renderToString(await PricingPage());
        expect(html).not.toContain('已按您的专属倍率');
        expect(html).not.toContain('专属价');
        expect(mockMultipliers).not.toHaveBeenCalled();
    });

    it('logged-in customer with an override on official → banner + scaled official prices, pool untouched', async () => {
        catalog();
        mockCurrentUser.mockResolvedValue(SESSION_USER);
        mockGetOption.mockResolvedValue(JSON.stringify({ default: 1.3, official: 3.5 }));
        mockMultipliers.mockResolvedValue([
            { tier_key: 'official', newapi_billing_group: 'official', multiplier: 1.75 },
        ]);
        const html = renderToString(await PricingPage());
        expect(mockMultipliers).toHaveBeenCalledWith(SESSION_USER.id);
        expect(html).toContain('已按您的专属倍率显示价格');
        expect(html).toContain('Claude官方稳定');
        expect(html).toContain('专属价');
        expect(html).toContain('$8.5'); // 17 × 0.5
        expect(html).toContain('$42.5'); // 85 × 0.5
        expect(html).toContain('$6'); // pool 原价
        expect(html).not.toContain('$17');
    });

    it('session lookup failure does not silently return public prices', async () => {
        catalog();
        mockCurrentUser.mockRejectedValue(new Error('session unavailable'));
        const html = renderToString(await PricingPage());
        expect(html).toContain('当前无法获取价格表');
        expect(html).not.toContain('$17');
    });

    it('logged-in customer without overrides → identical to anonymous', async () => {
        catalog();
        mockCurrentUser.mockResolvedValue(SESSION_USER);
        mockGetOption.mockResolvedValue(JSON.stringify({ default: 1.3, official: 3.5 }));
        mockMultipliers.mockResolvedValue([]);
        const html = renderToString(await PricingPage());
        expect(html).not.toContain('已按您的专属倍率');
        expect(html).toContain('$17');
    });
});
