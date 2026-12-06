import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { NextRequest } from 'next/server';
import { expect, it, vi } from 'vitest';

it.skipIf(process.env.CUSTOMER_PRICING_ADMISSION_SMOKE !== 'true')(
    'keeps PostgreSQL available under concurrent new-api admissions and excludes pricing publishers until headers',
    async () => {
        const db = new URL(process.env.DATABASE_URL!);
        expect(db.hostname).toBe('127.0.0.1');
        expect(db.pathname).toBe('/pricing_admission_smoke');
        expect(process.env.NEWAPI_LLMROUTE_PRICING_ENABLED).toBe('true');

        const { assertPricingCatalogWritable } = await import('@/lib/admin/pricing-publish-lock');
        const { fetchWithCustomerPricingAdmission } = await import('@/lib/customer-pricing/request-guard');
        const { prisma } = await import('@/lib/db');
        const userId = randomUUID();
        const key = `sk-${randomUUID().replaceAll('-', '')}`;
        const responses: ServerResponse[] = [];
        let holdResponses = true;
        const server = createServer((request, response) => {
            request.resume();
            responses.push(response);
            if (!holdResponses) response.end('{"data":[]}');
        });
        const requestControllers: AbortController[] = [];
        let pendingRequests: Promise<PromiseSettledResult<Response>[]> | undefined;

        try {
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            const address = server.address();
            if (!address || typeof address === 'string') throw new Error('Fake new-api has no TCP address');
            const url = `http://127.0.0.1:${address.port}/v1/images/generations`;
            const coordinator = { id: 'newapi' };
            const readers = 24;
            await prisma.user.create({
                data: {
                    id: userId,
                    email: `admission-${userId}@example.test`,
                    keys: {
                        create: {
                            newapi_token_id: randomInt(1, 2_000_000_000),
                            newapi_token_value: key,
                            key_alias: 'Concurrent admission smoke',
                            tier: 'smoke-tier',
                        },
                    },
                },
            });
            const before = await prisma.pricingPublishCoordinator.findUnique({ where: coordinator });
            const publish = () =>
                prisma.$transaction((tx) => assertPricingCatalogWritable(tx), { maxWait: 1_000, timeout: 1_500 });
            const startRequest = () => {
                const controller = new AbortController();
                requestControllers.push(controller);
                const init = {
                    method: 'POST',
                    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
                    body: JSON.stringify({ model: 'smoke-image' }),
                    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
                };
                return fetchWithCustomerPricingAdmission(new NextRequest(url, init), url, init);
            };
            const requests = Array.from({ length: readers }, startRequest);
            pendingRequests = Promise.allSettled(requests);
            await vi.waitFor(() => expect(responses).toHaveLength(readers), { timeout: 4_000 });

            const readDeadline = AbortSignal.timeout(2_000);
            const ordinaryReads = Promise.all(
                Array.from({ length: 12 }, () => prisma.user.findUniqueOrThrow({ where: { id: userId } })),
            );
            const users = await Promise.race([
                ordinaryReads,
                new Promise<never>((_, reject) => {
                    readDeadline.addEventListener('abort', () => reject(new Error('Ordinary Prisma reads stalled')));
                }),
            ]);
            expect(users.map((user) => user.id)).toEqual(Array(12).fill(userId));

            const expectBusyPublisher = async () => {
                await expect(publish()).rejects.toMatchObject({ code: 'pricing_publish_busy', status: 409 });
                expect(await prisma.pricingPublishCoordinator.findUnique({ where: coordinator })).toEqual(before);
            };
            await expectBusyPublisher();

            const sendHeaders = (response: ServerResponse) => {
                response.writeHead(200, { 'content-type': 'application/json' });
                response.flushHeaders();
            };
            sendHeaders(responses[0]);
            expect((await Promise.race(requests)).status).toBe(200);
            await expectBusyPublisher();

            responses.slice(1).forEach(sendHeaders);
            const upstream = await Promise.all(requests);
            expect(upstream.map((response) => response.status)).toEqual(Array(readers).fill(200));
            expect(responses.every((response) => !response.writableEnded)).toBe(true);
            await publish();
            const after = await prisma.pricingPublishCoordinator.findUniqueOrThrow({ where: coordinator });
            expect(after.revision).toBe((before?.revision ?? 0) + 1);

            responses.forEach((response) => response.end('{"data":[]}'));
            await Promise.all(upstream.map((response) => response.json()));

            holdResponses = false;
            let writerHasLock = false;
            let releaseWriter = () => {};
            const writerHeld = new Promise<void>((resolve) => {
                releaseWriter = resolve;
            });
            const writer = prisma.$transaction(
                async (tx) => {
                    await assertPricingCatalogWritable(tx);
                    writerHasLock = true;
                    await writerHeld;
                },
                { maxWait: 1_000, timeout: 5_000 },
            );
            const writerSettled = Promise.allSettled([writer]);
            try {
                await vi.waitFor(() => expect(writerHasLock).toBe(true), { timeout: 2_000 });
                const blocked = await startRequest();
                expect(blocked.status).toBe(503);
                await expect(blocked.json()).resolves.toMatchObject({
                    error: { code: 'customer_pricing_verification_unavailable' },
                });
                expect(responses).toHaveLength(readers);
            } finally {
                releaseWriter();
                await writerSettled;
            }
            await writer;
            const resumed = await startRequest();
            expect(resumed.status).toBe(200);
            await resumed.json();
            expect(responses).toHaveLength(readers + 1);
        } finally {
            requestControllers.forEach((controller) => controller.abort());
            const closed = new Promise<void>((resolve) => server.close(() => resolve()));
            server.closeAllConnections();
            await pendingRequests;
            await closed;
            try {
                await prisma.user.deleteMany({ where: { id: userId } });
            } finally {
                await prisma.$disconnect();
            }
        }
    },
    30_000,
);
