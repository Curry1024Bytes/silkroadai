import { isValidElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClassifiedGroup, ClassifiedPriceRow } from '@/lib/admin/pricing-classified-types';
import ClassifiedPricing from '../ClassifiedPricing';

const fixture = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0, view: { groups: [] as ClassifiedGroup[] } }));
vi.mock('react', async (load) => ({
    ...(await load<typeof import('react')>()),
    useEffect: () => {},
    useCallback: (callback: unknown) => callback,
    useState: (initial: unknown) => {
        const index = fixture.cursor++;
        if (!(index in fixture.states))
            fixture.states[index] = index === 0 ? fixture.view : index === 1 ? false : initial;
        return [
            fixture.states[index],
            (update: unknown) => {
                fixture.states[index] = typeof update === 'function' ? update(fixture.states[index]) : update;
            },
        ];
    },
}));

const fetchMock = vi.fn();
beforeEach(() => {
    fixture.states = [];
    fixture.view = { groups: [] };
    fetchMock.mockReset().mockImplementation(async () => ({ ok: true, json: async () => fixture.view }));
    vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function row(name: string, values: Partial<ClassifiedPriceRow> = {}): ClassifiedPriceRow {
    return {
        id: name,
        model: name,
        display_name: name,
        unit: 'second',
        condition: '',
        label: '整模型',
        purchase: 0.2,
        recorded_purchase: 0.2,
        retail: 0.24,
        purchase_source: 'recorded',
        retail_source: 'live',
        expected_state: 'row-version',
        can_edit_purchase: true,
        can_edit_retail: true,
        ...values,
    };
}
function group(name: string, rows: ClassifiedPriceRow[], values: Partial<ClassifiedGroup> = {}): ClassifiedGroup {
    return {
        id: name,
        key: name,
        display_name: name,
        category: 'second',
        purchase_rate: null,
        retail_rate: null,
        sale_rules_managed: false,
        markup_percent: null,
        expected_state: 'group-version',
        can_edit_markup: true,
        rows,
        ...values,
    };
}
type Props = {
    children?: ReactNode;
    'aria-label'?: string;
    'aria-expanded'?: boolean;
    role?: string;
    value?: string;
    placeholder?: string;
    disabled?: boolean;
    onChange?: (event: { target: { value: string; checked?: boolean } }) => void;
    onClick?: () => unknown;
};
function controls(node: ReactNode, type: string): Props[] {
    if (Array.isArray(node)) return node.flatMap((child) => controls(child, type));
    if (!isValidElement<Props>(node)) return [];
    return [...(node.type === type ? [node.props] : []), ...controls(node.props.children, type)];
}
function buttons(tree: ReactNode) {
    return controls(tree, 'button');
}
function render() {
    fixture.cursor = 0;
    return ClassifiedPricing({ isDark: false, en: false, initialCategory: 'second' });
}
function input(tree: ReactNode, label: string) {
    const result = controls(tree, 'input').find((props) => props['aria-label'] === label);
    expect(result, label).toBeDefined();
    return result!;
}
function change(tree: ReactNode, label: string, value: string) {
    input(tree, label).onChange?.({ target: { value } });
}
function chooseCategory(category: string) {
    controls(render(), 'select')[0].onChange?.({ target: { value: category } });
    return render();
}
function saveFeedback(tree: ReactNode, name: string) {
    const actions = controls(tree, 'div')
        .filter(({ children }) => controls(children, 'button').some((props) => props['aria-label'] === `保存 ${name}`))
        .find(
            ({ children }) =>
                Array.isArray(children) && children.some((child) => isValidElement<Props>(child) && child.type === 'p'),
        );
    return controls(actions?.children, 'p').map(({ role, children }) => ({ role, children }));
}
async function save(name: string) {
    const control = controls(render(), 'button').find((props) => props['aria-label'] === `保存 ${name}`);
    expect(control).toBeDefined();
    expect(control?.disabled).toBe(false);
    await control?.onClick?.();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/admin/pricing/classified');
    return JSON.parse(fetchMock.mock.calls[0][1].body);
}
const retailLabel = (name: string) => `${name} 整模型 主站售价 (元/秒)`;
const purchaseLabel = (name: string) => `${name} 整模型 采购价 (元/秒)`;

describe('classified platform pricing', () => {
    it('filters pricing groups by the same model categories as the model plaza', () => {
        fixture.view.groups = [
            group('Video', [row('seedance-2.5-720')], { display_name: '视频定价' }),
            group('Text', [row('gpt-5.5')], { display_name: '文本定价' }),
        ];

        const initial = render();
        expect(buttons(initial).find((props) => props['aria-label'] === '视频')).toBeDefined();
        expect(buttons(initial).filter((props) => props['aria-expanded'] !== undefined)).toHaveLength(2);

        buttons(initial)
            .find((props) => props['aria-label'] === '视频')
            ?.onClick?.();
        const filtered = render();
        expect(buttons(filtered).filter((props) => props['aria-expanded'] !== undefined)).toHaveLength(1);
        expect(buttons(filtered).find((props) => props['aria-expanded'] !== undefined)?.['aria-expanded']).toBe(true);
    });

    it('accepts a direct Seed Audio sale amount without editing the purchase price or group ratio', async () => {
        fixture.view.groups = [
            group('Seed Audio', [row('Seed Audio 1.5', { unit: 'call', purchase: 1.8, retail: 2.178 })], {
                category: 'call',
                retail_rate: 1,
            }),
        ];
        const tree = chooseCategory('call');
        change(tree, 'Seed Audio 1.5 整模型 主站售价 (元/次)', '2.5');
        expect((await save('Seed Audio')).edits).toEqual([
            { id: 'Seed Audio 1.5', expected_state: 'row-version', retail: 2.5 },
        ]);
    });
    it('previews and posts a switch to per-request pricing for the selected model only', async () => {
        const rows = ['Flare', 'Sunburst'].flatMap((model) =>
            ['', '1K', '2K', '4K'].map((size) =>
                row(`${model}-${size}`, {
                    display_name: model,
                    model,
                    label: size || '整模型',
                    condition: size.toLowerCase(),
                    unit: 'image',
                    is_whole_model: !size,
                    pending_image_conversion: true,
                    can_edit_purchase: !!size,
                    purchase: null,
                    recorded_purchase: null,
                    retail: null,
                    purchase_source: null,
                }),
            ),
        );
        fixture.view.groups = [group('GPT', rows, { category: 'call' })];
        const tree = chooseCategory('call');
        expect(input(tree, 'GPT 采购加价').disabled).toBe(true);
        input(tree, 'Flare 按次计费').onChange?.({ target: { value: 'on', checked: true } });
        const selected = render();
        expect(controls(selected, 'input').some((element) => element['aria-label']?.includes('Sunburst 1K'))).toBe(
            false,
        );
        change(selected, 'GPT 采购加价', '15');
        change(selected, 'Flare 1K 采购价 (元/次)', '0.028');
        change(selected, 'Flare 2K 采购价 (元/次)', '0.03');
        change(selected, 'Flare 4K 采购价 (元/次)', '0.04');
        expect(input(render(), 'Flare 1K 主站售价 (元/次)').placeholder).toBe('0.0322');
        expect((await save('GPT')).edits).toEqual([
            { id: 'Flare-', expected_state: 'row-version', convert_to_image: true },
            { id: 'Flare-1K', expected_state: 'row-version', purchase: 0.028 },
            { id: 'Flare-2K', expected_state: 'row-version', purchase: 0.03 },
            { id: 'Flare-4K', expected_state: 'row-version', purchase: 0.04 },
        ]);
    });

    it('resets a single fixed price using the current cost and group markup', async () => {
        fixture.view.groups = [
            group('SD', [row('Fixed', { retail: 30, retail_source: 'manual' })], { markup_percent: 15 }),
        ];
        change(render(), purchaseLabel('Fixed'), '20');
        expect(input(render(), retailLabel('Fixed')).value).toBe('30');
        controls(render(), 'button')
            .find((button) => button['aria-label'] === '恢复跟随分组 Fixed 整模型 主站售价')
            ?.onClick?.();
        expect(input(render(), retailLabel('Fixed')).placeholder).toBe('23');
        expect((await save('SD')).edits).toEqual([
            { id: 'Fixed', expected_state: 'row-version', purchase: 20, retail: null },
        ]);
    });

    it('shows the save result beside the group that was saved', async () => {
        fixture.view.groups = [group('上方分组', [row('First')]), group('下方分组', [row('Second')])];
        change(render(), '下方分组 采购加价', '15');
        await save('下方分组');
        let tree = render();
        expect(saveFeedback(tree, '下方分组')).toEqual([{ role: 'status', children: '下方分组 定价已保存。' }]);
        expect(saveFeedback(tree, '上方分组')).toEqual([]);
        expect(controls(tree, 'p').filter(({ role }) => role === 'status')).toHaveLength(1);

        fetchMock.mockClear();
        fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ message: '保存遇到冲突。' }) });
        change(tree, '上方分组 采购加价', '20');
        await save('上方分组');
        tree = render();
        expect(saveFeedback(tree, '上方分组')).toEqual([{ role: 'alert', children: '保存遇到冲突。' }]);
        expect(saveFeedback(tree, '下方分组')).toEqual([]);
    });

    it('offers Wan procurement when absent and submits cost and group markup together', async () => {
        fixture.view.groups = [
            group('Wan 3.0', [row('Wan480', { purchase: null, recorded_purchase: null, purchase_source: null })]),
        ];
        const tree = render();
        expect(input(tree, purchaseLabel('Wan480')).disabled).toBe(false);
        expect(input(tree, purchaseLabel('Wan480')).placeholder).toBe('—');
        change(tree, purchaseLabel('Wan480'), '0.2');
        change(render(), 'Wan 3.0 采购加价', '20');
        expect(input(render(), retailLabel('Wan480')).placeholder).toBe('0.24');
        expect(await save('Wan 3.0')).toEqual({
            groups: [
                {
                    id: 'Wan 3.0',
                    expected_state: 'group-version',
                    expected_purchase_rate: null,
                    expected_retail_rate: null,
                    markup_percent: 20,
                },
            ],
            edits: [{ id: 'Wan480', expected_state: 'row-version', purchase: 0.2 }],
        });
    });

    it('previews inherited prices while preserving saved manual prices, then clears manual overrides', async () => {
        fixture.view.groups = [
            group(
                'SD',
                [
                    row('Automatic', { retail: 0.22, retail_source: 'markup' }),
                    row('Manual', { retail: 0.31, retail_source: 'manual' }),
                ],
                { markup_percent: 10 },
            ),
        ];
        let tree = render();
        expect(input(tree, retailLabel('Automatic')).placeholder).toBe('0.22');
        change(tree, 'SD 采购加价', '15');
        tree = render();
        expect(input(tree, retailLabel('Automatic')).placeholder).toBe('0.23');
        expect(input(tree, retailLabel('Manual')).value).toBe('0.31');
        change(tree, retailLabel('Manual'), '');
        expect(input(render(), retailLabel('Manual')).placeholder).toBe('0.23');
        expect(await save('SD')).toEqual({
            groups: [
                {
                    id: 'SD',
                    expected_state: 'group-version',
                    expected_purchase_rate: null,
                    expected_retail_rate: null,
                    markup_percent: 15,
                },
            ],
            edits: [{ id: 'Manual', expected_state: 'row-version', retail: null }],
        });
    });

    it('preserves live prices on readback and does not turn a group calculation into manual overrides', async () => {
        fixture.view.groups = [
            group('SD', [row('Automatic', { retail: 0.221, retail_source: 'markup' })], { markup_percent: 10 }),
        ];
        expect(input(render(), retailLabel('Automatic')).placeholder).toBe('0.221');
        change(render(), 'SD 采购加价', '15');
        expect(input(render(), retailLabel('Automatic')).placeholder).toBe('0.23');
        expect(await save('SD')).toEqual({
            groups: [
                {
                    id: 'SD',
                    expected_state: 'group-version',
                    expected_purchase_rate: null,
                    expected_retail_rate: null,
                    markup_percent: 15,
                },
            ],
        });
    });

    it('applies whole-model prices before group markup, keeps individual conditions, and clears both scopes', async () => {
        const whole = row('Video', {
            id: 'whole',
            unit: 'million_tokens',
            is_whole_model: true,
            purchase: null,
            recorded_purchase: null,
            purchase_source: null,
            retail: 30,
            retail_source: 'manual',
            can_edit_purchase: false,
        });
        const low = row('Video', {
            id: 'low',
            unit: 'million_tokens',
            condition: '480p·none',
            label: '480p',
            purchase: 20,
            retail: 40,
            retail_source: 'manual',
        });
        const high = row('Video', {
            id: 'high',
            unit: 'million_tokens',
            condition: '720p·none',
            label: '720p',
            purchase: 20,
            retail: 30,
            retail_source: 'model',
        });
        fixture.view.groups = [group('SD', [whole, low, high], { category: 'video_token', markup_percent: 15 })];
        const wholeLabel = 'Video 整模型 主站售价 (元/百万 Token)';
        const lowLabel = 'Video 480p 主站售价 (元/百万 Token)';
        const highLabel = 'Video 720p 主站售价 (元/百万 Token)';
        const tree = chooseCategory('video_token');
        expect(input(tree, wholeLabel).value).toBe('30');
        expect(input(tree, lowLabel).value).toBe('40');
        expect(input(tree, highLabel).placeholder).toBe('30');
        expect(
            controls(tree, 'input').some((props) => props['aria-label'] === 'Video 整模型 采购价 (元/百万 Token)'),
        ).toBe(false);
        change(tree, wholeLabel, '50');
        expect(input(render(), lowLabel).value).toBe('40');
        expect(input(render(), highLabel).placeholder).toBe('50');
        change(render(), lowLabel, '');
        expect(input(render(), lowLabel).placeholder).toBe('50');
        change(render(), wholeLabel, '');
        expect(input(render(), lowLabel).placeholder).toBe('23');
        expect(input(render(), highLabel).placeholder).toBe('23');
        expect(await save('SD')).toEqual({
            edits: [
                { id: 'whole', expected_state: 'row-version', retail: null },
                { id: 'low', expected_state: 'row-version', retail: null },
            ],
        });
    });

    it('retains failed drafts and removes successful drafts after partial publication', async () => {
        fixture.view.groups = [group('Wan', [row('First'), row('Second')])];
        change(render(), purchaseLabel('First'), '0.3');
        change(render(), purchaseLabel('Second'), '0.4');
        const firstSaved = row('First', {
            purchase: 0.3,
            purchase_source: 'manual',
            expected_state: 'first-new-version',
        });
        const secondFailed = row('Second', { expected_state: 'second-new-version' });
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                groups: [group('Wan', [firstSaved, secondFailed])],
                errors: [{ id: 'Second', message: 'Second publication failed' }],
            }),
        });
        await save('Wan');
        expect(saveFeedback(render(), 'Wan')).toEqual([{ role: 'alert', children: 'Second publication failed' }]);
        expect(input(render(), purchaseLabel('First')).value).toBe('0.3');
        expect(input(render(), purchaseLabel('Second')).value).toBe('0.4');
        fetchMock.mockClear();
        expect(await save('Wan')).toEqual({
            edits: [{ id: 'Second', expected_state: 'second-new-version', purchase: 0.4 }],
        });
    });

    it('uses text groups only and displays group purchase and sale rate changes', async () => {
        fixture.view.groups = [
            group('Text', [], {
                category: 'text',
                purchase_rate: 0.3,
                retail_rate: 0.5,
                can_edit_markup: false,
                models: [{ model: 'chat-model', display_name: 'Chat' }],
            }),
        ];
        const tree = chooseCategory('text');
        expect(controls(tree, 'input').some((props) => props['aria-label']?.includes('Chat'))).toBe(false);
        change(tree, 'Text 进货率', '0.35');
        change(render(), 'Text 售价率', '0.6');
        expect(await save('Text')).toEqual({
            groups: [
                {
                    id: 'Text',
                    expected_state: 'group-version',
                    expected_purchase_rate: 0.3,
                    expected_retail_rate: 0.5,
                    purchase_rate: 0.35,
                    retail_rate: 0.6,
                },
            ],
        });
    });

    it('shows the correct amount units for image, token video and per-call prices', () => {
        fixture.view.groups = [
            group('Picture', [row('Image', { unit: 'image' })], { category: 'call' }),
            group('Video', [row('Movie', { unit: 'million_tokens', condition: '480p·none', label: '480p' })], {
                category: 'video_token',
            }),
            group('Calls', [row('Request', { unit: 'call' })], { category: 'call' }),
        ];
        expect(input(chooseCategory('call'), 'Image 整模型 采购价 (元/次)')).toBeDefined();
        expect(input(chooseCategory('video_token'), 'Movie 480p 主站售价 (元/百万 Token)')).toBeDefined();
        expect(input(chooseCategory('call'), 'Request 整模型 主站售价 (元/次)')).toBeDefined();
    });
    it('counts actual media models even when the server supplies an empty text-model list', () => {
        fixture.view.groups = [group('Wan 3.0', [row('Wan480'), row('Wan720')], { models: [] })];
        const element = render();
        function strings(node: ReactNode): string {
            if (Array.isArray(node)) return node.map(strings).join('');
            if (isValidElement<Props>(node)) return strings(node.props.children);
            return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
        }
        expect(strings(element)).toContain('2 个模型');
    });

    it('allows procurement-only updates to text groups with managed sales and disables unavailable group controls', async () => {
        fixture.view.groups = [
            group('Text', [], {
                category: 'text',
                purchase_rate: 0.3,
                retail_rate: 0.5,
                sale_rules_managed: true,
                can_edit_purchase_rate: true,
            }),
            group('Mixed', [], {
                category: 'text',
                purchase_rate: 0.3,
                retail_rate: 0.5,
                sale_rules_managed: true,
                can_edit_purchase_rate: false,
            }),
        ];
        const tree = chooseCategory('text');
        expect(input(tree, 'Text 进货率').disabled).toBe(false);
        expect(input(tree, 'Text 售价率').disabled).toBe(true);
        expect(input(tree, 'Mixed 进货率').disabled).toBe(true);
        change(tree, 'Text 进货率', '0.35');
        expect(await save('Text')).toMatchObject({ groups: [{ id: 'Text', purchase_rate: 0.35 }] });
    });

    it('allows restoring the same saved markup when a live price has drifted', async () => {
        fixture.view.groups = [
            group(
                'Wan',
                [row('Wan480', { retail: 0.24, retail_source: 'markup', retail_drift: true, intended_retail: 0.23 })],
                { markup_percent: 15 },
            ),
        ];
        const tree = render();
        const restore = controls(tree, 'button').find((props) => props.children === '恢复已保存分组加价');
        expect(restore).toBeDefined();
        restore?.onClick?.();
        expect(input(render(), retailLabel('Wan480')).placeholder).toBe('0.23');
        expect(await save('Wan')).toMatchObject({ groups: [{ id: 'Wan', markup_percent: 15 }] });
    });

    it('restores a saved fixed amount after drift instead of turning the live price into the override', async () => {
        fixture.view.groups = [
            group('Wan', [
                row('Wan480', { retail: 0.24, retail_source: 'manual', retail_drift: true, intended_retail: 0.26 }),
            ]),
        ];
        controls(render(), 'button')
            .find((props) => props.children === '恢复已保存单价')
            ?.onClick?.();
        expect(input(render(), retailLabel('Wan480')).value).toBe('0.26');
        expect(await save('Wan')).toEqual({ edits: [{ id: 'Wan480', expected_state: 'row-version', retail: 0.26 }] });
    });

    it('allows resubmitting a saved whole model price when inherited specs have drifted', async () => {
        fixture.view.groups = [
            group('Wan', [
                row('WanWhole', {
                    id: 'whole',
                    model: 'Wan',
                    label: '整模型',
                    is_whole_model: true,
                    retail: 0.26,
                    retail_source: 'manual',
                    can_edit_purchase: false,
                    purchase: null,
                    recorded_purchase: null,
                }),
                row('Wan480', {
                    model: 'Wan',
                    condition: '480p',
                    label: '480p',
                    retail: 0.24,
                    retail_source: 'model',
                    retail_drift: true,
                    intended_retail: 0.26,
                }),
            ]),
        ];
        controls(render(), 'button')
            .find((props) => props.children === '恢复已保存单价')
            ?.onClick?.();
        expect(await save('Wan')).toEqual({ edits: [{ id: 'whole', expected_state: 'row-version', retail: 0.26 }] });
    });
});
