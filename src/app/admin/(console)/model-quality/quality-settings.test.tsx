import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { describe, expect, it, vi } from 'vitest';
import { QualitySettings } from './quality-settings';

vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(),
}));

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
            modelId: 'model',
            modelLabel: 'Sample model',
            modelSlug: 'sample-model',
            protocol: 'responses',
        };
        const html = renderSettings({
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
});
