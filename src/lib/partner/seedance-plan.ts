import type { Resolution } from '@/lib/seedance/official-rates';
import { PartnerPricingError } from './errors';

type VideoProfile = {
    resolutions: readonly Resolution[];
    reserve: Resolution;
    maxDuration: number;
    pilot?: { duration: number; ratio: string };
};

const liteResolutions = ['480p', '720p'] as const;
const lite: VideoProfile = { resolutions: liteResolutions, reserve: '720p', maxDuration: 15 };
const profiles = new Map<string, VideoProfile>([
    ['doubao-seedance-2-5-260628', { resolutions: ['480p', '720p', '1080p'], reserve: '1080p', maxDuration: 30 }],
    ['doubao-seedance-2-0-260128', { resolutions: ['480p', '720p', '1080p', '4k'], reserve: '1080p', maxDuration: 15 }],
    ['doubao-seedance-2-0-fast-260128', lite],
    ['doubao-seedance-2-0-mini-260615', lite],
    [
        'doubao-seedance-flash-261101',
        {
            resolutions: liteResolutions,
            reserve: '720p',
            maxDuration: 4,
            pilot: { duration: 4, ratio: '16:9' },
        },
    ],
]);

function object(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function resolutionOf(value: unknown): Resolution | undefined {
    const raw = String(value ?? '')
        .trim()
        .toLowerCase()
        .replace('*', 'x');
    if (raw === '480p' || raw === '720p' || raw === '1080p' || raw === '4k') return raw;
    const dimensions = raw.split('x').map(Number);
    if (dimensions.length !== 2 || !dimensions.every((num) => Number.isFinite(num) && num > 0)) return;
    const longest = Math.max(...dimensions);
    if (longest >= 3840) return '4k';
    if (longest >= 1920) return '1080p';
    return longest >= 1280 ? '720p' : '480p';
}

function partsOf(value: unknown) {
    return Array.isArray(value) ? value.map(object).filter((part) => part !== null) : [];
}

// Match the decoders and plan() in deploy/newapi/llmroute-seedance.js.
export function partnerSeedancePlan(model: string, body: Record<string, unknown>, ark: boolean) {
    const profile = profiles.get(model);
    if (!profile) return null;
    const metadata = ark ? {} : (object(body.metadata) ?? {});
    const field = (name: string) => (body[name] !== undefined ? body[name] : metadata[name]);
    const resolution = field('resolution');
    const size = resolution === undefined && !ark ? body.size : resolution;
    const tier = size === undefined ? profile.reserve : resolutionOf(size);
    if (!tier || !profile.resolutions.includes(tier)) {
        throw new PartnerPricingError(`分辨率必须为 ${profile.resolutions.join('、')}。`, 400);
    }

    const duration = !ark && body.seconds !== undefined ? body.seconds : field('duration');
    let seconds = duration === undefined || duration === null || duration === '' ? undefined : Number(duration);
    if (seconds !== undefined && seconds !== -1 && (!Number.isFinite(seconds) || seconds <= 0 || seconds > 3600)) {
        throw new PartnerPricingError('视频时长参数无效。', 400);
    }
    if (profile.pilot && duration === undefined) seconds = profile.pilot.duration;
    if (seconds === undefined || seconds === -1) {
        const frames = Number(field('frames'));
        seconds = Number.isFinite(frames) && frames >= 24 ? Math.floor(frames / 24) : profile.maxDuration;
    }
    if (profile.pilot) {
        const ratio = field('ratio');
        if (seconds !== profile.pilot.duration || (ratio !== undefined && ratio !== profile.pilot.ratio)) {
            throw new PartnerPricingError(
                `此模型仅支持 ${profile.pilot.duration} 秒、${profile.pilot.ratio} 视频。`,
                400,
            );
        }
    }

    const parts = partsOf(body.content);
    const content = ark
        ? parts
        : [
              ...parts.filter((part) => part.type !== 'text' || (typeof part.text === 'string' && part.text.trim())),
              ...partsOf(metadata.content).filter((part) => part.type !== 'text'),
          ];
    return {
        resolution: tier,
        seconds: Math.min(seconds, 3600),
        hasVideo: content.some((part) => part.type === 'video_url' || Object.hasOwn(part, 'video_url')),
    };
}
