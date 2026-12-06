import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { assertPricingCatalogWritable } from '@/lib/admin/pricing-publish-lock';
import {
    getUser,
    listTokensForCustomer,
    getTokenForCustomer,
    listChannelsForCatalogSync,
    getPricingPublishOptions,
    putOption,
    addQuota,
} from '@/lib/newapi/client';
import { loadOfficialContext } from '@/lib/customer-pricing/context';
import { compileCustomerPreview } from '@/lib/customer-pricing/preview';
import { saveCustomerOfficialPricing } from '@/lib/customer-pricing/service';
import { loadCustomerOfficialQuotes } from '@/lib/customer-pricing/presentation';
import { resolveCustomerTokenBinding } from '@/lib/customer-pricing/token-binding';
import { fetchWithCustomerPricingAdmission } from '@/lib/customer-pricing/request-guard';
import { withCustomerPricingRebase } from '@/lib/customer-pricing/rebase';
import type { OfficialPricingDraft } from '@/lib/customer-pricing/types';
import { videoTokenCombosForModel, videoTokenKey } from '@/lib/admin/pricing-video-token-expression';
const fixturePath = process.env.DIRECT_TEST_FIXTURE_FILE;
it.skipIf(!fixturePath)(
    'validates direct customer publication, native consumption, rebasing, and restore on isolated services',
    async () => {
        const fixture = JSON.parse(readFileSync(fixturePath!, 'utf8')) as {
            model: string;
            users: { cdirect: { uid: number; token: string; key: string } };
        };
        const base = new URL(process.env.NEWAPI_BASE_URL!);
        const groupKey = 'direct-e2e';
        const videoName = fixture.model;
        const textNames = ['fixture-text-a', 'fixture-text-b'];
        const newlyAddedModel = 'fixture-text-new';
        const auth = { userId: fixture.users.cdirect.uid, accessToken: fixture.users.cdirect.token };
        expect(base.hostname).toBe('127.0.0.1');
        expect(process.env.DATABASE_URL).toContain('127.0.0.1:');
        const combos = videoTokenCombosForModel(videoName);
        const price = (c: (typeof combos)[number]) => (c.resolution === '720p' ? 20 : 10);
        const term = (c: (typeof combos)[number]) => `tier("${videoTokenKey(c)}",u("tokens") * ${price(c)} / 1000000)`;
        const expr = combos
            .map((c, i) =>
                i === combos.length - 1
                    ? term(c)
                    : `u("resolution") == "${c.resolution}" && u("video_input") == "${c.video_input}" ? ${term(c)} : `,
            )
            .join('');
        await putOption('billing_setting.billing_expr', JSON.stringify({ [videoName]: expr }));
        const channels = await listChannelsForCatalogSync();
        const channelsBefore = channels.map((c) => c.id);
        const optionsBefore = await getPricingPublishOptions();
        const beforePolicy = JSON.parse(String(optionsBefore['llmroute_pricing.rules']));
        const modelRatios =
            typeof optionsBefore.ModelRatio === 'string'
                ? JSON.parse(optionsBefore.ModelRatio)
                : optionsBefore.ModelRatio;
        const completionRatios =
            typeof optionsBefore.CompletionRatio === 'string'
                ? JSON.parse(optionsBefore.CompletionRatio)
                : optionsBefore.CompletionRatio;
        await putOption('ModelRatio', JSON.stringify({ ...modelRatios, [newlyAddedModel]: 1 }));
        await putOption('CompletionRatio', JSON.stringify({ ...completionRatios, [newlyAddedModel]: 1 }));
        await prisma.tenant.upsert({
            where: { id: PLATFORM_TENANT_ID },
            create: { id: PLATFORM_TENANT_ID, slug: 'fixture', brand_name: 'Fixture' },
            update: {},
        });
        await prisma.channelGroup.create({
            data: {
                tenant_id: PLATFORM_TENANT_ID,
                key: groupKey,
                display_name: 'fixture',
                newapi_group: 'default',
                is_default: true,
                newapi_channel_ids: channels.map((c) => c.id),
            },
        });
        const user = await prisma.user.create({
            data: {
                tenant_id: PLATFORM_TENANT_ID,
                email: 'direct@example.test',
                newapi_user_id: auth.userId,
                newapi_username: 'cdirect',
                newapi_access_token: auth.accessToken,
            },
        });
        const token = (await listTokensForCustomer(auth, 1, 100)).items[0];
        const tokenBefore = await getTokenForCustomer(auth, token.id);
        const key = fixture.users.cdirect.key;
        await prisma.newApiToken.create({
            data: {
                user_id: user.id,
                newapi_token_id: token.id,
                newapi_token_value: key,
                key_alias: token.name,
                tier: groupKey,
            },
        });
        const models = [];
        for (const name of [...textNames, videoName]) {
            const channel = channels.find((c) => String(c.models).split(',').includes(name));
            if (!channel) throw new Error('missing channel ' + name);
            models.push(
                await prisma.catalogModel.create({
                    data: {
                        tenant_id: PLATFORM_TENANT_ID,
                        slug: name,
                        display_name: name,
                        vendor: 'fixture',
                        modality: name === videoName ? 'video' : 'chat',
                        upstream_map: { [groupKey]: { channel_id: channel.id, upstream_model: name } },
                    },
                }),
            );
        }
        const view = await loadOfficialContext(user.id);
        const rows = view.tiers[0].models;
        for (const model of rows) {
            if (!model.cells.length || !model.shape)
                throw new Error(model.model_name + ': ' + model.unavailable_reason);
            await prisma.customerOfficialReference.create({
                data: {
                    tenant_id: PLATFORM_TENANT_ID,
                    tier_key: groupKey,
                    model_id: model.model_id,
                    shape: model.shape,
                    source_currency: 'CNY',
                    source_fx: 1,
                    source_note: 'Isolated synthetic official tariff',
                    cells: model.cells.map((c) => ({ key: c.key, official_cny: c.base_cny })),
                },
            });
        }
        async function save(draft: OfficialPricingDraft) {
            const ctx = await loadOfficialContext(user.id);
            const plan = compileCustomerPreview(ctx, draft, 1);
            if (plan.preview.blocked.length) throw new Error(plan.preview.blocked.join('; '));
            await saveCustomerOfficialPricing({
                userId: user.id,
                actorId: null,
                draft,
                expectedVersion: ctx.version,
                previewHash: plan.preview.hash,
                confirmBelowCost: true,
                confirmIncreases: true,
            });
        }
        await addQuota({ userId: auth.userId, quotaDelta: 10000000, mode: 'override' });
        const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
        async function requestNative(path: string, body?: object) {
            const url = new URL(path, base).href;
            const init = { method: body ? 'POST' : 'GET', headers, ...(body && { body: JSON.stringify(body) }) };
            return await fetchWithCustomerPricingAdmission(new NextRequest(url, init), url, init);
        }
        async function fetchNative(path: string, body?: object) {
            const res = await requestNative(path, body);
            if (!res.ok) throw new Error(path + ' rejected ' + res.status + ' ' + (await res.text()).slice(0, 400));
            return res.json() as Promise<{ id?: string; task_id?: string; data?: { id?: string } }>;
        }
        async function text(model: string, expected: number) {
            const before = (await getUser(auth.userId)).quota;
            await fetchNative('/v1/chat/completions', {
                model,
                messages: [{ role: 'user', content: 'fixture' }],
                max_tokens: 64,
            });
            const charged = before - (await getUser(auth.userId)).quota;
            expect(charged).toBe(expected);
            console.log('fixture text actual quota', model, charged);
        }
        await text(textNames[0], 1440);
        await save({ tier_key: groupKey, model_id: null, official_multiplier: 0.5 });
        const customerTokenBefore = (await listTokensForCustomer(auth, 1, 100)).items[0];
        const customerBalanceBefore = (await getUser(auth.userId)).quota;
        const unpublishedModelResponse = await requestNative('/v1/chat/completions', {
            model: newlyAddedModel,
            messages: [{ role: 'user', content: 'fixture' }],
            max_tokens: 64,
        });
        expect(unpublishedModelResponse.ok).toBe(false);
        await unpublishedModelResponse.text();
        expect((await getUser(auth.userId)).quota).toBe(customerBalanceBefore);
        expect((await listTokensForCustomer(auth, 1, 100)).items[0]).toMatchObject({
            id: customerTokenBefore.id,
            group: customerTokenBefore.group,
            auto_groups: customerTokenBefore.auto_groups,
        });
        await text(textNames[0], 600);
        await text(textNames[1], 600);
        await save({ tier_key: groupKey, model_id: models[1].id, official_multiplier: 0.8 });
        await text(textNames[0], 600);
        await text(textNames[1], 960);
        const quotaBeforeUnpricedRequest = (await getUser(auth.userId)).quota;
        const unpricedResponse = await requestNative('/v1/chat/completions', {
            model: newlyAddedModel,
            messages: [{ role: 'user', content: 'fixture' }],
            max_tokens: 64,
        });
        expect(unpricedResponse.ok).toBe(false);
        await unpricedResponse.text();
        expect((await getUser(auth.userId)).quota).toBe(quotaBeforeUnpricedRequest);

        const newModelChannel = channels.find((channel) => String(channel.models).split(',').includes(newlyAddedModel));
        if (!newModelChannel) throw new Error('missing channel ' + newlyAddedModel);
        const newCatalogModel = await prisma.catalogModel.create({
            data: {
                tenant_id: PLATFORM_TENANT_ID,
                slug: newlyAddedModel,
                display_name: newlyAddedModel,
                vendor: 'fixture',
                modality: 'chat',
                upstream_map: { [groupKey]: { channel_id: newModelChannel.id, upstream_model: newlyAddedModel } },
            },
        });
        const newModelContext = await loadOfficialContext(user.id);
        const newModelQuote = newModelContext.tiers[0].models.find((model) => model.model_id === newCatalogModel.id);
        if (!newModelQuote?.cells.length || !newModelQuote.shape)
            throw new Error(newlyAddedModel + ': ' + (newModelQuote?.unavailable_reason ?? 'pricing unavailable'));
        await prisma.customerOfficialReference.create({
            data: {
                tenant_id: PLATFORM_TENANT_ID,
                tier_key: groupKey,
                model_id: newCatalogModel.id,
                shape: newModelQuote.shape,
                source_currency: 'CNY',
                source_fx: 1,
                source_note: 'Isolated synthetic official tariff',
                cells: newModelQuote.cells.map((cell) => ({ key: cell.key, official_cny: cell.base_cny })),
            },
        });
        await save({ tier_key: groupKey, model_id: newCatalogModel.id, official_multiplier: 0.8 });
        await text(newlyAddedModel, 960);
        await save({ tier_key: groupKey, model_id: models[2].id, condition: '720p·none', official_multiplier: 0.2 });
        const quotes = await loadCustomerOfficialQuotes(user.id);
        expect(quotes.size).toBe(4);
        expect((await resolveCustomerTokenBinding(user.id, groupKey, 'default')).group).toBe('default');
        const bindings = await prisma.customerPricingBinding.findMany({ where: { user_id: user.id } });
        expect(bindings).toHaveLength(1);
        expect(bindings[0].billing_mode).toBe('policy');
        expect(await prisma.customerModelBillingGroup.count()).toBe(0);
        expect((await listChannelsForCatalogSync()).map((c) => c.id)).toEqual(channelsBefore);
        expect(await getTokenForCustomer(auth, token.id)).toMatchObject({
            group: tokenBefore.group,
            id: token.id,
            auto_groups: tokenBefore.auto_groups,
        });
        const vBefore = (await getUser(auth.userId)).quota;
        const submitted = await fetchNative('/v1/videos', {
            model: videoName,
            prompt: 'fixture only',
            resolution: '480p',
            duration: 4,
        });
        const task = submitted.id ?? submitted.task_id ?? submitted.data?.id;
        expect(task).toMatch(/^task_/);
        if (!task) throw new Error('Task id missing');
        // Native fixture deliberately delivers 720p. Save a different rate while the task runs.
        await save({ tier_key: groupKey, model_id: models[2].id, condition: '720p·none', official_multiplier: 0.9 });
        for (let i = 0; i < 150; i++) {
            await fetchNative('/v1/videos/' + task);
            if (vBefore - (await getUser(auth.userId)).quota === 200000) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        expect(vBefore - (await getUser(auth.userId)).quota).toBe(200000);
        // Base text model price changes from two to four CNY/1M tokens.
        const live = await getPricingPublishOptions();
        const ratioMap = typeof live.ModelRatio === 'string' ? JSON.parse(live.ModelRatio) : live.ModelRatio;
        const writes = [
            { key: 'ModelRatio' as const, value: { ...ratioMap, [textNames[0]]: 2 }, entry: textNames[0], target: 2 },
        ];
        await prisma.$transaction(
            async (tx) => {
                await assertPricingCatalogWritable(tx);
                await withCustomerPricingRebase(tx, writes, async (changes) => {
                    for (const w of changes) await putOption(w.key, JSON.stringify(w.value));
                    return getPricingPublishOptions();
                });
            },
            { timeout: 60000, maxWait: 5000 },
        );
        await text(textNames[0], 600);
        await text(textNames[1], 960);
        // Remove specific rules first, and finally the tier price.
        await save({ tier_key: groupKey, model_id: models[2].id, condition: '720p·none', official_multiplier: null });
        await save({ tier_key: groupKey, model_id: models[1].id, official_multiplier: null });
        await save({ tier_key: groupKey, model_id: newCatalogModel.id, official_multiplier: null });
        await save({ tier_key: groupKey, model_id: null, official_multiplier: null });
        expect(await prisma.customerPricingBinding.count({ where: { user_id: user.id } })).toBe(0);
        expect(await prisma.customerOfficialPriceRule.count({ where: { user_id: user.id } })).toBe(0);
        expect(JSON.parse(String((await getPricingPublishOptions())['llmroute_pricing.rules']))).toEqual(beforePolicy);
        await text(textNames[0], 2880);
        await text(textNames[1], 1440);
        expect((await listChannelsForCatalogSync()).map((c) => c.id)).toEqual(channelsBefore);
        expect((await getTokenForCustomer(auth, token.id)).group).toBe('default');
        console.log(
            'direct policy end-to-end verified unpriced-model rejection, model publication, video condition prices, locked tasks, public-base rebase, restore, unchanged Keys and channel map',
        );
    },
    120000,
);
