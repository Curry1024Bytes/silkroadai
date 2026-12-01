import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { describe, expect, it, vi } from 'vitest';
import { QualitySettings } from './quality-settings';

vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(),
}));

describe('model quality settings', () => {
    it('shows temporary key management and disables manual runs while the monitoring account is unavailable', () => {
        const target = {
            groupId: 'group',
            groupLabel: 'Sample group',
            modelId: 'model',
            modelLabel: 'Sample model',
            modelSlug: 'sample-model',
            protocol: 'responses',
        };
        const html = renderToStaticMarkup(
            <SWRConfig
                value={{
                    fallback: {
                        '/api/admin/model-quality': {
                            workerEnabled: true,
                            monitorAccountReady: false,
                            targets: [target],
                            items: [
                                {
                                    ...target,
                                    id: 'config',
                                    enabled: true,
                                    intervalMinutes: 240,
                                    eligible: false,
                                },
                            ],
                        },
                    },
                }}
            >
                <QualitySettings locale="en" />
            </SWRConfig>,
        );

        expect(html).toContain('The dedicated monitoring account is unavailable');
        expect(html).toContain('Each round creates a temporary API key');
        expect(html).not.toContain('Select a dedicated API key');
        expect(html).not.toContain('Daily budget');
        expect(html).not.toContain('Reserve per check');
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
});
