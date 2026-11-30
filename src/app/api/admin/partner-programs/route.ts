import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import {
    getPartnerProgramSettings,
    GPU_MENU_SETTING,
    REFERRAL_MENU_SETTING,
    REFERRAL_SETTING,
    WHITE_LABEL_SETTING,
} from '@/lib/partner-programs';
import { setSystemConfigs } from '@/lib/system-config';

const settings = {
    whiteLabelEnabled: { key: WHITE_LABEL_SETTING, label: '白标代理开通' },
    referralEnabled: { key: REFERRAL_SETTING, label: '邀请赚佣金' },
    referralMenuVisible: { key: REFERRAL_MENU_SETTING, label: '邀请赚佣金菜单' },
    gpuMenuVisible: { key: GPU_MENU_SETTING, label: 'GPU 租赁菜单' },
} as const;
const fields = Object.keys(settings) as (keyof typeof settings)[];

const updateSchema = z
    .strictObject({
        whiteLabelEnabled: z.boolean().optional(),
        referralEnabled: z.boolean().optional(),
        referralMenuVisible: z.boolean().optional(),
        gpuMenuVisible: z.boolean().optional(),
    })
    .refine((update) => fields.some((field) => update[field] !== undefined));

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

    await setSystemConfigs(
        fields
            .filter((field) => parsed.data[field] !== undefined)
            .map((field) => ({ ...settings[field], value: String(parsed.data[field]), group: 'partner' })),
    );
    return NextResponse.json(await getPartnerProgramSettings());
}
