import { z } from 'zod';
import type { TieredPricingDetails } from '@/lib/admin/pricing-publish-types';

const rate = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
const boundary = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable();
const scheduledDiscountWindow = z
    .object({
        start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
        end: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
        timezone: z.literal('Asia/Shanghai'),
        multiplier: rate.max(1),
        weekdays: z.array(z.number().int().min(1).max(7)).max(7).optional(),
        priority: z.number().int().finite().optional(),
    })
    .strict()
    .refine((value) => value.start !== value.end);
const scheduledDiscount = z
    .object({
        start: z
            .string()
            .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
            .optional(),
        end: z
            .string()
            .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
            .optional(),
        timezone: z.literal('Asia/Shanghai').optional(),
        multiplier: rate.max(1).optional(),
        windows: z.array(scheduledDiscountWindow).min(1).max(64).optional(),
    })
    .strict()
    .superRefine((value, context) => {
        const legacy = value.start !== undefined || value.end !== undefined || value.multiplier !== undefined;
        if (legacy && (value.start === undefined || value.end === undefined || value.multiplier === undefined))
            context.addIssue({ code: 'custom', message: 'Incomplete legacy discount window' });
        if (legacy && value.timezone === undefined)
            context.addIssue({ code: 'custom', message: 'Legacy discount timezone is required' });
        if (!legacy && !value.windows?.length)
            context.addIssue({ code: 'custom', message: 'Discount windows are required' });
    });
const requestMultiplier = z
    .object({
        source: z.literal('param'),
        path: z.string().min(1).max(64),
        equals: z.string().min(1).max(64),
        multiplier: rate,
    })
    .strict();
const detailsSchema = z
    .object({
        version: z.literal(1),
        mode: z.literal('tiered_token'),
        unit: z.literal('cny_per_million_tokens'),
        semantics: z.literal('whole_request'),
        tiers: z
            .array(
                z
                    .object({
                        name: z.string().min(1).max(64),
                        min_input_tokens: boundary,
                        max_input_tokens: boundary,
                        min_inclusive: z.boolean(),
                        max_inclusive: z.boolean(),
                        rates: z
                            .object({
                                input: rate,
                                output: rate,
                                cache_read: rate.nullable(),
                                cache_write: rate.nullable(),
                                cache_write_1h: rate.nullable(),
                                cache_write_12h: rate.nullable().optional(),
                                audio_input: rate.nullable().optional(),
                            })
                            .strict(),
                    })
                    .strict(),
            )
            .min(1)
            .max(32),
        request_multipliers: z.array(requestMultiplier).max(16).optional(),
        scheduled_discount: scheduledDiscount.optional(),
    })
    .strict()
    .superRefine((value, context) => {
        const invalid = () => context.addIssue({ code: 'custom', message: 'Invalid tiered pricing intervals' });
        const names = new Set<string>();
        for (const [index, tier] of value.tiers.entries()) {
            if (names.has(tier.name)) invalid();
            names.add(tier.name);
            if (
                (index === 0) !== (tier.min_input_tokens === null) ||
                (index === value.tiers.length - 1) !== (tier.max_input_tokens === null)
            )
                invalid();
            if (
                (tier.min_input_tokens === null && tier.min_inclusive) ||
                (tier.max_input_tokens === null && tier.max_inclusive)
            )
                invalid();
            if (tier.min_input_tokens !== null && tier.max_input_tokens !== null) {
                const first = tier.min_input_tokens + (tier.min_inclusive ? 0 : 1);
                const last = tier.max_input_tokens - (tier.max_inclusive ? 0 : 1);
                if (first > last) invalid();
            }
            if (index > 0) {
                const prior = value.tiers[index - 1];
                if (tier.min_input_tokens !== prior.max_input_tokens || tier.min_inclusive === prior.max_inclusive)
                    invalid();
                for (const key of [
                    'cache_read',
                    'cache_write',
                    'cache_write_1h',
                    'cache_write_12h',
                    'audio_input',
                ] as const)
                    if ((tier.rates[key] == null) !== (value.tiers[0].rates[key] == null)) invalid();
            }
        }
        if (value.request_multipliers) {
            const keys = value.request_multipliers.map(
                (item) => `${item.source}\u0000${item.path}\u0000${item.equals}`,
            );
            if (new Set(keys).size !== keys.length) invalid();
        }
    });

