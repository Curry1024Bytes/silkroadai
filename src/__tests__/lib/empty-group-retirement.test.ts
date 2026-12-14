import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import { analyzeSettings, applyOption, withoutGroup, type Inventory } from '@/lib/admin/empty-group-source';
import { buildPlan, type Choice } from '@/lib/admin/empty-group-plan';
import { checkInventory, processAccount } from '@/lib/admin/empty-group-steps';
import { issuePreview, verifiedPreviewState } from '@/lib/admin/channel-group-retirement-job';
import { customerPricingKeyHash } from '@/lib/customer-pricing/identity';
const remote = vi.hoisted(() => ({ writeRetirementOption: vi.fn(), getUser: vi.fn(), updateUser: vi.fn() }));
vi.mock('@/lib/newapi/client', async (original) => ({
    ...(await original<typeof import('@/lib/newapi/client')>()),
    ...remote,
}));
vi.mock('@/lib/db', () => ({ prisma: {} }));
const admin = { role: 'superadmin', tenant_id: null, user: null, viaBreakGlass: true } as const;
const special = 'group_ratio_setting.group_special_usable_group';
function config() {
    return {
        GroupRatio: { old: 1, new: 2 },
        'group_ratio_setting.group_ratio': { new: 2, old: 1 },
        GroupGroupRatio: { old: { old: 1 }, new: { old: 1, new: 3 } },
        'group_ratio_setting.group_group_ratio': { old: { old: 1 }, new: { old: 1, new: 3 } },
        UserUsableGroups: { old: 'remove', new: 'old' },
        AutoGroups: ['new', 'old'],
        TopupGroupRatio: { old: 2, new: 3 },
        [special]: { old: { foo: 'x' }, new: { '+:old': 'Drop', '-:old': 'Drop', '+:old1': 'keep', other: 'old' } },
    };
}
const choice: Choice = { mode: 'revoke', targetId: null, accountId: 'next' };
const credential = 'sk-unit-test-credential';
function fixture() {
    const source = {
        id: 'first',
        key: 'src',
        newapi_group: 'old',
        newapi_channel_ids: [] as number[],
        is_default: false,
    };
    const dest = { id: 'next', key: 'dst', newapi_group: 'new', newapi_channel_ids: [2], is_default: true };
    const empty = { count: async () => 0, findMany: async () => [] };
    const owner = {
        tenant_id: null as string | null,
        newapi_access_token: 'private-pat',
        newapi_user_id: 5,
        allowed_tier_keys: [] as string[],
    };
    const db = {
        channelGroup: { ...empty, findFirst: async () => source, findMany: async () => [source, dest] },
        catalogModel: {
            findMany: async () => [{ enabled: true, slug: 'm', upstream_map: { dst: {} }, pending_upstream_map: {} }],
        },
        user: empty,
        customerProvisioningJob: empty,
        customerPricingBinding: empty,
        customerModelBillingGroup: empty,
        userTierMultiplier: empty,
        pricingSaleRule: empty,
        pricingBillingGroup: empty,
        customerOfficialPriceRule: empty,
        customerPricingTokenIdentity: empty,
        newApiToken: {
            findMany: async () => [
                {
                    id: 'one',
                    status: 'active',
                    user_id: 'user',
                    newapi_token_id: 10,
                    newapi_token_value: credential,
                    user: owner,
                },
            ],
        },
    } as unknown as Prisma.TransactionClient;
    const live: Inventory = {
        ...analyzeSettings('old', config(), config()),
        channels: [{ id: 2, name: 'new' }],
        routes: [{ name: 'new', model: 'm', enabled: true, channel: 2 }],
        tokens: [
            {
                id: 10,
                owner: 5,
                name: 'old',
                status: 1,
                unlimited: true,
                restricted: false,
                fingerprint: customerPricingKeyHash(credential),
            },
        ],
        deleted: [],
        accounts: [{ id: 3, name: 'old', role: 100, inherited: false }],
    };
    return { source, owner, live, plan: (c = choice) => buildPlan(db, 'first', c, live) };
}
beforeEach(() => {
    vi.stubEnv('NEWAPI_GROUP_SYNC_MODE', 'mirror');
    vi.stubEnv('PORTAL_JWT_SECRET', 'only for signing this test preview'.repeat(2));
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.resetAllMocks();
});
describe('empty mirror group deletion', () => {
    it('only drops exact group references and removes the discovery label last', () => {
        const input = config();
        const { changes } = analyzeSettings('old', input, input);
        expect(changes.map((c) => c.key)).toEqual([
            special,
            'AutoGroups',
            'TopupGroupRatio',
            'GroupGroupRatio',
            'GroupRatio',
            'UserUsableGroups',
        ]);
        expect(withoutGroup(special, input[special], 'old')).toEqual({ new: { '+:old1': 'keep', other: 'old' } });
        expect(withoutGroup('GroupGroupRatio', input.GroupGroupRatio, 'old')).toEqual({ new: { new: 3 } });
        expect(withoutGroup('AutoGroups', input.AutoGroups, 'old')).toEqual(['new']);
        expect(withoutGroup('UserUsableGroups', input.UserUsableGroups, 'old')).toEqual({ new: 'old' });
    });
    it('blocks missing, malformed, divergent or concurrently edited settings', async () => {
        const cfg = config();
        expect(() => analyzeSettings('old', cfg, { ...cfg, AutoGroups: undefined })).toThrow();
        expect(() => analyzeSettings('old', cfg, { ...cfg, 'group_ratio_setting.group_ratio': {} })).toThrow();
        expect(() => withoutGroup('TopupGroupRatio', { new: 'invalid' }, 'old')).toThrow();
        const { live } = fixture();
        const change = live.changes[0];
        live.values.set(change.key, {});
        await expect(applyOption('old', change, live)).rejects.toThrow();
        expect(remote.writeRetirementOption).not.toHaveBeenCalled();
    });
    it('binds confirmation to the actor, contents and ten-minute window', () => {
        vi.useFakeTimers();
        const token = issuePreview('snapshot', admin);
        expect(verifiedPreviewState(token, admin)).toBe('snapshot');
        expect(() => verifiedPreviewState(token, { ...admin, viaBreakGlass: false })).toThrow();
        expect(() => verifiedPreviewState(token + 'x', admin)).toThrow();
        vi.advanceTimersByTime(601000);
        expect(() => verifiedPreviewState(token, admin)).toThrow();
    });
    it('keeps secrets out of the plan and preview, requires a separate account destination', async () => {
        const f = fixture();
        const result = await f.plan();
        expect(result.impact).toMatchObject({
            models: 0,
            channels: 0,
            customerKeys: 1,
            customers: 1,
            accounts: 1,
            admins: 1,
            issues: [],
        });
        expect(JSON.stringify(result)).not.toContain(credential);
        expect(JSON.stringify(result)).not.toContain('private-pat');
        expect((await f.plan({ ...choice, accountId: null })).impact.issues.join()).toContain('账号接收');
    });
    it.each(['default', 'channel', 'model', 'foreign', 'owner', 'auto', 'unknown', 'fingerprint'])(
        'blocks %s before writing',
        async (problem) => {
            const f = fixture();
            if (problem === 'default') f.source.is_default = true;
            if (problem === 'channel') f.live.channels.push({ id: 2, name: 'old' });
            if (problem === 'model') f.live.routes.push({ name: 'old', model: 'disabled', enabled: false, channel: 4 });
            if (problem === 'foreign') f.owner.tenant_id = 'another tenant';
            if (problem === 'owner') f.live.tokens[0].owner = 77;
            if (problem === 'auto') f.live.accounts[0].inherited = true;
            if (problem === 'unknown') f.live.tokens[0].id = 77;
            if (problem === 'fingerprint') f.live.tokens[0].fingerprint = 'bad';
            expect((await f.plan()).impact.issues.length).toBeGreaterThan(0);
        },
    );
    it('requires an eligible migration target and preserves limited keys', async () => {
        const f = fixture();
        const migrate = { ...choice, mode: 'migrate' as const, targetId: 'next' };
        expect((await f.plan(migrate)).impact.issues).toEqual([]);
        f.live.tokens[0].unlimited = false;
        f.owner.allowed_tier_keys = ['other'];
        expect((await f.plan(migrate)).impact.issues).toHaveLength(2);
    });
    it('requires exact tombstone evidence and a committed delete intent after an interruption', async () => {
        const f = fixture();
        const { plan } = await f.plan();
        const [removed] = f.live.tokens.splice(0);
        expect(() => checkInventory({ ...plan, started: true }, f.live)).toThrow();
        f.live.deleted.push(removed);
        expect(() => checkInventory(plan, f.live)).toThrow();
        expect(() => checkInventory({ ...plan, started: true }, f.live)).not.toThrow();
        f.live.deleted[0].owner = 9;
        expect(() => checkInventory({ ...plan, started: true }, f.live)).toThrow();
    });
    it('reconciles a migrated key only at the recorded destination', async () => {
        const f = fixture();
        const { plan } = await f.plan({ ...choice, mode: 'migrate', targetId: 'next' });
        f.live.tokens[0].name = 'new';
        expect(() => checkInventory(plan, f.live)).toThrow();
        expect(() => checkInventory({ ...plan, started: true }, f.live)).not.toThrow();
        f.live.tokens[0].name = 'unknown';
        expect(() => checkInventory({ ...plan, started: true }, f.live)).toThrow();
    });
    it('does not submit quota, role or permissions and checks account data after a lost response', async () => {
        const f = fixture();
        const { plan } = await f.plan();
        const acct = {
            id: 3,
            role: 100,
            group: 'old',
            username: 'name',
            display_name: 'Admin',
            remark: 'keep',
            quota: 99,
            admin_permissions: {},
        };
        remote.getUser.mockResolvedValueOnce(acct).mockResolvedValue({ ...acct, group: 'new' });
        const begin = vi.fn();
        await processAccount(plan, plan.accounts[0], begin);
        expect(remote.updateUser).toHaveBeenCalledWith(
            { id: 3, group: 'new', username: 'name', display_name: 'Admin', remark: 'keep' },
            10000,
        );
        const resumed = { ...plan, started: true, proof: begin.mock.calls[0][0] };
        await processAccount(resumed, plan.accounts[0], begin);
        expect(remote.updateUser).toHaveBeenCalledTimes(1);
        remote.getUser.mockResolvedValue({ ...acct, group: 'new', remark: 'changed' });
        await expect(processAccount(resumed, plan.accounts[0], begin)).rejects.toThrow();
    });
});
