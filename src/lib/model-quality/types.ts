import { z } from 'zod';

export type QualityProtocol = 'responses' | 'messages';
export type QualityCheckKind = 'reasoning' | 'animation' | 'tool';
export type QualityState = 'queued' | 'running' | 'passed' | 'anomaly' | 'incomplete' | 'skipped';

export const QUALITY_INTERVAL_MINUTES = [30, 60, 120, 240, 360, 720, 1440] as const;
export const DEFAULT_QUALITY_INTERVAL_MINUTES = 60;
export const qualityIntervalSchema = z.literal(QUALITY_INTERVAL_MINUTES);

export const QUALITY_WINDOW_MS = DEFAULT_QUALITY_INTERVAL_MINUTES * 60_000;
export const QUALITY_HISTORY_MS = 24 * QUALITY_WINDOW_MS;

export function qualityWindow(now = new Date(), intervalMinutes = DEFAULT_QUALITY_INTERVAL_MINUTES): Date {
    const intervalMs = intervalMinutes * 60_000;
    const beijingOffsetMs = 8 * 60 * 60_000;
    return new Date(Math.floor((now.getTime() + beijingOffsetMs) / intervalMs) * intervalMs - beijingOffsetMs);
}

export function qualityCheckKinds(protocol: QualityProtocol): QualityCheckKind[] {
    return ['reasoning', protocol === 'messages' ? 'tool' : 'animation'];
}

export function qualityMonitorUserId(): string | null {
    const value = z.uuid().safeParse(process.env.MODEL_QUALITY_MONITOR_USER_ID);
    return value.success ? value.data : null;
}

export function qualityWorkerEnabled(): boolean {
    return (
        process.env.MODEL_QUALITY_ENABLED === 'true' &&
        process.env.PORTAL_SCHEDULERS !== 'off' &&
        process.env.PORTAL_FLAVOR !== 'seedance-enterprise' &&
        qualityMonitorUserId() !== null
    );
}