/** Absence is a legacy scalar price; malformed non-null metadata must fail closed. */
export function parseTieredPricingDetails(raw: unknown): TieredPricingDetails | null {
    if (raw === null || raw === undefined) return null;
    // Skip non-tiered_token modes (media, video_token, etc.) - they're handled by parseCatalogBillingDetails
    if (typeof raw === 'object' && 'mode' in raw && raw.mode !== 'tiered_token') return null;
    const parsed = detailsSchema.safeParse(raw);
    if (!parsed.success) {
        const rawJson = JSON.stringify(raw);
        const errorJson = JSON.stringify(parsed.error.format(), null, 2);
        process.stderr.write(`[parseTieredPricingDetails] VALIDATION FAILED\n`);
        process.stderr.write(`Data: ${rawJson.slice(0, 500)}${rawJson.length > 500 ? '...(truncated)' : ''}\n`);
        process.stderr.write(`Zod errors: ${errorJson}\n`);
        console.error('[parseTieredPricingDetails] Validation failed for data:', JSON.stringify(raw));
        console.error('[parseTieredPricingDetails] Zod errors:', JSON.stringify(parsed.error.format(), null, 2));
        throw new Error(`Invalid tiered pricing details: ${parsed.error.issues[0]?.message || 'unknown error'}`);
    }
    return parsed.data;
}

/** A verified, unbounded rate applies at every input length. Keep legacy metadata readable. */
export function isUniformPricingDetails(details: TieredPricingDetails): boolean {
    return (
        details.tiers.length === 1 &&
        details.tiers[0].min_input_tokens === null &&
        details.tiers[0].max_input_tokens === null
    );
}

/** Apply a customer's effective/public multiplier to every tier and cache rate. */
export function scaleTieredPricingDetails(
    details: TieredPricingDetails,
    multiplierScale: number,
): TieredPricingDetails {
    const result = parseTieredPricingDetails(details)!;
    for (const tier of result.tiers) {
        for (const key of [
            'input',
            'output',
            'cache_read',
            'cache_write',
            'cache_write_1h',
            'cache_write_12h',
            'audio_input',
        ] as const) {
            const value = tier.rates[key];
            if (value == null) continue;
            tier.rates[key] = scalePricingAmount(value, multiplierScale);
        }
    }
    return result;
}

/** Shared by scalar and tiered customer quotes so a dedicated ratio replaces the public ratio. */
export function scalePricingAmount(value: number, multiplierScale: number): number {
    if (!Number.isFinite(multiplierScale) || multiplierScale < 0) throw new Error('Invalid pricing multiplier');
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid pricing amount');
    const scaled = Number((value * multiplierScale).toFixed(12));
    if (
        !Number.isFinite(scaled) ||
        scaled > Number.MAX_SAFE_INTEGER ||
        (value > 0 && multiplierScale > 0 && scaled === 0)
    )
        throw new Error('Unrepresentable pricing multiplier');
    return scaled;
}

/** Exact persisted cache quotes can require more than the legacy four decimals. */
export function formatTieredPrice(value: number): string {
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid pricing amount');
    const rounded = Number(value.toFixed(12));
    if (value > 0 && rounded === 0) throw new Error('Unrepresentable pricing amount');
    return value.toFixed(12).replace(/\.?0+$/, '');
}

export function tieredPricingConditionLabel(tier: TieredPricingDetails['tiers'][number], en = false): string {
    const number = (value: number) => value.toLocaleString(en ? 'en-US' : 'zh-CN');
    const input = en ? 'Full input tokens' : '完整输入 token';
    if (tier.min_input_tokens === null && tier.max_input_tokens === null)
        return en ? 'Any input length' : '不限输入长度';
    if (tier.min_input_tokens === null)
        return `${input} ${tier.max_inclusive ? '≤' : '<'} ${number(tier.max_input_tokens!)}`;
    if (tier.max_input_tokens === null)
        return `${input} ${tier.min_inclusive ? '≥' : '>'} ${number(tier.min_input_tokens)}`;
    return `${number(tier.min_input_tokens)} ${tier.min_inclusive ? '≤' : '<'} ${input} ${tier.max_inclusive ? '≤' : '<'} ${number(tier.max_input_tokens)}`;
}
