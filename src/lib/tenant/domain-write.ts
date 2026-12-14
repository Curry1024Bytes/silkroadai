import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

export function withTenantDomainWrite<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(
        async (tx) => {
            // DNS verification stays outside the lock. All claim and domain writes share it.
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('portal.tenant-domains', 0))`;
            return work(tx);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
}

export async function findOtherTenantUsingDomains(
    tx: Prisma.TransactionClient,
    domains: readonly (string | null)[],
    tenantId?: string,
) {
    const hosts = domains.filter((domain): domain is string => Boolean(domain));
    if (!hosts.length) return null;
    return tx.tenant.findFirst({
        where: {
            OR: [
                {
                    ...(tenantId && { id: { not: tenantId } }),
                    OR: [{ primary_domain: { in: hosts } }, { domains: { hasSome: hosts } }],
                },
                // A website must not take an API hostname, even within the same tenant.
                {
                    api_domains: {
                        some: { domain: { in: hosts }, OR: [{ state: 'active' }, { valid_until: { gt: new Date() } }] },
                    },
                },
            ],
        },
        select: { id: true },
    });
}
