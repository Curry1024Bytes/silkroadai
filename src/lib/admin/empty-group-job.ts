import 'server-only';
import type { ChannelGroupRetirementJob, Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { assertPricingCatalogWritable } from './pricing-publish-lock';
import { PLATFORM_TENANT_ID as tenant_id, tenantForInsert } from './tenant-scope';
import { ChannelGroupRetirementError } from './channel-group-retirement';
import type { AdminPrincipal } from './auth';
import { issuePreview, verifiedPreviewState } from './channel-group-retirement-job';
import { applyOption, digest, ensure, inventory } from './empty-group-source';
import { buildPlan, previewPlan, sourceGroup, type Plan, type Choice } from './empty-group-plan';
import { checkScope, steps, processKey, processAccount, recordKey } from './empty-group-steps';

export function checkAdmin(admin: AdminPrincipal) {
    ensure(admin.role === 'superadmin' && tenantForInsert(admin) === tenant_id, '仅平台超级管理员可以删除分组。');
}
export async function previewEmptyGroup(id: string, choice: Choice, admin: AdminPrincipal) {
    checkAdmin(admin);
    const { plan, impact } = await previewPlan(id, choice);
    if (!impact.issues.length) impact.previewToken = issuePreview(digest(plan), admin);
    return impact;
}
const settings = { isolationLevel: 'Serializable' as const, timeout: 15000 };
export async function submitEmptyGroup(
    id: string,
    choice: Choice,
    admin: AdminPrincipal,
    token: string,
    name: string,
    acknowledged: boolean,
) {
    checkAdmin(admin);
    const expected = verifiedPreviewState(token, admin);
    const preview_hash = digest(token);
    const previous = async (db: Prisma.TransactionClient) => {
        const row = await db.channelGroupRetirementJob.findUnique({ where: { preview_hash } });
        if (row) {
            const plan = row.plan as unknown as Plan;
            ensure(
                plan.version === 2 &&
                    row.group_id === id &&
                    row.tenant_id === tenant_id &&
                    name === row.newapi_group &&
                    digest(plan.choice) === digest(choice),
            );
        }
        return row;
    };
    const prior = await previous(prisma);
    if (prior) return prior.id;
    const source = await sourceGroup(prisma, id);
    ensure(name === source.newapi_group, '确认名称与实际分组不一致。');
    const live = await inventory(name);
    return prisma.$transaction(async (tx) => {
        const prior = await previous(tx);
        if (prior) return prior.id;
        await assertPricingCatalogWritable(tx);
        const { plan, impact } = await buildPlan(tx, id, choice, live);
        ensure(
            !impact.issues.length && expected === digest(plan) && plan.name === name,
            '预览已变化，请刷新并重新核对。',
        );
        ensure(!plan.accounts.length || acknowledged, '请确认账号归属和会话变更。');
        const job = await tx.channelGroupRetirementJob.create({
            data: {
                tenant_id,
                group_id: id,
                requested_by: admin.user?.id ?? null,
                tier_key: source.key,
                group_name: name,
                newapi_group: name,
                preview_hash,
                plan: plan as unknown as Prisma.InputJsonValue,
                message: '审核已确认，等待处理关联项。',
            },
        });
        return job.id;
    }, settings);
}

// Persist each intent separately. A retry can accept only its exact before/after state.
export async function runEmptyGroupStep(job: ChannelGroupRetirementJob, runner: string, admin: AdminPrincipal) {
    checkAdmin(admin);
    const p = job.plan as unknown as Plan;
    const id = job.id;
    const owned = async (tx: Prisma.TransactionClient) => {
        await assertPricingCatalogWritable(tx, { retirementJobId: id });
        const row = await tx.channelGroupRetirementJob.findFirst({
            where: { id, runner_token: runner, lease_until: { gt: new Date() }, status: 'running' },
        });
        ensure(row, '任务锁已过期，请继续核验。');
        return row;
    };
    try {
        ensure(
            job.tenant_id === tenant_id &&
                p.version === 2 &&
                p.groupId === job.group_id &&
                p.name === job.newapi_group &&
                p.tier === job.tier_key,
        );
        const all = steps(p),
            item = all[p.cursor];
        const read = () =>
            inventory(
                p.name,
                p.keys.map((k) => k.id),
                p.accounts.map((a) => a.id),
            );
        const live = await read();
        await checkScope(prisma, p, live);
        const begin = async (proof: string | null = null) => {
            ensure(!p.started || p.proof === proof, '写入前的资料已发生变化。');
            await prisma.$transaction(async (tx) => {
                const row = await owned(tx);
                ensure(row.lease_until!.getTime() - Date.now() > 45000, '本次核验超时，请继续任务。');
                await tx.channelGroupRetirementJob.update({
                    where: { id },
                    data: { plan: { ...p, started: true, proof } as unknown as Prisma.InputJsonValue },
                });
            }, settings);
        };
        if (item?.kind === 'key') await processKey(p, item.key, live, begin);
        if (item?.kind === 'account') await processAccount(p, item.account, begin);
        if (item?.kind === 'option') {
            await begin();
            const latest = await read();
            await checkScope(prisma, p, latest);
            await applyOption(p.name, item.option, latest);
        }
        const next = { ...p, cursor: p.cursor + (item ? 1 : 0), started: false, proof: null };
        const after = await read();
        await prisma.$transaction(async (tx) => {
            await owned(tx);
            if (item?.kind === 'key') await recordKey(tx, p, item.key);
            await checkScope(tx, next, after);
            const done = next.cursor === all.length;
            if (done) {
                ensure(
                    !after.changes.length &&
                        !after.tokens.some((t) => t.name === p.name) &&
                        !after.accounts.some((a) => a.name === p.name),
                );
                ensure(
                    !(await tx.newApiToken.count({ where: { tier: p.tier, status: 'active' } })) &&
                        !(await tx.customerPricingTokenIdentity.count({ where: { tier_key: p.tier } })),
                    '仍有 Key 关联，请重新核对。',
                );
                await tx.channelGroup.update({
                    where: { id: p.groupId },
                    data: {
                        enabled: false,
                        upstream_present: false,
                        newapi_channel_ids: [],
                        upstream_synced_at: new Date(),
                    },
                });
            }
            const revoked = p.keys.filter((k) => k.kind === 'system' || !p.target).length;
            await tx.channelGroupRetirementJob.update({
                where: { id },
                data: {
                    plan: next as unknown as Prisma.InputJsonValue,
                    runner_token: null,
                    lease_until: null,
                    status: done ? 'succeeded' : 'queued',
                    message: done
                        ? '分组已删除，客户余额、消费和价格历史保留。'
                        : `已核对 ${next.cursor} / ${all.length} 项。`,
                    ...(done
                        ? {
                              completed_at: new Date(),
                              result: {
                                  group_key: p.tier,
                                  group_name: p.name,
                                  newapi_group: p.name,
                                  updated_models: 0,
                                  disabled_models: 0,
                                  existing_keys: {
                                      active: p.keys.filter((k) => k.status === 1).length,
                                      total: p.keys.length,
                                  },
                                  replacement_default_name: null,
                                  revoked_keys: revoked,
                                  already_absent_keys: 0,
                                  migrated_keys: p.keys.length - revoked,
                              },
                          }
                        : {}),
                },
            });
        }, settings);
    } catch (error) {
        await prisma.channelGroupRetirementJob.updateMany({
            where: { id, runner_token: runner },
            data: {
                status: 'needs_attention',
                runner_token: null,
                lease_until: null,
                message:
                    error instanceof ChannelGroupRetirementError
                        ? error.message
                        : '远端变更尚未核实，请检查授权及连接并继续核验。',
            },
        });
    }
}
