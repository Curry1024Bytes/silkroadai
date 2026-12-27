import { Prisma } from '@prisma/client';
import type { MarginChargeDetail } from './actual-margin';

export type ProfitBusiness = 'main_customer' | 'partner_customer' | 'partner_self';
export type ProfitStatus = 'verified' | 'estimated' | 'pending';

export interface MarginUserIdentity {
    newapiUserId: number;
    tenantId: string | null;
    tenantName: string | null;
    customerLabel: string;
    partnerOwner: boolean;
}

export interface PartnerMarginEvent {
    logId: string;
    requestId: string;
    tenantName: string;
    ownerCall: boolean;
    requestStatus: string;
    retailCny: string;
    wholesaleCny: string;
}

export interface ProfitTransaction {
    id: string;
    time: number;
    business: ProfitBusiness;
    businessLabel: string;
    partnerName: string | null;
    customerLabel: string;
    model: string;
    channelId: number;
    channelName: string;
    group: string;
    references: MarginChargeDetail['references'];
    customerRevenueCny: string | null;
    platformRevenueCny: string | null;
    costCny: string | null;
    platformProfitCny: string | null;
    estimatedPlatformProfitCny: string | null;
    platformStatus: ProfitStatus;
    partnerProfitCny: string | null;
    partnerStatus: ProfitStatus | 'not_applicable';
}

export interface ProfitBucket {
    calls: number;
    platformRevenueCny: string;
    verifiedCostCny: string;
    verifiedProfitCny: string;
    estimatedProfitCny: string;
    verifiedCalls: number;
    estimatedCalls: number;
    pendingCalls: number;
}

export interface ProfitDailyPoint {
    date: string;
    mainPlatformProfitCny: string;
    partnerPlatformProfitCny: string;
    platformProfitCny: string;
    estimatedPlatformProfitCny: string;
    agentProfitCny: string;
    pendingTransactions: number;
}

export interface ProfitOverview {
    mainCustomers: ProfitBucket;
    partnerWholesale: ProfitBucket;
    platformTotal: {
        verifiedRevenueCny: string;
        verifiedCostCny: string;
        verifiedProfitCny: string;
        estimatedProfitCny: string;
        pendingCalls: number;
    };
    agentRetail: {
        calls: number;
        retailRevenueCny: string;
        wholesaleCostCny: string;
        verifiedProfitCny: string;
        pendingCalls: number;
        verifiedCalls: number;
    };
    daily: ProfitDailyPoint[];
}

const amount = (value: string | Prisma.Decimal) => new Prisma.Decimal(value);
const zero = () => new Prisma.Decimal(0);

function plus(target: Map<string, Prisma.Decimal>, key: string, value: Prisma.Decimal) {
    target.set(key, (target.get(key) ?? zero()).plus(value));
}

