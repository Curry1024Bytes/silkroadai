import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { getPartnerProgramSettings, REFERRAL_SETTING, WHITE_LABEL_SETTING } from '@/lib/partner-programs';
import { setSystemConfigs } from '@/lib/system-config';

const updateSchema = z
    .strictObject({
        whiteLabelEnabled: z.boolean().optional(),
        referralEnabled: z.boolean().optional(),
    })
    .refine(
        ({ whiteLabelEnabled, referralEnabled }) => whiteLabelEnabled !== undefined || referralEnabled !== undefined,
    );

export async function GET(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    return NextResponse.json(await getPartnerProgramSettings());
}

export async function PUT(request: NextRequest) {
    const fetchSite = request.headers.get('sec-fetch-site');
    const origin = request.headers.get('origin');
    const host = request.headers.get('host') ?? request.nextUrl.host;
    if (
        (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') ||
        (origin && (!URL.canParse(origin) || new URL(origin).host !== host))
    ) {
        return unauthorizedResponse(request);
    }
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);

    const parsed = updateSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: '无效的代理模式设置' }, { status: 400 });

    const { whiteLabelEnabled, referralEnabled } = parsed.data;
    const configs = [];
    if (whiteLabelEnabled !== undefined) {
        configs.push({
            key: WHITE_LABEL_SETTING,
            value: String(whiteLabelEnabled),
            group: 'partner',
            label: '白标代理开通',
        });
    }
    if (referralEnabled !== undefined) {
        configs.push({ key: REFERRAL_SETTING, value: String(referralEnabled), group: 'partner', label: '邀请赚佣金' });
    }
    await setSystemConfigs(configs);
    return NextResponse.json(await getPartnerProgramSettings());
}
