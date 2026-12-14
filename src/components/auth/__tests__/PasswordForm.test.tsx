import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LocaleProvider } from '@/lib/i18n/client';
import { PasswordForm } from '../PasswordForm';

describe('PasswordForm', () => {
    it('asks for two new password fields when signing up or adding a password', () => {
        for (const props of [{ signupId: 'signup-id' }, { hasPassword: false }]) {
            const html = renderToStaticMarkup(<PasswordForm email="user@example.com" {...props} />);
            expect(html).toContain('user@example.com');
            expect(html).not.toContain('current-password');
            expect(html.match(/autoComplete="new-password"/gi)).toHaveLength(2);
            expect(html).toContain(props.signupId ? '完成注册' : '设置登录密码');
        }
    });
    it('asks for the original password when changing a password', () => {
        const html = renderToStaticMarkup(
            <LocaleProvider locale="en">
                <PasswordForm email="user@example.com" hasPassword />
            </LocaleProvider>,
        );
        expect(html).toContain('Current password');
        expect(html).toContain('Change password');
        expect(html).toContain('current-password');
        expect(html).toContain('Confirm new password');
    });
});