export function buildProfitTransactions(
    charges: MarginChargeDetail[],
    partnerEvents: PartnerMarginEvent[],
    identities: MarginUserIdentity[],
    platformTenantId: string,
): ProfitTransaction[] {
    const partnerByLogId = new Map(partnerEvents.map((event) => [event.logId, event]));
    const identityByUserId = new Map(identities.map((identity) => [String(identity.newapiUserId), identity]));

    return charges.map((charge) => {
        const matchedEvents = charge.eventIds.flatMap((id) => {
            const event = partnerByLogId.get(id);
            return event ? [event] : [];
        });
        const requestIds = new Set(matchedEvents.map((event) => event.requestId));
        const matched =
            matchedEvents.length > 0 && matchedEvents.length === charge.eventIds.length && requestIds.size === 1;
        const request = matched ? matchedEvents[0] : undefined;
        const identity = identityByUserId.get(charge.userId);
        const tenantId = identity?.tenantId ?? null;
        const isPartner = Boolean(request || identity?.partnerOwner || (tenantId && tenantId !== platformTenantId));
        const ownerCall = request?.ownerCall ?? Boolean(identity?.partnerOwner);
        const business: ProfitBusiness = !isPartner ? 'main_customer' : ownerCall ? 'partner_self' : 'partner_customer';
        const businessLabel =
            business === 'main_customer' ? '主站客户' : business === 'partner_self' ? '代理自用' : '代理客户';
        const partnerName = request?.tenantName ?? (isPartner ? (identity?.tenantName ?? null) : null);
        const customerRevenue = matched
            ? matchedEvents.reduce((total, event) => total.plus(event.retailCny), zero())
            : business === 'partner_self'
              ? zero()
              : amount(charge.netCny);
        const platformRevenue = matched
            ? matchedEvents.reduce((total, event) => total.plus(event.wholesaleCny), zero())
            : business === 'main_customer'
              ? amount(charge.netCny)
              : undefined;
        const partnerProfit =
            matched && business === 'partner_customer'
                ? matchedEvents.reduce((total, event) => total.plus(event.retailCny).minus(event.wholesaleCny), zero())
                : undefined;
        const partnerSettled =
            matched && request !== undefined && matchedEvents.every((event) => event.requestStatus === 'settled');
        const platformStatus: ProfitStatus = isPartner ? (!partnerSettled ? 'pending' : charge.status) : charge.status;
        const cost = charge.costCny === null ? undefined : amount(charge.costCny);
        const platformProfit =
            platformStatus === 'verified' && platformRevenue && cost ? platformRevenue.minus(cost) : undefined;
        const estimatedProfit =
            platformStatus === 'estimated' && platformRevenue && cost ? platformRevenue.minus(cost) : undefined;

        return {
            id: JSON.stringify([charge.userId, charge.channelId, charge.id]),
            time: charge.time,
            business,
            businessLabel,
            partnerName,
            customerLabel:
                ownerCall && partnerName ? `${partnerName}（代理自用）` : (identity?.customerLabel ?? '未知客户'),
            model: charge.model,
            channelId: charge.channelId,
            channelName: charge.channelName,
            group: charge.group,
            references: charge.references,
            customerRevenueCny: customerRevenue?.toFixed() ?? null,
            platformRevenueCny: platformRevenue?.toFixed() ?? null,
            costCny: cost?.toFixed() ?? null,
            platformProfitCny: platformProfit?.toFixed() ?? null,
            estimatedPlatformProfitCny: estimatedProfit?.toFixed() ?? null,
            platformStatus,
            partnerProfitCny: partnerProfit?.toFixed() ?? null,
            partnerStatus: business === 'main_customer' ? 'not_applicable' : partnerSettled ? 'verified' : 'pending',
        };
    });
}

function emptyBucket() {
    return {
        calls: 0,
        revenue: zero(),
        verifiedCost: zero(),
        verifiedProfit: zero(),
        estimatedProfit: zero(),
        verifiedCalls: 0,
        estimatedCalls: 0,
        pendingCalls: 0,
    };
}

