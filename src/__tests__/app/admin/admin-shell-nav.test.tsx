/**
 * P6b §0 — nav 收敛: partner admin (role=admin) only sees tenant-scoped views
 * (Dashboard + Orders + Customers); platform-level items are superadmin-only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

const route = vi.hoisted(() => ({ path: '/admin', query: '' }));
vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(route.query),
    usePathname: () => route.path,
}));

import { AdminShell } from '@/app/admin/(console)/admin-shell';

const PLATFORM_LABELS = [
    '支付配置',
    '渠道分组',
    '模型管理',
    '质量检测',
    '官方价格库',
    '定价',
    '模型毛利',
    '租户管理',
    '代理模式',
    '代理提现',
    '创作台管理',
    '公告管理',
    '请求日志',
];
const RETIRED_LABELS = ['渠道管理', '订阅管理', '定价计算器'];

beforeEach(() => {
    route.path = '/admin';
    route.query = '';
});

function renderNav() {
    return renderToString(
        <AdminShell adminEmail="ops@example.org" adminRole="superadmin">
            Content
        </AdminShell>,
    );
}

describe('AdminShell nav role-filter', () => {
    it('partner admin (role=admin) → Dashboard + Orders + Customers, no platform items', () => {
        const html = renderToString(
            <AdminShell adminEmail="partner@acme.com" adminRole="admin">
                <div>child</div>
            </AdminShell>,
        );
        expect(html).toContain('数据概览');
        expect(html).toContain('订单管理');
        expect(html.match(/href="\/admin/g)).toHaveLength(3);
        expect(html).not.toContain('aria-expanded=');
        // P6b-2: read-only customers view is visible to partner admins (not superadminOnly).
        expect(html).toContain('客户管理');
        for (const label of PLATFORM_LABELS) expect(html).not.toContain(label);
        for (const label of RETIRED_LABELS) expect(html).not.toContain(label);
    });

    it('superadmin → all platform items visible (+ Customers)', () => {
        const html = renderToString(
            <AdminShell adminEmail="ops@llmroute.club" adminRole="superadmin">
                <div>child</div>
            </AdminShell>,
        );
        expect(html).toContain('数据概览');
        expect(html).toContain('客户管理');
        for (const label of PLATFORM_LABELS) expect(html).toContain(label);
        for (const label of RETIRED_LABELS) expect(html).not.toContain(label);
        expect(html).toContain('href="/admin/partner-programs?');
        expect(html.match(/href="\/admin\/pricing\?/g)).toHaveLength(1);
        expect(html).not.toContain('/admin/pricing-calculator');
    });

    it('groups all 16 destinations exactly once and keeps Dashboard direct', () => {
        const html = renderNav();
        const paths = Array.from(html.matchAll(/href="(\/admin[^?]*)\?/g), (match) => match[1]);
        expect(paths).toHaveLength(16);
        expect(new Set(paths).size).toBe(16);
        expect(html).toMatch(/<a href="\/admin\?[^>]+aria-current="page"[^>]*>数据概览/);
        const groups = {
            sales: ['订单管理', '客户管理', '支付配置'],
            models: ['模型管理', '渠道分组', '质量检测'],
            prices: ['官方价格库', '定价', '模型毛利'],
            partners: ['租户管理', '代理模式', '代理提现'],
            operations: ['创作台管理', '公告管理', '请求日志'],
        };
        for (const [id, labels] of Object.entries(groups)) {
            expect(html).toContain(`aria-expanded="false" aria-controls="admin-${id}"`);
            const panel = html.split(`id="admin-${id}"`)[1].split('</div>')[0];
            for (const label of labels) expect(panel).toContain(`>${label}</a>`);
        }
    });

    it('marks the current group and child on nested routes and forwards only display options', () => {
        route.path = '/admin/model-quality/history';
        route.query = 'theme=dark&lang=en&ui_mode=embedded&token=omit-me';
        const html = renderNav();
        expect(html).toMatch(/aria-controls="admin-models" data-active="true"[^>]*>Models &amp; Channels/);
        expect(html).toMatch(
            /href="\/admin\/model-quality\?theme=dark&amp;ui_mode=embedded&amp;lang=en" aria-current="page"[^>]*>Quality Checks/,
        );
        expect(html.match(/aria-current="page"/g)).toHaveLength(1);
        expect(html).not.toContain('omit-me');
    });

    it('does not highlight pricing for a different path sharing its prefix', () => {
        route.path = '/admin/pricing-calculator';
        expect(renderNav()).not.toContain('aria-current="page"');
    });
});
