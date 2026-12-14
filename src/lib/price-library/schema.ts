import { z } from 'zod';
import type { Cell, Rates } from './specs';

const slug = z.string().min(1).max(200);
const amount = z.number().finite().min(0).max(1e9);
const key = z
    .string()
    .min(1)
    .max(160)
    .regex(/^(token|video|component|cny_per_image|cny_per_second|cny_per_request):/);
const rates = z.record(key, amount).refine((o) => Object.keys(o).length <= 512);
const currency = z.enum(['USD', 'CNY']);
const metadata = z.object({
    context_length: z.number().int().positive().optional(),
    max_output_tokens: z.number().int().positive().optional(),
    capabilities: z
        .array(z.enum(['tools', 'reasoning', 'structured_output']))
        .max(3)
        .optional(),
    release_date: z
        .string()
        .regex(/^\d{4}-\d\d-\d\d$/)
        .optional(),
    input_modalities: z
        .array(z.enum(['text', 'image', 'audio', 'video', 'file']))
        .max(5)
        .optional(),
    output_modalities: z
        .array(z.enum(['text', 'image', 'audio', 'video', 'file']))
        .max(5)
        .optional(),
});
export const candidate = z.object({ slug, base: rates, dev: rates, metadata, unsupported: z.boolean() });
export type Candidate = z.infer<typeof candidate>;
export const editionContent = z
    .object({
        currency,
        rates,
        sources: z.record(key, z.enum(['both', 'base', 'dev', 'manual', 'estimate'])),
        metadata,
        reviewedAt: z.string().datetime(),
        fetchedAt: z.string().datetime().nullable(),
    })
    .refine((v) => Object.keys(v.rates).length > 0 && Object.keys(v.rates).every((k) => v.sources[k] != null));
export type Content = z.infer<typeof editionContent>;
export type Edition = { revision: number; active: boolean; content: Content; action: string; createdAt: string };
export type ReviewRow = {
    slug: string;
    vendor: string;
    groups: { label: string; multiplier?: number; cells: Cell[]; local?: Rates }[];
    specs: Cell[];
    existing: boolean;
    current: Edition | null;
    candidate: Candidate;
    status: 'full' | 'partial' | 'conflict' | 'missing' | 'local' | 'published';
    changed: boolean;
    batch: boolean;
    autoRates: Rates;
};
export type Overview = {
    version: number;
    automatic: boolean;
    autoPublish: boolean;
    usdCny: number | null;
    checkedAt: string | null;
    fetchedAt: string | null;
    error: string | null;
    rows: ReviewRow[];
};
const version = z.number().int().nonnegative();
export const command = z.discriminatedUnion('action', [
    z.object({ action: z.literal('refresh'), version }).strict(),
    z
        .object({
            action: z.literal('settings'),
            version,
            automatic: z.boolean(),
            autoPublish: z.boolean().optional(),
            usdCny: z
                .number()
                .min(0.00000001)
                .max(1000)
                .refine((v) => Number(v.toFixed(8)) === v)
                .nullable(),
        })
        .strict(),
    z.object({ action: z.literal('publish'), version, slug, currency, rates, confirmed: z.literal(true) }).strict(),
    z
        .object({
            action: z.literal('batch'),
            version,
            slugs: z.array(slug).min(1).max(100),
            confirmed: z.literal(true),
        })
        .strict(),
    z
        .object({
            action: z.literal('restore'),
            version,
            slug,
            revision: z.number().int().positive(),
            confirmed: z.literal(true),
        })
        .strict(),
    z.object({ action: z.literal('withdraw'), version, slug, confirmed: z.literal(true) }).strict(),
]);
export type Command = z.infer<typeof command>;
