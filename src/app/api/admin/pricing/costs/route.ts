import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { pricingPublishErrorResponse } from '@/lib/admin/pricing-publish-lock';
import { costRuleBulkSchema, listCostRules, saveCostRules } from '@/lib/admin/pricing-cost-store';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store' };

function failure(error: unknown) {
    if (error instanceof z.ZodError)
        return NextResponse.json(
            { error: 'invalid_input', message: error.issues[0]?.message ?? '成本资料格式无效。' },
            { status: 400, headers },
        );
    const { body, status } = pricingPublishErrorResponse(error);
    return NextResponse.json(body, { status, headers });
}

export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    try {
        return NextResponse.json({ rules: await listCostRules(admin) }, { headers });
    } catch (error) {
        return failure(error);
    }
}

export async function POST(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    try {
        const { rules } = costRuleBulkSchema.parse(await request.json().catch(() => null));
        return NextResponse.json({ rules: await saveCostRules(rules, admin) }, { headers });
    } catch (error) {
        return failure(error);
    }
}
