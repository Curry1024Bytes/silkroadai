import 'server-only';

import { prisma } from '@/lib/db';
import { getToonflowConfig, identifyWorkspace, trustedGatewayHost } from './access';

export async function resolveGatewayWorkspace(headers: Headers) {
    const config = getToonflowConfig();
    if (!config) return null;
    if (!config.selfService) {
        const userId = identifyWorkspace(headers, config);
        return userId ? { userId, workspace: null } : null;
    }
    const host = trustedGatewayHost(headers, config);
    if (!host || host === config.baseDomain) return null;
    const workspace = await getRoutableWorkspace(host);
    return workspace ? { userId: workspace.user_id, workspace } : null;
}

export async function getRoutableWorkspace(host: string) {
    const config = getToonflowConfig();
    if (!config?.selfService) return null;
    const workspace = await prisma.toonflowWorkspace.findUnique({ where: { host }, include: { node: true } });
    const policy = await prisma.toonflowResourcePolicy.findUnique({ where: { id: 'global' } });
    if (!workspace || workspace.state !== 'ready' || !workspace.node || !policy?.enabled) return null;
    if (
        (workspace.shared_revision != null) !== Boolean(workspace.node.shared_runtime) ||
        !['active', 'draining'].includes(workspace.node.state) ||
        !workspace.node.heartbeat_at ||
        Date.now() - workspace.node.heartbeat_at.getTime() > policy.heartbeat_timeout_seconds * 1000
    )
        return null;
    if (
        !/^(?:w[a-f0-9]{32}|t[a-f0-9]{40})$/.test(workspace.instance_key) ||
        workspace.host !== `studio-${workspace.instance_key}.${config.baseDomain.slice('studio.'.length)}`
    )
        return null;
    const origin = URL.parse(workspace.node.private_origin);
    if (
        !origin ||
        origin.protocol !== 'https:' ||
        origin.origin !== workspace.node.private_origin ||
        !/^[a-z0-9.-]+$/.test(origin.hostname)
    )
        return null;
    const approvedOrigins = (process.env.TOONFLOW_WORKER_DATA_ORIGINS ?? '').split(',').map((value) => value.trim());
    if (!approvedOrigins.includes(origin.origin)) return null;
    return workspace;
}
