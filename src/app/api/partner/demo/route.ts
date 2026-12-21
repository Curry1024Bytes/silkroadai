import type { NextRequest } from 'next/server';
import { changeDemo, demoOwner, demoResponse, demoWriteAllowed, manualAction, readDemo } from '@/lib/partner/demo';

export async function GET(request: NextRequest) {
    const owner = await demoOwner(request);
    return demoResponse(owner && (await readDemo(owner.tenantId, owner.userId)));
}

export async function POST(request: NextRequest) {
    if (!demoWriteAllowed(request)) return demoResponse(null);
    const owner = await demoOwner(request);
    if (!owner) return demoResponse(null);
    const parsed = manualAction.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return demoResponse({ error: 'invalid_input', status: 400 });
    return demoResponse(await changeDemo(owner.tenantId, { owner, input: parsed.data }));
}
