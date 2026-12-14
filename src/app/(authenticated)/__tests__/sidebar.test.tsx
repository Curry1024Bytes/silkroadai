import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Sidebar } from '../sidebar';

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }));

it('offers account security in both desktop and mobile navigation', () => {
    const html = renderToStaticMarkup(<Sidebar mobileOpen />);
    expect(html.match(/href="\/settings\/security"/g)).toHaveLength(2);
    expect(html).toContain('账户安全');
});

describe('Studio sidebar entry', () => {
    it('launches the workbench through a direct POST in a new tab', () => {
        const html = renderToStaticMarkup(<Sidebar toonflowMenuVisible mobileOpen />);
        const forms = html.match(/<form [^>]*action="\/api\/toonflow\/launch"[^>]*>.*?<\/form>/g);

        expect(forms).toHaveLength(2);
        for (const form of forms ?? []) {
            expect(form).toContain('method="post"');
            expect(form).toContain('type="submit"');
            expect(form).toContain('创作台');
            expect(form).toContain('target="_blank"');
            expect(form).toContain('rel="noopener"');
        }
        expect(html).not.toContain('href="/studio"');
    });

    it('keeps the launch entry hidden when the menu is unavailable', () => {
        const html = renderToStaticMarkup(<Sidebar />);

        expect(html).not.toContain('/api/toonflow/launch');
    });
});
