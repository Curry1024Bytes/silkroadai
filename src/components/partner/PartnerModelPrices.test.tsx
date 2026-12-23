import { isValidElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
    PartnerModelPricingRow,
    PartnerPriceCell,
    PartnerWholesaleAmountUnit,
} from '@/lib/partner/model-pricing-types';
import { PartnerModelPrices } from './PartnerModelPrices';

const fixture = vi.hoisted(() => ({
    response: null as unknown,
    states: [] as unknown[],
    cursor: 0,
}));

vi.mock('react', async (load) => ({
    ...(await load<typeof import('react')>()),
    // Model the component's client state transitions without requiring a browser or network.
    useEffect: () => {},
    useId: () => 'pricing-test',
    useState: (initial: unknown) => {
        const index = fixture.cursor++;
        if (!(index in fixture.states)) fixture.states[index] = index === 0 ? fixture.response : initial;
        return [
            fixture.states[index],
            (update: unknown) => {
                fixture.states[index] = typeof update === 'function' ? update(fixture.states[index]) : update;
            },
        ];
    },
}));

function cell(
    condition = '',
    base_cny: number | null = null,
    values: Partial<PartnerPriceCell> = {},
): PartnerPriceCell {
    return {
        condition,
        label: condition || '整模型',
        base_cny,
        wholesale_ratio: null,
        retail_ratio: null,
        owner_ratio: null,
        effective_wholesale_ratio: null,
        effective_retail_ratio: null,
        effective_owner_ratio: null,
        ...values,
    };
}

function model(
    name: string,
    unit: PartnerWholesaleAmountUnit | undefined,
    values: Partial<PartnerModelPricingRow> = {},
): PartnerModelPricingRow {
    return {
        group_key: 'group',
        group_name: 'Group',
        billing_group: 'Group',
        model: name,
        display_name: name,
        basis: 'native',
        reference_source: null,
        supports_group_default: true,
        wholesale_amount_unit: unit,
        base_prices: [{ key: 'base', label: '', amount: 2, unit: unit ?? 'million_tokens' }],
        cells: [cell()],
        ...values,
    };
}

function load(prices: PartnerModelPricingRow[], extra: Record<string, unknown> = {}) {
    fixture.response = {
        prices,
        group_defaults: [
            {
                group_key: 'group',
                group_name: 'Group',
                billing_group: 'Group',
                wholesale_ratio: 2,
                retail_ratio: null,
                owner_ratio: null,
            },
        ],
        ...extra,
    };
}

type ControlProps = {
    children?: ReactNode;
    'aria-label'?: string;
    value?: string;
    placeholder?: string;
    disabled?: boolean;
    onChange?: (event: { target: { value: string } }) => void;
    onClick?: () => unknown;
};

function collectControls(node: ReactNode, type: string): ControlProps[] {
    if (Array.isArray(node)) return node.flatMap((child) => collectControls(child, type));
    if (!isValidElement<ControlProps>(node)) return [];
    return [...(node.type === type ? [node.props] : []), ...collectControls(node.props.children, type)];
}

function collectModelPriceSummaries(node: ReactNode): Array<Array<number | null>> {
    if (Array.isArray(node)) return node.flatMap(collectModelPriceSummaries);
    if (!isValidElement<{ children?: ReactNode; prices?: Array<{ ratio: number | null }> }>(node)) return [];
    const isSummary = typeof node.type === 'function' && (node.type as { name?: string }).name === 'ModelPriceSummary';
    return [
        ...(isSummary ? [node.props.prices?.map(({ ratio }) => ratio) ?? []] : []),
        ...collectModelPriceSummaries(node.props.children),
    ];
}

function render(
    side: 'wholesale' | 'retail' = 'wholesale',
    options: { allowOwnerPriceEdit?: boolean; allowWholesalePriceEdit?: boolean } = {},
) {
    fixture.cursor = 0;
    return PartnerModelPrices({ endpoint: '/pricing-test', side, allowOwnerPriceEdit: false, ...options });
}

function expand(side: 'wholesale' | 'retail' = 'wholesale') {
    const buttons = collectControls(render(side), 'button');
    buttons.find((props) => props['aria-label']?.startsWith('Group 单模型定价'))?.onClick?.();
    return render(side);
}

function input(tree: ReactNode, label: string) {
    const control = collectControls(tree, 'input').find((props) => props['aria-label'] === label);
    expect(control, label).toBeDefined();
    return control!;
}

