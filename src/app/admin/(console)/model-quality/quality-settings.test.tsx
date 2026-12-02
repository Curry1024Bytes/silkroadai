import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QualitySettings } from './quality-settings';

const controls = vi.hoisted(() => ({ useState: vi.fn(), useSWR: vi.fn(), shallow: false }));

vi.mock('react', async (load) => {
    const react = await load<typeof import('react')>();
    return {
        ...react,
        useState: (initial?: unknown) => (controls.shallow ? controls.useState(initial) : react.useState(initial)),
    };
});
vi.mock('swr', async (load) => {
    const swr = await load<typeof import('swr')>();
    return {
        ...swr,
        default: (...args: Parameters<typeof swr.default>) =>
            controls.shallow ? controls.useSWR(...args) : swr.default(...args),
    };
});
vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => vi.unstubAllGlobals());

const dashboard = {
    publicVisible: true,
    workerEnabled: true,
    monitorAccountReady: true,
    monitoring: { enabled: true, accountId: 'monitor', accounts: [{ id: 'monitor', label: 'Dedicated account' }] },
    items: [],
    targets: [],
};

type Element = ReactElement<{ children?: ReactNode; role?: string; onChange?: (event: unknown) => Promise<void> }>;

function findSwitch(node: ReactNode): Element | undefined {
    for (const child of Children.toArray(node)) {
        if (!isValidElement(child)) continue;
        const element = child as Element;
        if (element.props.role === 'switch') return element;
        const nested = findSwitch(element.props.children);
        if (nested) return nested;
    }
}

function renderSettings(dashboard: Record<string, unknown>) {
    return renderToStaticMarkup(
        <SWRConfig value={{ fallback: { '/api/admin/model-quality': dashboard } }}>
            <QualitySettings locale="en" />
        </SWRConfig>,
    );
}

describe('model quality settings', () => {
    it('shows that configurations can be saved while execution is paused and disables manual runs', () => {
        const target = {
            groupId: 'group',
            groupLabel: 'Sample group',
            newapiGroup: 'Canonical sample group',
            modelId: 'model',
            modelLabel: 'Sample model',
            modelSlug: 'sample-model',
            protocol: 'responses',
        };
        const html = renderSettings({
            publicVisible: true,
            workerEnabled: false,
            monitorAccountReady: false,
            monitoring: {
                enabled: false,
                accountId: null,
                accounts: [{ id: 'monitor', label: 'Dedicated test account' }],
            },
            targets: [target],
            items: [{ ...target, id: 'config', enabled: true, intervalMinutes: 240, eligible: true }],
        });

        expect(html).toContain('The dedicated monitoring account is unavailable');
        expect(html).toContain('You can save configurations while execution is off.');
        expect(html).toContain('Scheduled, awaiting execution');
        expect(html).toContain('Each round creates a temporary API key');
        expect(html).toContain('Dedicated monitoring account');
        expect(html).toContain('<option value="monitor">Dedicated test account</option>');
        expect(html).toContain('Checks use the selected account balance.');
        expect(html).toContain('Save monitoring settings');
        expect(html).toContain('<option value="group">Canonical sample group</option>');
        expect(html).toMatch(/>Canonical sample group<span[^>]*>Sample group<\/span>/);
        expect(html).not.toContain('Select a dedicated API key');
        expect(html).not.toContain('Daily budget');
        expect(html).not.toContain('Reserve per check');
        expect(html).not.toContain('MODEL_QUALITY_');
        expect(html).toContain('Check interval · 4 hours');
        expect(html).toContain('<option value="30">30 minutes</option>');
        expect(html).toContain('<option value="60" selected="">1 hour</option>');
        expect(html).toContain('<option value="120">2 hours</option>');
        expect(html).toContain('<option value="240">4 hours</option>');
        expect(html).toContain('<option value="360">6 hours</option>');
        expect(html).toContain('<option value="720">12 hours</option>');
        expect(html).toContain('<option value="1440">1 day</option>');
        expect(html.match(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Queue a round<\/button>/)).not.toBeNull();
    });

    it('shows the saved selection and keeps the execution control available if the bound account becomes ineligible', () => {
        const html = renderSettings({
            publicVisible: true,
            workerEnabled: true,
            monitorAccountReady: false,
            monitoring: {
                enabled: true,
                accountId: 'previous',
                accounts: [{ id: 'replacement', label: 'Replacement account' }],
            },
            items: [],
            targets: [],
        });

        expect(html).toMatch(
            /<option(?=[^>]*disabled="")(?=[^>]*value="previous")(?=[^>]*selected="")[^>]*>The bound account is unavailable/,
        );
        expect(html).toContain('<option value="replacement">Replacement account</option>');
        expect(html).toMatch(/<input(?:(?!disabled).)*type="checkbox"(?:(?!disabled).)*checked=""/);
        expect(html).toContain('Choose an eligible monitoring account first.');
    });

    it('reflects customer visibility on the switch and shortcut', () => {
        const shown = renderSettings(dashboard);
        const hidden = renderSettings({ ...dashboard, publicVisible: false });

        expect(shown).toMatch(/<input[^>]*role="switch"[^>]*checked=""/);
        expect(shown).toContain('Open customer dashboard');
        expect(hidden).toMatch(/<input[^>]*role="switch"/);
        expect(hidden).not.toMatch(/<input[^>]*role="switch"[^>]*checked=""/);
        expect(hidden).not.toContain('Open customer dashboard');
        expect(hidden).toContain('Quality check execution is enabled');
    });

    it.each([true, false])('toggles customer visibility from %s with a dedicated PATCH', async (publicVisible) => {
        const current = { ...dashboard, publicVisible };
        const mutate = vi.fn();
        controls.useState.mockImplementation((initial: unknown) => [initial, vi.fn()]);
        controls.useSWR.mockReturnValue({ data: current, mutate });
        controls.shallow = true;
        let onChange: Element['props']['onChange'];
        try {
            onChange = findSwitch(QualitySettings({ locale: 'en' }))?.props.onChange;
        } finally {
            controls.shallow = false;
        }
        const fetcher = vi.fn().mockResolvedValue(Response.json({ success: true }));
        vi.stubGlobal('fetch', fetcher);

        expect(onChange).toBeTypeOf('function');
        await onChange?.({ target: { checked: !publicVisible } });

        expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/admin/model-quality', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ publicVisible: !publicVisible }),
        });
        expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { revalidate: false });
        expect(mutate.mock.calls[0][0](current)).toEqual({ ...current, publicVisible: !publicVisible });
    });
});
