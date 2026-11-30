import { z } from 'zod';

export type QualityProtocol = 'responses' | 'messages';
export type QualityCheckKind = 'reasoning' | 'animation' | 'tool';
export type QualityState = 'queued' | 'running' | 'passed' | 'anomaly' | 'incomplete' | 'skipped';

export const QUALITY_WINDOW_MS = 30 * 60_000;
export const QUALITY_HISTORY_MS = 48 * QUALITY_WINDOW_MS;

export function qualityWindow(now = new Date()): Date {
    return new Date(Math.floor(now.getTime() / QUALITY_WINDOW_MS) * QUALITY_WINDOW_MS);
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
