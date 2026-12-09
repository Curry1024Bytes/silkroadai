import type { NextRequest } from 'next/server';
import { handleNodeControl } from '@/lib/toonflow/node-control';

export const runtime = 'nodejs';

export async function POST(request: NextRequest, context: { params: Promise<{ nodeId: string }> }) {
    return handleNodeControl(request, (await context.params).nodeId, 'complete');
}
