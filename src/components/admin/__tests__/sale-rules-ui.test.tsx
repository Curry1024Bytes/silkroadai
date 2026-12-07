import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { RuleForm } from '../sale-rules-ui';

it('shows the billing group name while selecting the Portal tier key', () => {
    const html = renderToStaticMarkup(
        <RuleForm
            tiers={[{ key: 'tier-key', newapi_group: 'SD特惠', display_name: '按秒计费' }]}
            models={[]}
            customerId={null}
            initial={null}
            isDark={false}
            busy={false}
            onPreview={vi.fn()}
            onCancel={vi.fn()}
        />,
    );
    expect(html).toMatch(/role="combobox"[^>]*aria-label="档次（已纳管）"/);
    expect(html).toMatch(/>SD特惠<\/span><span[^>]*>按秒计费<\/span>/);
    expect(html).toMatch(/<input[^>]*aria-hidden="true"[^>]*value="tier-key"/);
});