function change(tree: ReactNode, label: string, value: string) {
    input(tree, label).onChange?.({ target: { value } });
}

function saveButton(tree: ReactNode) {
    const control = collectControls(tree, 'button')[0];
    expect(control).toBeDefined();
    return control;
}

const fetchMock = vi.fn();

async function save(tree: ReactNode) {
    expect(saveButton(tree).disabled).toBe(false);
    await saveButton(tree).onClick?.();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    return JSON.parse(fetchMock.mock.calls[0][1].body);
}

beforeEach(() => {
    fixture.states = [];
    fetchMock.mockReset().mockImplementation(() => Promise.resolve({ ok: true, json: async () => fixture.response }));
    vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe('shared wholesale pricing editor', () => {
    it('summarizes effective self-use prices when the group has no explicit default', () => {
        load(
            [
                model('Markup model', undefined, {
                    cells: [
                        cell('', null, {
                            effective_wholesale_ratio: 0.345,
                            effective_retail_ratio: 0.414,
                            retail_markup_ratio: 0.414,
                            effective_owner_ratio: 0.345,
                        }),
                    ],
                }),
            ],
            {
                group_defaults: [
                    {
                        group_key: 'group',
                        group_name: 'Group',
                        billing_group: 'Group',
                        wholesale_ratio: null,
                        retail_ratio: null,
                        owner_ratio: null,
                    },
                ],
                group_retail_markups: [
                    { group_key: 'group', group_name: 'Group', billing_group: 'Group', markup_percent: 20 },
                ],
            },
        );

        const summaries = collectModelPriceSummaries(render('retail'));
        expect(summaries.filter((ratios) => ratios.includes(0.345))).toHaveLength(2);
    });

    it.each(['wholesale', 'retail'] as const)(
        'restores only the selected %s override at the new markup',
        async (side) => {
            const retail = side === 'retail';
            const values = retail
                ? {
                      retail_fixed_cny: 30,
                      retail_fixed_unit: 'call' as const,
                      retail_ratio: 15,
                      effective_wholesale_ratio: 5,
                  }
                : { wholesale_fixed_cny: 30, wholesale_fixed_unit: 'call' as const, wholesale_ratio: 15 };
            const names = ['A', 'B'];
            load(
                names.map((name) => model(name, 'call', { cells: [cell('', null, values)] })),
                {
                    model_comparisons: names.map((name) => ({
                        group_key: 'group',
                        model: name,
                        cells: [
                            {
                                condition: '',
                                purchase_prices: [{ key: 'base', label: '', amount: 10, unit: 'call' }],
                                platform_prices: [],
                            },
                        ],
                    })),
                },
            );
            const price = retail ? '零售价' : '批发价';
            change(expand(side), `Group ${retail ? '零售' : '采购'}加价 (%)`, '20');
            const tree = render(side);
            expect(input(tree, `${price} A Group 整模型 (元/次)`).value).toBe('30');
            collectControls(tree, 'button')
                .find((props) => props['aria-label'] === `恢复跟随分组 ${price} A Group 整模型`)
                ?.onClick?.();
            const restored = render(side);
            expect(input(restored, `${price} A Group 整模型 (元/次)`).placeholder).toBe('12');
            expect(input(restored, `${price} B Group 整模型 (元/次)`).value).toBe('30');
            expect((await save(restored)).prices).toEqual([
                { group_key: 'group', model: 'A', condition: '', ratio: null },
            ]);
        },
    );

    it('uses group-level text pricing and allows clearing a legacy model override', async () => {
        load([
            model('Text', undefined, { cells: [cell('', null, { wholesale_ratio: 1, effective_wholesale_ratio: 1 })] }),
        ]);
        const tree = expand();
        expect(collectControls(tree, 'input').some((props) => props['aria-label'] === '批发价 Text Group 整模型')).toBe(
            false,
        );
        change(tree, 'Group 代理批发价', '3');
        const clear = collectControls(tree, 'button').find((props) => props.children === '清除旧单模型价格');
        expect(clear).toBeDefined();
        clear?.onClick?.();
        expect(await save(render())).toEqual({
            prices: [{ group_key: 'group', model: 'Text', condition: '', ratio: null }],
            group_prices: [{ group_key: 'group', ratio: 3 }],
        });
    });

    it('displays saved whole-model token price and previews inheritance when a specification is cleared', async () => {
        load([
            model('Video', 'million_tokens', {
                basis: 'official_video_token',
                base_prices: [],
                cells: [
                    cell('', null, { wholesale_fixed_unit: 'million_tokens', wholesale_fixed_cny: 30 }),
                    cell('480p', 10, {
                        wholesale_ratio: 2,
                        wholesale_fixed_unit: 'million_tokens',
                        wholesale_fixed_cny: 20,
                    }),
                    cell('720p', 20),
                ],
            }),
        ]);
        const tree = expand();
        const whole = '批发价 Video Group 整模型 (元/百万 token)';
        const first = '批发价 Video Group 480p (元/百万 token)';
        const second = '批发价 Video Group 720p (元/百万 token)';
        expect(input(tree, whole).value).toBe('30');
        expect(input(tree, first).value).toBe('20');
        expect(input(tree, second).placeholder).toBe('30');
        change(tree, whole, '40');
        change(tree, first, '');
        const edited = render();
        expect(input(edited, first).placeholder).toBe('40');
        expect(input(edited, second).placeholder).toBe('40');
        expect(await save(edited)).toEqual({
            prices: [
                { group_key: 'group', model: 'Video', condition: '', price_cny_per_million_tokens: 40 },
                { group_key: 'group', model: 'Video', condition: '480p', ratio: null },
            ],
        });
    });

    it('sends second, request, and image prices in their correct units', async () => {
        load([
            model('Second', 'second', { basis: 'fixed_video_second' }),
            model('Request', 'call'),
            model('Picture', 'image', {
                basis: 'image_resolution',
                base_prices: [],
                cells: [cell(), cell('1K', 0.12)],
            }),
            model('Fixed picture', 'image', { base_prices: [{ key: 'call', label: '', amount: 2, unit: 'call' }] }),
        ]);
        const tree = expand();
        change(tree, '批发价 Second Group 整模型 (元/秒)', '1.25');
        change(tree, '批发价 Request Group 整模型 (元/次)', '0.5');
        change(tree, '批发价 Picture Group 整模型 (元/次)', '0.3');
        change(tree, '批发价 Picture Group 1K (元/次)', '0.2');
        change(tree, '批发价 Fixed picture Group 整模型 (元/次)', '1');
        expect(await save(render())).toEqual({
            prices: [
                { group_key: 'group', model: 'Second', condition: '', price_cny_per_second: 1.25 },
                { group_key: 'group', model: 'Request', condition: '', price_cny_per_call: 0.5 },
                { group_key: 'group', model: 'Picture', condition: '', price_cny_per_image: 0.3 },
                { group_key: 'group', model: 'Picture', condition: '1K', price_cny_per_image: 0.2 },
                { group_key: 'group', model: 'Fixed picture', condition: '', price_cny_per_image: 1 },
            ],
        });
    });

    it('previews group markup on each model purchase price while preserving a manual unit price', async () => {
        load(
            [
                model('Inherited', 'call'),
                model('Override', 'call', {
                    cells: [
                        cell('', null, {
                            wholesale_ratio: 1.5,
                            wholesale_fixed_unit: 'call',
                            wholesale_fixed_cny: 3,
                        }),
                    ],
                }),
            ],
            {
                model_comparisons: ['Inherited', 'Override'].map((name) => ({
                    group_key: 'group',
                    model: name,
                    cells: [
                        {
                            condition: '',
                            purchase_prices: [{ key: 'base', label: '', amount: 1, unit: 'call' }],
                            platform_prices: [],
                        },
                    ],
                })),
            },
        );
        const tree = expand();
        change(tree, 'Group 采购加价 (%)', '10');
        const edited = render();
        expect(input(edited, '批发价 Inherited Group 整模型 (元/次)').placeholder).toBe('1.1');
        expect(input(edited, '批发价 Override Group 整模型 (元/次)').value).toBe('3');
        change(edited, '批发价 Override Group 整模型 (元/次)', '');
        const cleared = render();
        expect(input(cleared, '批发价 Override Group 整模型 (元/次)').placeholder).toBe('1.1');
        expect(await save(cleared)).toEqual({
            prices: [{ group_key: 'group', model: 'Override', condition: '', ratio: null }],
            group_purchase_markups: [{ group_key: 'group', markup_percent: 10 }],
        });
    });

    it('leaves equivalent saved amounts untouched, rejects invalid amounts, and converts legacy ratios on edit', async () => {
        load([
            model('Request', 'call', {
                cells: [cell('', null, { wholesale_fixed_cny: 1, wholesale_fixed_unit: 'call' })],
            }),
            model('Legacy', 'call', { cells: [cell('', null, { wholesale_ratio: 2 })] }),
        ]);
        const tree = expand();
        const label = '批发价 Request Group 整模型 (元/次)';
        change(tree, label, '1.00');
        expect(saveButton(render()).disabled).toBe(true);
        change(tree, label, '201');
        expect(saveButton(render()).disabled).toBe(true);
        change(tree, label, '0.123456789');
        expect(saveButton(render()).disabled).toBe(true);
        change(tree, label, '1');
        change(tree, '批发价 Legacy Group 整模型 (元/次)', '4.00');
        expect(await save(render())).toEqual({
            prices: [{ group_key: 'group', model: 'Legacy', condition: '', price_cny_per_call: 4 }],
        });
    });

    it('sets text retail by group and clears legacy model overrides', async () => {
        load([
            model('Text', undefined, { cells: [cell('', null, { retail_ratio: 2, effective_wholesale_ratio: 1 })] }),
        ]);
        const tree = expand('retail');
        expect(collectControls(tree, 'input').some((props) => props['aria-label'] === '零售价 Text Group 整模型')).toBe(
            false,
        );
        change(tree, 'Group 零售价', '3');
        collectControls(tree, 'button')
            .find(({ children }) => children === '清除旧单模型价格')
            ?.onClick?.();
        expect(await save(render('retail'))).toEqual({
            prices: [{ group_key: 'group', model: 'Text', condition: '', ratio: null }],
            group_prices: [{ group_key: 'group', ratio: 3 }],
        });
    });

    it('saves retail group markup and actual per-unit overrides with the same editor', async () => {
        load([
            model('Video', 'second', {
                basis: 'fixed_video_second',
                base_prices: [{ key: 'second', label: '', unit: 'second', amount: 1 }],
                cells: [cell('', null, { effective_wholesale_ratio: 0.2 })],
            }),
            model('Image', 'image', { cells: [cell('', null, { effective_wholesale_ratio: 0.4 })] }),
        ]);
        const tree = expand('retail');
        change(tree, 'Group 零售加价 (%)', '20');
        expect(input(render('retail'), '零售价 Video Group 整模型 (元/秒)').placeholder).toBe('0.24');
        expect(input(render('retail'), '零售价 Image Group 整模型 (元/次)').placeholder).toBe('0.96');
        change(render('retail'), '零售价 Video Group 整模型 (元/秒)', '0.25');
        expect(await save(render('retail'))).toEqual({
            prices: [{ group_key: 'group', model: 'Video', condition: '', price_cny_per_second: 0.25 }],
            group_retail_markups: [{ group_key: 'group', markup_percent: 20 }],
        });
    });

    it('filters model rows by billing type while preserving a shared group edit', async () => {
        load([model('Text', undefined), model('Video', 'second')]);
        const tree = expand();
        const select = collectControls(tree, 'select').find(({ 'aria-label': label }) => label === '计费类型');
        expect(select).toBeDefined();
        select!.onChange?.({ target: { value: 'second' } });
        expect(collectControls(render(), 'input').some(({ 'aria-label': label }) => label?.includes('Video'))).toBe(
            true,
        );
        expect(collectControls(render(), 'input').some(({ 'aria-label': label }) => label?.includes('Text'))).toBe(
            false,
        );
    });

    it('searches model pricing by group name as well as model name', () => {
        load(
            [
                model('Target model', 'call', {
                    group_name: 'GPT特惠-不降智',
                    billing_group: 'gpt-discount',
                }),
                model('Other model', 'call', {
                    group_key: 'other',
                    group_name: 'Other group',
                    billing_group: 'other',
                }),
            ],
            {
                group_defaults: [
                    {
                        group_key: 'group',
                        group_name: 'GPT特惠-不降智',
                        billing_group: 'gpt-discount',
                        wholesale_ratio: 2,
                        retail_ratio: null,
                        owner_ratio: null,
                    },
                    {
                        group_key: 'other',
                        group_name: 'Other group',
                        billing_group: 'other',
                        wholesale_ratio: 2,
                        retail_ratio: null,
                        owner_ratio: null,
                    },
                ],
            },
        );
        const tree = render();
        change(tree, '搜索模型或分组', 'GPT特惠');
        const filtered = render();
        const groupButtons = collectControls(filtered, 'button').filter((props) =>
            props['aria-label']?.includes('单模型定价'),
        );
        expect(groupButtons).toHaveLength(1);
        expect(groupButtons[0]['aria-label']).toContain('gpt-discount');
    });

    it('keeps an active empty group visible when searching by group name', () => {
        load([], {
            group_defaults: [
                {
                    group_key: 'group',
                    group_name: 'GPT特惠-不降智',
                    billing_group: 'gpt-discount',
                    wholesale_ratio: 0.7,
                    retail_ratio: null,
                    owner_ratio: null,
                },
            ],
        });
        const tree = render();
        change(tree, '搜索模型或分组', 'GPT特惠');
        expect(input(render(), 'gpt-discount 代理批发价')).toBeDefined();
    });

    it('requires clearing or replacing an incompatible saved unit price before showing an inherited value', async () => {
        load([
            model('Video', 'million_tokens', {
                basis: 'official_video_token',
                base_prices: [],
                cells: [cell('', null, { wholesale_fixed_cny: 2, wholesale_fixed_unit: 'second' }), cell('480p', 10)],
            }),
        ]);
        const tree = expand();
        const conditionLabel = '批发价 Video Group 480p (元/百万 token)';
        expect(input(tree, conditionLabel).placeholder).toBe('—');
        const clear = collectControls(tree, 'button').find((props) => props.children === '清除旧计价单位单价');
        expect(clear).toBeDefined();
        clear?.onClick?.();
        const edited = render();
        expect(input(edited, conditionLabel).placeholder).toBe('20');
        expect(await save(edited)).toEqual({
            prices: [{ group_key: 'group', model: 'Video', condition: '', ratio: null }],
        });
    });
    it('displays wholesale unit costs independently of the partner retail markup', () => {
        load(
            [
                model('Video', 'second', {
                    basis: 'fixed_video_second',
                    base_prices: [{ key: 'second', label: '', amount: 1, unit: 'second' }],
                    cells: [
                        cell('', null, {
                            effective_wholesale_ratio: 0.2,
                            effective_retail_ratio: 0.24,
                            retail_markup_ratio: 0.24,
                        }),
                    ],
                }),
            ],
            { group_retail_markups: [{ group_key: 'group', markup_percent: 20 }] },
        );
        const tree = render('retail');
        const groupRow = collectControls(tree, 'tr')[1];
        const wholesaleCell = collectControls(groupRow.children, 'td')[0].children;
        expect(isValidElement<{ prices: Array<{ ratio: number }> }>(wholesaleCell)).toBe(true);
        if (isValidElement<{ prices: Array<{ ratio: number }> }>(wholesaleCell))
            expect(wholesaleCell.props.prices[0].ratio).toBe(0.2);
    });

    it('allows changing the group rate when wholesale is configured only on conditions', async () => {
        load([
            model('Video', 'million_tokens', {
                basis: 'official_video_token',
                base_prices: [],
                cells: [cell(), cell('480p', 10, { effective_wholesale_ratio: 0.5 })],
            }),
        ]);
        const tree = expand('retail');
        expect(input(tree, 'Group 零售价').disabled).toBe(false);
        change(tree, 'Group 零售价', '0.7');
        expect(await save(render('retail'))).toEqual({ group_prices: [{ group_key: 'group', ratio: 0.7 }] });
    });

    it('previews self-use using the effective wholesale when editing only owner prices', () => {
        load([
            model('Video', 'second', {
                basis: 'fixed_video_second',
                base_prices: [{ key: 'second', label: '', amount: 1, unit: 'second' }],
                cells: [cell('', null, { effective_wholesale_ratio: 0.2, effective_owner_ratio: 0.2 })],
            }),
        ]);
        const options = { allowWholesalePriceEdit: false, allowOwnerPriceEdit: true };
        collectControls(render('wholesale', options), 'button')
            .find((props) => props['aria-label']?.startsWith('Group 单模型定价'))
            ?.onClick?.();
        expect(input(render('wholesale', options), '自用价 Video Group 整模型 (元/秒)').placeholder).toBe('0.2');
    });
});
