import type { NextRequest } from 'next/server';
import { demoOwner, demoResponse, readDemo } from '@/lib/partner/demo';

export async function GET(request: NextRequest) {
    const owner = await demoOwner(request);
    return demoResponse(owner && (await readDemo(owner.tenantId, owner.userId)));
}