export function buildProfitOverview(
    transactions: ProfitTransaction[],
    startDate: string,
    endDate: string,
): ProfitOverview {
    const main = emptyBucket();
    const partner = emptyBucket();
    const agent = {
        calls: 0,
        retailRevenue: zero(),
        wholesaleCost: zero(),
        verifiedProfit: zero(),
        pendingCalls: 0,
        verifiedCalls: 0,
    };
    const daily = new Map<string, ProfitDailyPoint>();
    const dayStamp = (date: string) => new Date(`${date}T00:00:00Z`).getTime();
    for (let stamp = dayStamp(startDate); stamp <= dayStamp(endDate); stamp += 86_400_000) {
        const date = new Date(stamp).toISOString().slice(0, 10);
        daily.set(date, {
            date,
            mainPlatformProfitCny: '0',
            partnerPlatformProfitCny: '0',
            platformProfitCny: '0',
            estimatedPlatformProfitCny: '0',
            agentProfitCny: '0',
            pendingTransactions: 0,
        });
    }
    const profitByDay = new Map<string, Map<string, Prisma.Decimal>>();
    const pendingByDay = new Map<string, number>();

    for (const transaction of transactions) {
        const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(
            new Date(transaction.time * 1_000),
        );
        const point = daily.get(date);
        if (!point) continue;
        const isMain = transaction.business === 'main_customer';
        const bucket = isMain ? main : partner;
        bucket.calls++;
        if (transaction.platformRevenueCny !== null)
            bucket.revenue = bucket.revenue.plus(transaction.platformRevenueCny);
        if (transaction.platformStatus === 'verified') {
            bucket.verifiedCalls++;
            if (transaction.costCny !== null) bucket.verifiedCost = bucket.verifiedCost.plus(transaction.costCny);
            if (transaction.platformProfitCny !== null)
                bucket.verifiedProfit = bucket.verifiedProfit.plus(transaction.platformProfitCny);
            if (transaction.platformProfitCny !== null) {
                const field = isMain ? 'mainPlatformProfitCny' : 'partnerPlatformProfitCny';
                plus(profitForDate(profitByDay, date), field, amount(transaction.platformProfitCny));
            }
        } else if (transaction.platformStatus === 'estimated') {
            bucket.estimatedCalls++;
            if (transaction.estimatedPlatformProfitCny !== null) {
                bucket.estimatedProfit = bucket.estimatedProfit.plus(transaction.estimatedPlatformProfitCny);
                plus(
                    profitForDate(profitByDay, date),
                    'estimatedPlatformProfitCny',
                    amount(transaction.estimatedPlatformProfitCny),
                );
            }
        } else {
            bucket.pendingCalls++;
        }
        if (transaction.business === 'partner_customer') {
            agent.calls++;
            if (transaction.customerRevenueCny !== null)
                agent.retailRevenue = agent.retailRevenue.plus(transaction.customerRevenueCny);
            if (transaction.platformRevenueCny !== null)
                agent.wholesaleCost = agent.wholesaleCost.plus(transaction.platformRevenueCny);
            if (transaction.partnerStatus === 'verified') {
                agent.verifiedCalls++;
                if (transaction.partnerProfitCny !== null) {
                    agent.verifiedProfit = agent.verifiedProfit.plus(transaction.partnerProfitCny);
                    plus(profitForDate(profitByDay, date), 'agentProfitCny', amount(transaction.partnerProfitCny));
                }
            } else {
                agent.pendingCalls++;
            }
        }
        if (transaction.platformStatus === 'pending' || transaction.partnerStatus === 'pending')
            pendingByDay.set(date, (pendingByDay.get(date) ?? 0) + 1);
    }

    for (const [date, point] of daily) {
        const values = profitByDay.get(date);
        const mainProfit = values?.get('mainPlatformProfitCny') ?? zero();
        const partnerProfit = values?.get('partnerPlatformProfitCny') ?? zero();
        const platformProfit = mainProfit.plus(partnerProfit);
        daily.set(date, {
            ...point,
            mainPlatformProfitCny: mainProfit.toFixed(),
            partnerPlatformProfitCny: partnerProfit.toFixed(),
            platformProfitCny: platformProfit.toFixed(),
            estimatedPlatformProfitCny: (values?.get('estimatedPlatformProfitCny') ?? zero()).toFixed(),
            agentProfitCny: (values?.get('agentProfitCny') ?? zero()).toFixed(),
            pendingTransactions: pendingByDay.get(date) ?? 0,
        });
    }

    const bucket = (value: ReturnType<typeof emptyBucket>): ProfitBucket => ({
        calls: value.calls,
        platformRevenueCny: value.revenue.toFixed(),
        verifiedCostCny: value.verifiedCalls ? value.verifiedCost.toFixed() : '0',
        verifiedProfitCny: value.verifiedCalls ? value.verifiedProfit.toFixed() : '0',
        estimatedProfitCny: value.estimatedCalls ? value.estimatedProfit.toFixed() : '0',
        verifiedCalls: value.verifiedCalls,
        estimatedCalls: value.estimatedCalls,
        pendingCalls: value.pendingCalls,
    });
    return {
        mainCustomers: bucket(main),
        partnerWholesale: bucket(partner),
        platformTotal: {
            verifiedRevenueCny: main.verifiedProfit
                .plus(main.verifiedCost)
                .plus(partner.verifiedProfit)
                .plus(partner.verifiedCost)
                .toFixed(),
            verifiedCostCny: main.verifiedCost.plus(partner.verifiedCost).toFixed(),
            verifiedProfitCny: main.verifiedProfit.plus(partner.verifiedProfit).toFixed(),
            estimatedProfitCny: main.estimatedProfit.plus(partner.estimatedProfit).toFixed(),
            pendingCalls: main.pendingCalls + partner.pendingCalls,
        },
        agentRetail: {
            calls: agent.calls,
            retailRevenueCny: agent.retailRevenue.toFixed(),
            wholesaleCostCny: agent.wholesaleCost.toFixed(),
            verifiedProfitCny: agent.verifiedProfit.toFixed(),
            pendingCalls: agent.pendingCalls,
            verifiedCalls: agent.verifiedCalls,
        },
        daily: [...daily.values()],
    };
}

function profitForDate(map: Map<string, Map<string, Prisma.Decimal>>, date: string) {
    let values = map.get(date);
    if (!values) {
        values = new Map();
        map.set(date, values);
    }
    return values;
}
