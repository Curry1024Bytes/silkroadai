// Run only with the isolated custom new-api and synthetic upstream fixture.
// Both fixture databases may contain test users, models, and orders after the run.
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { POST as register } from '@/app/api/auth/register/route';
import { POST as createKey } from '@/app/api/portal/keys/route';
import { PUT as saveRetailPrices } from '@/app/api/partner/model-prices/route';
import { runCustomerProvisioningWorker } from '@/lib/auth/customer-provisioning-queue';
import {
    addQuota,
    getUser,
    getTaskBillingRecord,
    putOption,
    getPricingPublishOptions,
    listChannelsForCatalogSync,
    getSaleRuleOptions,
    queryLogs,
} from '@/lib/newapi/client';
import { savePartnerModelPriceChanges, loadPartnerModelQuotes } from '@/lib/partner/model-pricing';
import { partnerUserGroup } from '@/lib/partner/group';
import { resolvePartnerOwnerRelayIdentity } from '@/lib/partner/owner-identity';
import { partnerRelayFetch } from '@/lib/partner/relay';
import { reconcilePartnerRequest } from '@/lib/partner/reconcile';
import { videoTokenCombosForModel, videoTokenKey } from '@/lib/admin/pricing-video-token-expression';
import { syncDictionary } from '@/lib/newapi/catalog-sync-advanced';
import { resolveSdSpecialVideoRequest } from '@/lib/sd-special-video';
import { formatTokenForDisplay } from '@/lib/newapi/token-format';
import { SESSION_COOKIE_NAME, signSession } from '@/lib/auth/session';

vi.mock('@/lib/email/send', () => ({ sendVerificationEmail: vi.fn(async () => null) }));

const textModels = ['fixture-text-a', 'fixture-text-b'];
const official = 'doubao-seedance-2-0-260128';
const withVideo = 'sd-2-mini-480';
const withoutVideo = 'sd-2-mini-480-novideo';
const mockOrigin = 'http://llmroute-c-e2e-mock:8000';
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

