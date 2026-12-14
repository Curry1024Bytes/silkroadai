import { type NextRequest, NextResponse } from 'next/server';
import { STUDIO_COOKIE } from '@/lib/toonflow/access';
import { authenticateStudioSession } from '@/lib/toonflow/grants';
import { resolveGatewayWorkspace } from '@/lib/toonflow/workspace-access';
import { touchWorkspace } from '@/lib/toonflow/workspace-scheduler';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
    const headers = { 'Cache-Control': 'no-store' };
    const binding = await resolveGatewayWorkspace(request.headers);
    if (!binding) return new NextResponse(null, { status: 403, headers });
    const session = request.cookies.get(STUDIO_COOKIE)?.value;
    const account = session && (await authenticateStudioSession(binding.userId, session));
    if (!account) return new NextResponse(null, { status: 401, headers });
    const workspace = binding.workspace;
    if (workspace) {
        if (workspace.tenant_id !== account.tenant.id) return new NextResponse(null, { status: 403, headers });
        if (workspace.shared_revision == null) await touchWorkspace(workspace.tenant_id, workspace.user_id);
        return new NextResponse(null, {
            status: 204,
            headers: {
                ...headers,
                'X-Toonflow-Node-Origin': workspace.node!.private_origin,
                'X-Toonflow-Node-Tls-Name': new URL(workspace.node!.private_origin).hostname,
                'X-Toonflow-Workspace-Key': workspace.instance_key,
            },
        });
    }
    return new NextResponse(null, { status: 204, headers });
}
