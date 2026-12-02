import 'server-only';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { setSystemConfig } from '@/lib/system-config';

const CONFIG_KEY = 'MODEL_QUALITY_MONITOR_SETTINGS';
const OWNER_KEY = 'MODEL_QUALITY_MONITOR_USER_ID';
const PUBLIC_VISIBILITY_KEY = 'MODEL_QUALITY_PUBLIC_VISIBLE';
export const monitorSettingsSchema = z.object({ enabled: z.boolean(), accountId: z.uuid().nullable() });
type MonitorSettings = z.infer<typeof monitorSettingsSchema>;

export async function readQualityMonitorSettings(): Promise<MonitorSettings> {
    // Read directly so a pause applies across processes without waiting on the config cache.
    const row = await prisma.systemConfig.findUnique({ where: { key: CONFIG_KEY }, select: { value: true } });
    if (row) {
        try {
            const parsed = monitorSettingsSchema.safeParse(JSON.parse(row.value));
            if (parsed.success) return parsed.data;
        } catch {
            // A malformed saved setting must leave execution paused.
        }
        return { enabled: false, accountId: null };
    }
    return { enabled: process.env.MODEL_QUALITY_ENABLED === 'true', accountId: await readQualityMonitorOwnerId() };
}

export async function readQualityMonitorOwnerId(): Promise<string | null> {
    const row = await prisma.systemConfig.findUnique({ where: { key: OWNER_KEY }, select: { value: true } });
    const account = z.uuid().safeParse(row?.value ?? process.env[OWNER_KEY]);
    return account.success ? account.data : null;
}

export function saveQualityMonitorSettings(settings: MonitorSettings): Promise<void> {
    return setSystemConfig(CONFIG_KEY, JSON.stringify(settings), 'model-quality');
}

export async function readQualityBoardVisibility(): Promise<boolean> {
    try {
        // Avoid the process-local cache so a visibility change applies across all instances.
        const row = await prisma.systemConfig.findUnique({
            where: { key: PUBLIC_VISIBILITY_KEY },
            select: { value: true },
        });
        return row === null || row.value === 'true';
    } catch {
        console.warn('[model-quality] could not read board visibility');
        return false;
    }
}

export function saveQualityBoardVisibility(visible: boolean): Promise<void> {
    return setSystemConfig(PUBLIC_VISIBILITY_KEY, String(visible), 'model-quality');
}

export function qualitySchedulersAvailable(): boolean {
    return process.env.PORTAL_SCHEDULERS !== 'off' && process.env.PORTAL_FLAVOR !== 'seedance-enterprise';
}

export function qualityWorkerEnabled(settings: MonitorSettings): boolean {
    return qualitySchedulersAvailable() && settings.enabled && settings.accountId !== null;
}