it.skipIf(process.env.PARTNER_POLICY_E2E !== 'isolated')(
    'registers partner customers, publishes individual policy prices, and reconciles text, token-video, second-video and owner calls',
    async () => {
        const base = process.env.NEWAPI_BASE_URL!;
        const database = new URL(process.env.DATABASE_URL!);
        expect(new URL(base).hostname).toBe('127.0.0.1');
        expect(database.hostname).toBe('127.0.0.1');
        expect(database.pathname).toBe('/partnerfixture');
        expect(process.env.NEWAPI_LLMROUTE_PRICING_ENABLED).toBe('true');
        expect(process.env.USD_TO_CNY_RATE).toBe('1');
        await prisma.tenant.upsert({
            where: { id: PLATFORM_TENANT_ID },
            create: { id: PLATFORM_TENANT_ID, slug: 'fixture-platform', brand_name: 'Fixture' },
            update: {},
        });

        const channels = await listChannelsForCatalogSync();
        const channelFor = (model: string, group: string) => {
            const matches = channels.filter(
                (channel) =>
                    typeof channel.models === 'string' &&
                    channel.models.split(',').includes(model) &&
                    typeof channel.group === 'string' &&
                    channel.group.split(',').includes(group),
            );
            expect(matches).toHaveLength(1);
            expect(matches[0].base_url).toBe(mockOrigin);
            return matches[0].id;
        };
        const textChannel = channelFor(textModels[0], 'default');
        expect(channelFor(textModels[1], 'default')).toBe(textChannel);
        const officialChannel = channelFor(official, 'default');
        const specialChannel = channelFor(withVideo, 'SD特惠');
        expect(channelFor(withoutVideo, 'SD特惠')).toBe(specialChannel);

        const options = await getPricingPublishOptions();
        // Re-running against the same isolated new-api database must keep the
        // synthetic native model baseline stable. Portal partner-price sync
        // publishes partner rules, but these fixture rates are owned by the
        // isolated setup rather than inherited from a previous test run.
        await putOption(
            'ModelRatio',
            JSON.stringify({
                ...syncDictionary(options.ModelRatio, 'ModelRatio'),
                [textModels[0]]: 1,
                [textModels[1]]: 1,
            }),
        );
        await putOption(
            'CompletionRatio',
            JSON.stringify({
                ...syncDictionary(options.CompletionRatio, 'CompletionRatio'),
                [textModels[0]]: 1,
                [textModels[1]]: 1,
            }),
        );
        // The fixture uses the same native GroupRatio and its dotted mirror.
        const fixtureGroupRatio = JSON.stringify({
            ...syncDictionary(options.GroupRatio, 'GroupRatio'),
            default: 1.2,
            SD特惠: 1.2,
        });
        await putOption('GroupRatio', fixtureGroupRatio);
        await putOption('group_ratio_setting.group_ratio', fixtureGroupRatio);
        const combos = videoTokenCombosForModel(official);
        const formula = combos
            .map((cell, index) => {
                const price = cell.resolution === '480p' ? 10 : cell.resolution === '720p' ? 20 : 30;
                const tier = 'tier("' + videoTokenKey(cell) + '", u("tokens") * ' + price + ' / 1000000)';
                return index === combos.length - 1
                    ? tier
                    : 'u("resolution") == "' +
                          cell.resolution +
                          '" && u("video_input") == "' +
                          cell.video_input +
                          '" ? ' +
                          tier +
                          ' : ';
            })
            .join('');
        await putOption(
            'billing_setting.billing_expr',
            JSON.stringify({
                ...syncDictionary(options['billing_setting.billing_expr'], 'billing_expr'),
                [official]: formula,
            }),
        );
        await putOption(
            'billing_setting.plugin_billing_expr',
            JSON.stringify({
                ...syncDictionary(options['billing_setting.plugin_billing_expr'], 'plugin_billing_expr'),
                ['aigas-seedance::' + withVideo]: 'tier("base", u("seconds") * 0.25)',
                ['aigas-seedance::' + withoutVideo]: 'tier("base", u("seconds") * 0.25)',
            }),
        );
        const prepareTier = async (key: string, group: string, channelIds: number[], isDefault: boolean) => {
            const existing = await prisma.channelGroup.findFirst({
                where: { tenant_id: PLATFORM_TENANT_ID, newapi_group: group, enabled: true },
            });
            if (existing) return existing.key;
            return (
                await prisma.channelGroup.create({
                    data: {
                        tenant_id: PLATFORM_TENANT_ID,
                        key,
                        display_name: group,
                        newapi_group: group,
                        newapi_channel_ids: channelIds,
                        is_default: isDefault,
                    },
                })
            ).key;
        };
        const textTier = await prepareTier('fixture-default-c', 'default', [textChannel, officialChannel], true);
        const specialTier = await prepareTier('fixture-sd-special-c', 'SD特惠', [specialChannel], false);
        for (const [name, tier, channel, modality] of [
            ...textModels.map((model) => [model, textTier, textChannel, 'chat'] as const),
            [official, textTier, officialChannel, 'video'] as const,
            [withVideo, specialTier, specialChannel, 'video'] as const,
            [withoutVideo, specialTier, specialChannel, 'video'] as const,
        ]) {
            await prisma.catalogModel.upsert({
                where: { tenant_id_slug: { tenant_id: PLATFORM_TENANT_ID, slug: name } },
                create: {
                    tenant_id: PLATFORM_TENANT_ID,
                    slug: name,
                    display_name: name,
                    vendor: 'fixture',
                    modality,
                    upstream_map: { [tier]: { channel_id: channel, upstream_model: name } },
                },
                update: {
                    enabled: true,
                    archived: false,
                    upstream_map: { [tier]: { channel_id: channel, upstream_model: name } },
                },
            });
        }
        const host = 'partner-c-test-' + randomUUID() + '.example.test';
        const tenant = await prisma.tenant.create({
            data: {
                slug: 'c-fixture-' + randomUUID(),
                brand_name: 'Fixture',
                domains: [host],
                signup_enabled: true,
                prepaid_balance_cny: 100,
            },
        });
        const placeholder = await prisma.user.create({
            data: { email: randomUUID() + '@fixture.test', tenant_id: tenant.id, role: 'staff' },
        });
        await prisma.tenant.update({ where: { id: tenant.id }, data: { partner_owner_id: placeholder.id } });
        const edit = (group_key: string, model: string, ratio: number | null, condition = '') => ({
            group_key,
            model,
            condition,
            ratio,
        });
        const seconds = (model: string, price_cny_per_second: number) => ({
            group_key: specialTier,
            model,
            condition: '',
            price_cny_per_second,
        });
        await savePartnerModelPriceChanges(
            tenant.id,
            {
                wholesale: [
                    edit(textTier, official, 0.2, '480p·none'),
                    edit(textTier, official, 0.3, '720p·none'),
                    seconds(withVideo, 0.16),
                    seconds(withoutVideo, 0.12),
                ],
                retail: [
                    edit(textTier, textModels[0], 0.6),
                    edit(textTier, textModels[1], 0.9),
                    edit(textTier, official, 0.4, '480p·none'),
                    edit(textTier, official, 0.5, '720p·none'),
                    seconds(withVideo, 0.22),
                    seconds(withoutVideo, 0.19),
                ],
                owner: [edit(textTier, textModels[0], 0.15), seconds(withVideo, 0.11), seconds(withoutVideo, 0.09)],
            },
            { wholesale: [{ group_key: textTier, ratio: 0.3 }] },
        );
        const catalog = await loadPartnerModelQuotes(tenant.id);
        expect(catalog.prices.size).toBe(5);
        expect(catalog.ratios.get(textModels[0] + '\u0000' + textTier)).toBe(0.6);
        expect(catalog.ratios.get(textModels[1] + '\u0000' + textTier)).toBe(0.9);
        expect(catalog.prices.get(withoutVideo + '\u0000' + specialTier)?.billing_details).toMatchObject({
            mode: 'media',
            unit: 'cny_per_second',
            default_price: 0.19,
        });
        const live = await getSaleRuleOptions();
        expect(Object.keys(syncDictionary(live.GroupRatio, 'GroupRatio')).some((key) => key.startsWith('pp-'))).toBe(
            false,
        );

        const signup = async () => {
            const result = await register(
                new NextRequest('http://' + host + '/api/auth/register', {
                    method: 'POST',
                    headers: { host, 'content-type': 'application/json' },
                    body: JSON.stringify({ email: randomUUID() + '@fixture.test', password: 'Fixture-Password-2026!' }),
                }),
            );
            const data = await result.json();
            if (!result.ok) throw new Error('Fixture registration failed ' + result.status + ' ' + String(data.error));
            expect(data.provisioning.status).toBe('queued');
            let job = await prisma.customerProvisioningJob.findUniqueOrThrow({ where: { user_id: data.user_id } });
            for (let attempt = 0; attempt < 80 && job.status !== 'completed' && job.status !== 'failed'; attempt++) {
                await runCustomerProvisioningWorker({ batchSize: 1 });
                job = await prisma.customerProvisioningJob.findUniqueOrThrow({ where: { user_id: data.user_id } });
                if (job.status !== 'completed' && job.status !== 'failed') await pause(50);
            }
            expect(job.status).toBe('completed');
            const user = await prisma.user.findUniqueOrThrow({ where: { id: data.user_id } });
            expect(user.tenant_id).toBe(tenant.id);
            const remote = await getUser(user.newapi_user_id!);
            expect(remote.group).toBe(partnerUserGroup(tenant.id));
            const key = await prisma.newApiToken.findFirstOrThrow({ where: { user_id: user.id } });
            expect(key.tier).toBe(textTier);
            return { user, remote, key: formatTokenForDisplay(key.newapi_token_value), jwt: data.token as string };
        };
        const customer = await signup();
        const owner = await signup();
        await prisma.user.update({ where: { id: owner.user.id }, data: { role: 'staff' } });
        await prisma.tenant.update({ where: { id: tenant.id }, data: { partner_owner_id: owner.user.id } });
        await addQuota({ userId: customer.remote.id, quotaDelta: 10000000, mode: 'override' });
        const secondKey = async (jwt: string) => {
            const response = await createKey(
                new NextRequest('http://' + host + '/api/portal/keys', {
                    method: 'POST',
                    headers: { host, 'content-type': 'application/json', cookie: SESSION_COOKIE_NAME + '=' + jwt },
                    body: JSON.stringify({ alias: 'fixture-sd', tier: specialTier }),
                }),
            );
            const data = await response.json();
            if (!response.ok) throw new Error('Fixture SD key failed ' + response.status + ' ' + String(data.error));
            const token = await prisma.newApiToken.findFirstOrThrow({
                where: {
                    user_id: (
                        await prisma.user.findUniqueOrThrow({
                            where: { id: jwt === customer.jwt ? customer.user.id : owner.user.id },
                        })
                    ).id,
                    tier: specialTier,
                },
            });
            return formatTokenForDisplay(token.newapi_token_value);
        };
        const customerSD = await secondKey(customer.jwt);
        const ownerSD = await secondKey(owner.jwt);
        const invoke = async (key: string, path: string, data?: object) => {
            const method = data ? 'POST' : 'GET';
            const body = data ? JSON.stringify(data) : undefined;
            const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + key };
            return partnerRelayFetch(new NextRequest('http://' + host + path, { method, headers, body }), base + path, {
                method,
                headers,
                body,
            });
        };
        const settle = async (
            actor: typeof customer,
            model: string,
            key: string,
            body: object,
            path: string,
            retail: number,
            wholesale: number,
        ) => {
            const billingUserId =
                actor.user.id === owner.user.id
                    ? (await resolvePartnerOwnerRelayIdentity(tenant.id, actor.user.id))?.userId
                    : actor.remote.id;
            expect(billingUserId).toBeDefined();
            const previous = (await getUser(billingUserId!)).quota;
            const response = await invoke(key, path, body);
            if (!response.ok) throw new Error('Fixture call failed ' + response.status + ' ' + (await response.text()));
            const payload = await response.json();
            const taskId = path === '/v1/videos' ? (payload.id ?? payload.task_id ?? payload.data?.id) : null;
            const row = await prisma.partnerRequest.findFirstOrThrow({
                where: { tenant_id: tenant.id, user_id: actor.user.id, model },
                orderBy: { created_at: 'desc' },
            });
            for (let attempt = 0; attempt < 24; attempt++) {
                if (taskId) {
                    const queried = await invoke(key, '/v1/videos/' + taskId);
                    expect(queried.ok).toBe(true);
                    await queried.text();
                }
                await reconcilePartnerRequest(row.id);
                if ((await prisma.partnerRequest.findUniqueOrThrow({ where: { id: row.id } })).status === 'settled')
                    break;
                await pause(taskId ? 4000 : 300);
            }
            const settled = await prisma.partnerRequest.findUniqueOrThrow({ where: { id: row.id } });
            expect(settled.status).toBe('settled');
            expect(settled.retail_cny.toNumber()).toBeCloseTo(retail, 8);
            expect(settled.wholesale_cny.toNumber()).toBeCloseTo(wholesale, 8);
            const nativeDebit = actor.user.id === owner.user.id ? wholesale : retail;
            expect(previous - (await getUser(billingUserId!)).quota).toBeCloseTo(nativeDebit * 500000, 0);
            console.log('fixture settled', model, settled.retail_cny.toNumber(), settled.wholesale_cny.toNumber());
        };
        const chat = (model: string) => ({
            model,
            messages: [{ role: 'user', content: 'fixture only' }],
            max_tokens: 64,
        });
        await settle(
            customer,
            textModels[0],
            customer.key,
            chat(textModels[0]),
            '/v1/chat/completions',
            0.00144,
            0.00072,
        );
        await settle(
            customer,
            textModels[1],
            customer.key,
            chat(textModels[1]),
            '/v1/chat/completions',
            0.00216,
            0.00072,
        );
        await settle(owner, textModels[0], owner.key, chat(textModels[0]), '/v1/chat/completions', 0, 0.00036);

        const override = { tenant_id: tenant.id, group_key: textTier, model: textModels[0], condition: '' };
        const savedRetailPrices = await saveRetailPrices(
            new NextRequest('http://' + host + '/api/partner/model-prices', {
                method: 'PUT',
                headers: {
                    host,
                    'content-type': 'application/json',
                    cookie: SESSION_COOKIE_NAME + '=' + (await signSession(owner.user.id)),
                },
                body: JSON.stringify({
                    prices: [edit(textTier, textModels[0], null)],
                    group_retail_markups: [{ group_key: textTier, markup_percent: 25 }],
                }),
            }),
        );
        if (!savedRetailPrices.ok)
            throw new Error(
                'Fixture retail price save failed ' + savedRetailPrices.status + ' ' + (await savedRetailPrices.text()),
            );
        const preservedOverride = await prisma.partnerModelPrice.findUniqueOrThrow({
            where: { tenant_id_group_key_model_condition: override },
        });
        expect(preservedOverride.wholesale_ratio).toBeNull();
        expect(preservedOverride.retail_ratio).toBeNull();
        expect(preservedOverride.owner_ratio?.toNumber()).toBe(0.15);
        expect((await loadPartnerModelQuotes(tenant.id)).ratios.get(textModels[0] + '\u0000' + textTier)).toBe(0.375);
        expect(
            (await loadPartnerModelQuotes(tenant.id, { forOwner: true })).ratios.get(
                textModels[0] + '\u0000' + textTier,
            ),
        ).toBe(0.15);

        await settle(
            customer,
            official,
            customer.key,
            { model: official, prompt: 'fixture', resolution: '480p', duration: 4 },
            '/v1/videos',
            2.3,
            1.38,
        );
        const quotaBeforeUnverifiedTask = (await getUser(customer.remote.id)).quota;
        const unverifiedResponse = await invoke(customer.key, '/v1/videos', {
            model: official,
            prompt: 'fixture-missing-delivery-facts',
            resolution: '480p',
            duration: 4,
        });
        if (!unverifiedResponse.ok)
            throw new Error(
                'Fixture unverified task failed ' + unverifiedResponse.status + ' ' + (await unverifiedResponse.text()),
            );
        const unverifiedPayload = await unverifiedResponse.json();
        const unverifiedTaskId = unverifiedPayload.id ?? unverifiedPayload.task_id ?? unverifiedPayload.data?.id;
        expect(unverifiedTaskId).toMatch(/^task_/);
        if (typeof unverifiedTaskId !== 'string') throw new Error('Unverified task id missing');
        const unverifiedRow = await prisma.partnerRequest.findFirstOrThrow({
            where: { tenant_id: tenant.id, user_id: customer.user.id, model: official, task_id: unverifiedTaskId },
            orderBy: { created_at: 'desc' },
        });
        for (let attempt = 0; attempt < 60; attempt++) {
            const queried = await invoke(customer.key, '/v1/videos/' + unverifiedTaskId);
            expect(queried.ok).toBe(true);
            await queried.text();
            const [task] = await getTaskBillingRecord(unverifiedTaskId);
            if (task?.status === 'SUCCESS') {
                const logs = await queryLogs({
                    username: customer.remote.username,
                    token_id: unverifiedRow.newapi_token_id,
                    start_timestamp: Math.floor(unverifiedRow.created_at.getTime() / 1_000) - 5,
                    page_size: 100,
                });
                const needsReview = logs.items.some((log) => {
                    try {
                        const other = JSON.parse(log.other) as Record<string, unknown>;
                        return (
                            other.task_id === unverifiedTaskId && other.llmroute_task_settlement === 'review_required'
                        );
                    } catch {
                        return false;
                    }
                });
                if (needsReview) break;
            }
            await pause(500);
        }
        const [unverifiedTask] = await getTaskBillingRecord(unverifiedTaskId);
        expect(unverifiedTask?.status).toBe('SUCCESS');
        expect(unverifiedTask?.quota).toBeGreaterThan(0);
        const quotaAfterUnverifiedTask = (await getUser(customer.remote.id)).quota;
        expect(quotaBeforeUnverifiedTask - quotaAfterUnverifiedTask).toBe(unverifiedTask.quota);
        const unverifiedLogs = await queryLogs({
            username: customer.remote.username,
            token_id: unverifiedRow.newapi_token_id,
            start_timestamp: Math.floor(unverifiedRow.created_at.getTime() / 1_000) - 5,
            page_size: 100,
        });
        const reviewLog = unverifiedLogs.items.find((log) => {
            try {
                const other = JSON.parse(log.other) as Record<string, unknown>;
                return other.task_id === unverifiedTaskId && other.llmroute_task_settlement === 'review_required';
            } catch {
                return false;
            }
        });
        expect(reviewLog).toBeDefined();
        const reviewFacts = JSON.parse(reviewLog!.other).usage_facts as Record<string, unknown>;
        expect(reviewFacts.resolution).toBeUndefined();
        expect(reviewFacts.video_input).toBeUndefined();
        await expect(reconcilePartnerRequest(unverifiedRow.id)).rejects.toThrow(/verification/i);
        const waitingForReview = await prisma.partnerRequest.findUniqueOrThrow({ where: { id: unverifiedRow.id } });
        expect(waitingForReview.status).toBe('task');
        expect(waitingForReview.net_quota).toBeGreaterThan(0n);
        expect(waitingForReview.next_check_at).not.toBeNull();
        const special = resolveSdSpecialVideoRequest(
            { model: 'sd-2-mini', prompt: 'fixture', resolution: '480p', duration: 5 },
            'sd-2-mini',
        );
        if (special.error) throw new Error(special.error);
        expect(special.body.model).toBe(withoutVideo);
        await settle(customer, withoutVideo, customerSD, special.body, '/v1/videos', 0.95, 0.6);
        const specialRef = resolveSdSpecialVideoRequest(
            {
                model: 'sd-2-mini',
                prompt: 'fixture',
                resolution: '480p',
                duration: 5,
                references: [{ type: 'video', role: 'reference', url: 'https://example.test/fixture.mp4' }],
            },
            'sd-2-mini',
        );
        if (specialRef.error) throw new Error(specialRef.error);
        expect(specialRef.body.model).toBe(withVideo);
        await settle(owner, withVideo, ownerSD, specialRef.body, '/v1/videos', 0, 0.55);
        const balance = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
        expect(balance.partner_reserved_cny.toNumber()).toBeCloseTo(waitingForReview.reserved_cny.toNumber(), 8);
        expect(balance.prepaid_balance_cny.toNumber()).toBeCloseTo(
            100 - (0.00072 + 0.00072 + 0.00036 + 1.38 + 0.6 + 0.55 + waitingForReview.wholesale_cny.toNumber()),
            8,
        );
    },
    240000,
);
