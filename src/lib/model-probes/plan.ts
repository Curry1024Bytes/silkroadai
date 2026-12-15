import { createHash } from 'node:crypto';
import { categorizeByType } from '@/lib/models/categorize';
import { qualityWindow } from '@/lib/model-quality/types';

export type ProbeProtocol = 'responses' | 'messages' | 'images' | 'chat' | 'embeddings';
export type ProbeTarget = {
    groupId: string;
    modelId: string;
    groupKey: string;
    newapiGroup: string;
    modelSlug: string;
    protocol: ProbeProtocol;
};
export const MINUTE = 60_000;
export const DAY = 1440 * MINUTE;
export const RETRY_DELAY = 5 * MINUTE;
export const HISTORY = 24 * 60 * MINUTE;

export function protocolFor({
    slug,
    vendor,
    modality,
}: {
    slug: string;
    vendor: string;
    modality: string;
}): ProbeProtocol | null {
    const type = categorizeByType(slug);
    if (
        type === 'video' ||
        type === 'audio' ||
        /video|audio|speech|tts|transcri/i.test(modality) ||
        /(?:^|[-_.])(audio|speech|asr|realtime|music)(?:$|[-_.])/i.test(slug)
    )
        return null;
    if (type === 'image-gen' || modality === 'image') return 'images';
    if (type === 'embedding' || modality === 'embedding') return 'embeddings';
    if (!['chat', 'text', 'vision', 'reasoning'].includes(modality)) return null;
    if (vendor === 'anthropic' || slug.startsWith('claude-')) return 'messages';
    if (vendor === 'openai' || slug.startsWith('gpt-')) return 'responses';
    return 'chat';
}

export function periodMinutes(protocol: ProbeProtocol) {
    return protocol === 'images' ? 360 : 60;
}

// A permanent offset within each Beijing window keeps a model's cadence stable as the catalog changes.
export function probeWindow(target: ProbeTarget, now: Date) {
    const minutes = periodMinutes(target.protocol);
    const slot = qualityWindow(now, minutes);
    const hash = createHash('sha256').update(`${target.groupId}/${target.modelId}`).digest().readUInt32BE(0);
    const dueAt = slot.getTime() + (hash % ((minutes - 2) * MINUTE));
    return { slot, dueAt, end: slot.getTime() + minutes * MINUTE };
}
