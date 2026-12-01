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
                                    dailyBudgetCny: '1',
                                    reservePerCheckCny: '0.1',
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
        expect(html.match(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Queue a round<\/button>/)).not.toBeNull();
    });
});
