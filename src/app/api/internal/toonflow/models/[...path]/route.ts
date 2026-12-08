import type { NextRequest } from 'next/server';
import { handleManagedModels } from '@/lib/toonflow/managed-models';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ path: string[] }> };
async function handle(req: NextRequest, context: RouteContext) {
    return handleManagedModels(req, (await context.params).path);
}

export const GET = handle;
export const POST = handle;
