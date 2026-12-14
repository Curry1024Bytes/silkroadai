import { type NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { handleManagedModelsForUser } from '@/lib/toonflow/managed-models';
import {
    authenticateWorkerNode,
    beginWorkspaceActivity,
    endWorkspaceActivity,
} from '@/lib/toonflow/workspace-scheduler';
import { getToonflowConfig } from '@/lib/toonflow/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ nodeId: string; instanceKey: string; path: string[] }> };
const denied = (status: number) =>
    NextResponse.json(
        { error: { message: '模型服务暂不可用。' } },
        { status, headers: { 'Cache-Control': 'no-store' } },
    );

async function handle(request: NextRequest, context: Context) {
    if (!getToonflowConfig()?.selfService) return denied(404);
    const { nodeId, instanceKey, path } = await context.params;
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!bearer || !/^[utw][a-f0-9]{32,40}$/.test(instanceKey)) return denied(401);
    const node = await authenticateWorkerNode(nodeId, bearer);
    if (!node) return denied(401);
    const workspace = await prisma.toonflowWorkspace.findUnique({ where: { instance_key: instanceKey } });
    if (!workspace || workspace.node_id !== node.id || workspace.state !== 'ready') return denied(403);
    if ((workspace.shared_revision != null) !== Boolean(node.shared_runtime)) return denied(403);
    if (node.shared_runtime) {
        return handleManagedModelsForUser(request, path, workspace.user_id, workspace.tenant_id, workspace.id);
    }
    const activity = await beginWorkspaceActivity(workspace.tenant_id, workspace.user_id);
    if (!activity) return denied(503);
    try {
        return await handleManagedModelsForUser(request, path, workspace.user_id, workspace.tenant_id, workspace.id);
    } finally {
        await endWorkspaceActivity(activity);
    }
}
export const GET = handle;
export const POST = handle;
