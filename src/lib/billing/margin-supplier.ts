import 'server-only';
import { setTimeout as pause } from 'node:timers/promises';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { ReviewCandidate } from './actual-margin';
import { taskModelMatches } from './margin-estimate';

export type Supplier = 'kemei' | 'aigas';
export interface SupplierInvoice {
    supplierRef: string;
    amount: string;
}

export function supplierConfigured(supplier: Supplier) {
    if (supplier === 'kemei') return !!process.env.MARGIN_KEMEI_LOG_TOKEN;
    return !!process.env.MARGIN_AIGAS_LOG_TOKEN && /^[1-9]\d*$/.test(process.env.MARGIN_AIGAS_USER_ID ?? '');
}

const amount = z
    .union([z.number(), z.string()])
    .transform(String)
    .pipe(z.string().regex(/^\d{1,12}(?:\.\d{1,8})?$/));
const kemeiLine = z.object({
    log_id: z.string().regex(/^[A-Za-z0-9_-]{1,192}$/),
    model: z.string(),
    status_code: z.literal(200),
    is_completed: z.literal(1),
    has_video: z.union([z.literal(0), z.literal(1)]),
    completion_tokens: z.number().int().positive(),
    cost: amount,
});
const kemeiBill = z.object({
    total: z.literal(1),
    data: z.tuple([kemeiLine.extend({ pre_deduct_gift: z.literal(0), task_id: z.string().optional() })]),
    total_system_cost: amount,
    total_gift_cost: z.literal(0),
});
const kemeiTask = z.object({
    total: z.literal(1),
    data: z.tuple([kemeiLine.extend({ task_id: z.string() })]),
});

// GET /v1/logs may omit task_id. Cross-check the corresponding task log before accepting a debit.
export function matchKemei(candidate: ReviewCandidate, bill: unknown, taskLog: unknown): SupplierInvoice | null {
    const invoice = kemeiBill.safeParse(bill).data;
    const record = kemeiTask.safeParse(taskLog).data;
    if (!invoice || !record) return null;
    const line = invoice.data[0];
    const linked = record.data[0];
    const { task, charge } = candidate;
    const cost = new Prisma.Decimal(line.cost);
    if (
        task.supplier !== 'kemei' ||
        task.status !== 'SUCCESS' ||
        !task.upstream_task_id ||
        task.upstream_task_id !== linked.task_id ||
        (line.task_id !== undefined && line.task_id !== linked.task_id) ||
        linked.log_id !== line.log_id ||
        linked.model !== line.model ||
        linked.has_video !== line.has_video ||
        !taskModelMatches(task, charge.model) ||
        task.upstream_model !== line.model ||
        !task.resolution ||
        (task.final_resolution && task.final_resolution.toLowerCase() !== task.resolution.toLowerCase()) ||
        task.video_input !== (line.has_video ? 'video' : 'none') ||
        linked.completion_tokens !== line.completion_tokens ||
        line.completion_tokens !== Number(task.final_tokens) ||
        !cost.equals(linked.cost) ||
        !cost.equals(invoice.total_system_cost)
    )
        return null;
    return { supplierRef: 'kemei:' + line.log_id, amount: cost.toFixed() };
}

const aigasBill = z.object({
    success: z.literal(true),
    data: z.object({
        total: z.literal(1),
        items: z.tuple([
            z.object({
                task_id: z.string().regex(/^[A-Za-z0-9_-]{1,192}$/),
                user_id: z.number().int().positive(),
                status: z.literal('SUCCESS'),
                finish_time: z.number().int().positive(),
                quota: z.number().int().nonnegative(),
                properties: z.object({ origin_model_name: z.string().min(1) }),
                data: z
                    .object({
                        seconds: z.coerce.number().int().positive().optional(),
                        duration: z.coerce.number().int().positive().optional(),
                    })
                    .nullish(),
            }),
        ]),
    }),
});

export function matchAigas({ task, charge }: ReviewCandidate, data: unknown, account: string): SupplierInvoice | null {
    const item = aigasBill.safeParse(data).data?.data.items[0];
    if (
        !item ||
        task.supplier !== 'aigas' ||
        task.status !== 'SUCCESS' ||
        !Number(task.submit_time) ||
        !Number(task.finish_time) ||
        String(item.user_id) !== account ||
        item.task_id !== task.upstream_task_id ||
        !taskModelMatches(task, charge.model) ||
        item.properties.origin_model_name !== task.upstream_model ||
        (task.seconds != null &&
            item.data?.seconds != null &&
            item.data.seconds !== Number(task.final_seconds ?? task.seconds)) ||
        (task.seconds != null &&
            item.data?.duration != null &&
            item.data.duration !== Number(task.final_seconds ?? task.seconds)) ||
        item.finish_time < Number(task.submit_time) - 300 ||
        item.finish_time > Number(task.finish_time) + 300
    )
        return null;
    return { supplierRef: 'aigas:' + item.task_id, amount: new Prisma.Decimal(item.quota).div(500_000).toFixed() };
}

export class SupplierUnavailable extends Error {}

async function readJson(url: URL, headers: Record<string, string>) {
    const response = await fetch(url, {
        headers,
        method: 'GET',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
    });
    if ([401, 403, 429].includes(response.status)) throw new SupplierUnavailable();
    if (!response.ok) throw new Error('supplier_unavailable');
    return (await response.json()) as unknown;
}

export function supplierReader() {
    let checkedUnits = false;
    let nextKemeiRequest = 0;
    const readKemei = async (url: URL) => {
        const delay = nextKemeiRequest - Date.now();
        if (delay > 0) await pause(delay);
        nextKemeiRequest = Date.now() + 2100;
        return readJson(url, { Authorization: 'Bearer ' + process.env.MARGIN_KEMEI_LOG_TOKEN });
    };
    return async (supplier: Supplier, candidate: ReviewCandidate) => {
        if (supplier !== candidate.task.supplier) return null;
        if (!supplierConfigured(supplier)) throw new Error('supplier_not_configured');
        const id = candidate.task.upstream_task_id;
        if (!id || !/^[A-Za-z0-9_-]{1,192}$/.test(id)) return null;
        if (supplier === 'kemei') {
            const logs = new URL('https://token.xinhankr.com/v1/logs');
            logs.searchParams.set('task_id', id);
            const bill = await readKemei(logs);
            if (!kemeiBill.safeParse(bill).success) return null;
            logs.pathname = '/v1/task_logs';
            return matchKemei(candidate, bill, await readKemei(logs));
        }
        if (!checkedUnits) {
            const units = await readJson(new URL('https://www.aigasapi.com/api/status'), {});
            z.object({
                data: z.object({
                    quota_per_unit: z.literal(500000),
                    quota_display_type: z.literal('CNY'),
                    usd_exchange_rate: z.literal(1),
                }),
            }).parse(units);
            checkedUnits = true;
        }
        const url = new URL('https://www.aigasapi.com/api/task/self');
        url.searchParams.set('task_id', id);
        const account = process.env.MARGIN_AIGAS_USER_ID!;
        const bill = await readJson(url, {
            Authorization: 'Bearer ' + process.env.MARGIN_AIGAS_LOG_TOKEN,
            'New-Api-User': account,
        });
        return matchAigas(candidate, bill, account);
    };
}
