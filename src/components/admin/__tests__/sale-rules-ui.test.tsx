import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { RuleForm } from '../sale-rules-ui';

it('shows the billing group name while selecting the Portal tier key', () => {
    const html = renderToStaticMarkup(
        <RuleForm
            tiers={[{ key: 'tier-key', newapi_group: 'SD特惠' }]}
            models={[]}
            customerId={null}
            initial={null}
            isDark={false}
            busy={false}
            onPreview={vi.fn()}
            onCancel={vi.fn()}
        />,
    );
    expect(html).toContain('<option value="tier-key" selected="">SD特惠</option>');
});
