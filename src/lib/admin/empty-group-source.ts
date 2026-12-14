import 'server-only';
import { Pool } from 'pg';
import { createHash } from 'node:crypto';
import { getRetirementOptions, writeRetirementOption } from '@/lib/newapi/client';
import { ChannelGroupRetirementError } from './channel-group-retirement';
import { canonicalSync } from './newapi-sync-plan';

export function ensure(ok: unknown, message = '配置或关联项已变化，请重新核对。'): asserts ok {
    if (!ok) throw new ChannelGroupRetirementError('group_retirement_blocked', message);
}
export const digest = (input: unknown) =>
    createHash('sha256')
        .update(canonicalSync(JSON.parse(JSON.stringify(input))))
        .digest('hex');
const special = 'group_ratio_setting.group_special_usable_group';
const options = [
    special,
    'AutoGroups',
    'TopupGroupRatio',
    'GroupGroupRatio',
    'GroupRatio',
    // The mirror discovers names from both keys. Remove the label last.
    'UserUsableGroups',
] as const;
export type Option = (typeof options)[number];
export type Change = { key: Option; before: string; after: string };
type JsonMap = Record<string, unknown>;
function dict(x: unknown): JsonMap {
    ensure(x && typeof x === 'object' && !Array.isArray(x), '分组设置格式异常，已停止。');
    return x as JsonMap;
}
function decoded(x: unknown): unknown {
    return typeof x === 'string' ? JSON.parse(x) : x;
}
export function withoutGroup(key: Option, raw: unknown, group: string) {
    if (key === 'AutoGroups') {
        ensure(Array.isArray(raw) && raw.every((x) => typeof x === 'string'));
        return raw.filter((x) => x !== group);
    }
    const values = dict(raw);
    const nested = key === special || key === 'GroupGroupRatio';
    const valueType = key === 'UserUsableGroups' || key === special ? 'string' : 'number';
    function drop(map: JsonMap) {
        ensure(
            Object.values(map).every(
                (v) => typeof v === valueType && (typeof v !== 'number' || (Number.isFinite(v) && v >= 0)),
            ),
        );
        return Object.fromEntries(
            Object.entries(map).filter(
                ([k]) => k !== group && (key !== special || (k !== `+:${group}` && k !== `-:${group}`)),
            ),
        );
    }
    return nested
        ? Object.fromEntries(
              Object.entries(values)
                  .filter(([k]) => k !== group)
                  .map(([k, v]) => [k, drop(dict(v))]),
          )
        : drop(values);
}
export function analyzeSettings(group: string, api: JsonMap, db: JsonMap) {
    const changes: Change[] = [];
    const values = new Map<Option, unknown>();
    for (const key of options) {
        const original = decoded(api[key]);
        ensure(
            original != null && Object.hasOwn(db, key) && digest(original) === digest(decoded(db[key])),
            `${key} 运行值与持久化值不一致，暂不能删除。`,
        );
        if (key === 'GroupRatio' || key === 'GroupGroupRatio') {
            const alias =
                key === 'GroupRatio' ? 'group_ratio_setting.group_ratio' : 'group_ratio_setting.group_group_ratio';
            ensure(
                [api, db].every((m) => m[alias] != null && digest(decoded(m[alias])) === digest(original)),
                `${key} 的两份配置不一致。`,
            );
        }
        const next = withoutGroup(key, original, group);
        values.set(key, original);
        if (digest(original) !== digest(next)) changes.push({ key, before: digest(original), after: digest(next) });
    }
    return { values, changes, ratios: dict(values.get('GroupRatio')), labels: dict(values.get('UserUsableGroups')) };
}
let pool: Pool | undefined;
export async function inventory(group: string, ids: number[] = [], owners: number[] = []) {
    const connectionString = process.env.NEWAPI_MARGIN_DATABASE_URL;
    ensure(connectionString, '未配置 new-api 分组只读核验连接。');
    pool ??= new Pool({
        connectionString,
        max: 2,
        statement_timeout: 8000,
        connectionTimeoutMillis: 5000,
        options: '-c default_transaction_read_only=on',
    });
    const api = await getRetirementOptions();
    const client = await pool.connect();
    try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const tokens = (
            await client.query<{
                id: number;
                owner: number;
                name: string;
                status: number;
                unlimited: boolean;
                fingerprint: string;
                restricted: boolean;
            }>(
                `SELECT id::int,user_id::int AS owner,group_name AS name,status::int,unlimited_quota AS unlimited, fingerprint,
                (model_limits_enabled OR cross_group_retry OR (expired_time <> -1 AND expired_time <= extract(epoch FROM now()))) IS NOT FALSE AS restricted
                FROM portal_retirement.tokens WHERE NOT deleted AND (group_name=$1::text OR id=ANY($2::bigint[]) OR automatic ? $1::text) ORDER BY id`,
                [group, ids],
            )
        ).rows;
        const deleted = (
            await client.query<{ id: number; owner: number; name: string; fingerprint: string }>(
                `SELECT id::int, user_id::int AS owner, group_name AS name, fingerprint FROM portal_retirement.tokens
                 WHERE deleted AND id=ANY($1::bigint[])`,
                [ids],
            )
        ).rows;
        const accounts = (
            await client.query<{ id: number; role: number; name: string; inherited: boolean }>(
                `SELECT a.id::int,a.role::int,a.group_name AS name,EXISTS(SELECT 1 FROM portal_retirement.tokens t WHERE NOT t.deleted AND t.user_id=a.id AND coalesce(t.group_name,'') IN ('','auto')) AS inherited FROM portal_retirement.accounts a WHERE a.group_name=$1 OR a.id=ANY($2::bigint[]) ORDER BY a.id`,
                [group, owners],
            )
        ).rows;
        const channels = (
            await client.query<{ id: number; name: string }>(
                'SELECT id::int,group_name AS name FROM portal_retirement.channels ORDER BY id,group_name',
            )
        ).rows;
        const routes = (
            await client.query<{ name: string; model: string; enabled: boolean; channel: number }>(
                'SELECT group_name AS name,model,enabled,channel_id::int AS channel FROM portal_retirement.routes ORDER BY group_name,model,channel_id',
            )
        ).rows;
        const settings = (
            await client.query<{ key: string; value: string }>('SELECT key,value FROM portal_retirement.settings')
        ).rows;
        await client.query('COMMIT');
        const config = analyzeSettings(group, api, Object.fromEntries(settings.map((r) => [r.key, r.value])));
        return { tokens, deleted, accounts, channels, routes, ...config };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}
export type Inventory = Awaited<ReturnType<typeof inventory>>;
export async function applyOption(group: string, change: Change, current: Inventory) {
    const value = current.values.get(change.key);
    if (digest(value) === change.after) return;
    ensure(digest(value) === change.before, '分组配置已被其他操作修改，已停止写入。');
    const next = withoutGroup(change.key, value, group);
    ensure(digest(next) === change.after);
    await writeRetirementOption(change.key, JSON.stringify(next));
}
