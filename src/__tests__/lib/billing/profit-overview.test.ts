import { describe, expect, it } from 'vitest';
import {
    buildProfitOverview,
    buildProfitTransactions,
    type MarginUserIdentity,
    type PartnerMarginEvent,
} from '@/lib/billing/profit-overview';
import type { MarginChargeDetail } from '@/lib/billing/actual-margin';

const charge = (
    id: string,
    userId: string,
    netCny: string,
    costCny: string | null,
    eventIds: string[] = [],
): MarginChargeDetail => ({
    id,
    eventIds,
    userId,
    time: 1_797_768_000,
    model: 'model-a',
    channelId: 21,
    channelName: '测试渠道',
    group: '测试分组',
    references: [['request', id]],
    netCny,
    costCny,
    status: costCny === null ? 'pending' : 'verified',
});

describe('profit overview', () => {
    it('separates main-site, platform wholesale, and partner retail profit', () => {
        const charges = [charge('main', '10', '10', '6'), charge('partner', '20', '8', '2', ['200'])];
        const partnerEvents: PartnerMarginEvent[] = [
            {
                logId: '200',
                requestId: 'request-200',
                tenantName: '代理甲',
                ownerCall: false,
                requestStatus: 'settled',
                retailCny: '8',
                wholesaleCny: '5',
            },
        ];
        const identities: MarginUserIdentity[] = [
            {
                newapiUserId: 10,
                tenantId: 'platform',
                tenantName: null,
                customerLabel: '主站客户',
                partnerOwner: false,
            },
            {
                newapiUserId: 20,
                tenantId: 'partner-tenant',
                tenantName: '代理甲',
                customerLabel: '代理客户',
                partnerOwner: false,
            },
        ];
        const transactions = buildProfitTransactions(charges, partnerEvents, identities, 'platform');
        const overview = buildProfitOverview(transactions, '2026-12-20', '2026-12-20');

        expect(overview.mainCustomers.verifiedProfitCny).toBe('4');
        expect(overview.partnerWholesale.verifiedProfitCny).toBe('3');
        expect(overview.platformTotal.verifiedProfitCny).toBe('7');
        expect(overview.agentRetail.verifiedProfitCny).toBe('3');
        expect(overview.daily[0]).toMatchObject({
            mainPlatformProfitCny: '4',
            partnerPlatformProfitCny: '3',
            platformProfitCny: '7',
            agentProfitCny: '3',
            pendingTransactions: 0,
        });
    });

    it('keeps missing partner settlement pending', () => {
        const transactions = buildProfitTransactions(
            [charge('pending', '20', '8', '5', ['201'])],
            [
                {
                    logId: '201',
                    requestId: 'request-201',
                    tenantName: '代理甲',
                    ownerCall: false,
                    requestStatus: 'task',
                    retailCny: '8',
                    wholesaleCny: '5',
                },
            ],
            [
                {
                    newapiUserId: 20,
                    tenantId: 'partner-tenant',
                    tenantName: '代理甲',
                    customerLabel: '代理客户',
                    partnerOwner: false,
                },
            ],
            'platform',
        );
        const overview = buildProfitOverview(transactions, '2026-12-20', '2026-12-20');
        expect(overview.partnerWholesale.pendingCalls).toBe(1);
        expect(overview.agentRetail.pendingCalls).toBe(1);
        expect(overview.platformTotal.verifiedProfitCny).toBe('0');
        expect(overview.daily[0]).toMatchObject({ agentProfitCny: null, platformProfitCny: null });
        expect(transactions[0].partnerProfitCny).toBeNull();
    });

    it('keeps partially matched partner charges pending', () => {
        const transactions = buildProfitTransactions(
            [
                {
                    ...charge('partial', '20', '8', '5', ['201']),
                    eventIds: ['201', '202'],
                },
            ],
            [
                {
                    logId: '201',
                    requestId: 'request-201',
                    tenantName: '代理甲',
                    ownerCall: false,
                    requestStatus: 'settled',
                    retailCny: '8',
                    wholesaleCny: '5',
                },
            ],
            [
                {
                    newapiUserId: 20,
                    tenantId: 'partner-tenant',
                    tenantName: '代理甲',
                    customerLabel: '代理客户',
                    partnerOwner: false,
                },
            ],
            'platform',
        );

        expect(transactions[0]).toMatchObject({
            platformStatus: 'pending',
            platformProfitCny: null,
            partnerStatus: 'pending',
            partnerProfitCny: null,
        });
    });
});
