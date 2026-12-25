import { describe, expect, it, vi } from 'vitest';
import { buildStudioEntries } from './studio-settings';
import { builtinProfile, defaultProfile, fitsProfile, policySchema, type StudioVideo } from './capabilities';
import { studioAudioRequest, studioImageRequest } from './media-requests';

vi.mock('@/lib/db', () => ({ prisma: {} }));
const row = (slug: string, group = 'one') => ({
    slug,
    upstream_map: { [group]: [1] },
    enabled: true,
    pricing_draft: false,
    modality: 'chat',
});
const template = (slug: string) => ({
    slug,
    revision: 1,
    policy: { mode: 'custom', profile: defaultProfile('video'), prefix: 'demo-' },
});
const source = 'demo-video-a';
const target = 'demo-video-b';

describe('studio profiles', () => {
    it('only inherits from a unique active same-kind, same-group template', () => {
        const rows = [
            row(source),
            row(target),
            row('demo-video-c', 'two'),
            row('demo-audio-b'),
            row('demo-chat'),
            row('demo-video-d'),
        ];
        const entries = buildStudioEntries(rows, [
            template(source),
            { slug: 'demo-video-d', revision: 1, policy: { mode: 'off' } },
        ]);
        expect(entries.get(target)).toMatchObject({ inherited: source, profile: defaultProfile('video') });
        for (const id of ['demo-video-c', 'demo-audio-b', 'demo-chat', 'demo-video-d'])
            expect(entries.get(id)?.profile).toBeNull();
        expect(buildStudioEntries(rows, [template(source), template('demo-video-d')]).get(target)?.profile).toBeNull();
        expect(
            buildStudioEntries([{ ...row(source), pricing_draft: true }, row(target)], [template(source)]).get(target)
                ?.profile,
        ).toBeNull();
    });
    it('respects intrinsic limits and rejects invalid persisted options', () => {
        const id = 'wan3.0-720p-官方版';
        expect(fitsProfile(defaultProfile('video'), builtinProfile(id))).toBe(false);
        expect(
            buildStudioEntries(
                [row(id)],
                [{ ...template(id), policy: { mode: 'custom', profile: defaultProfile('video') } }],
            ).get(id)?.profile,
        ).toBeNull();
        expect(
            policySchema.safeParse({ mode: 'custom', profile: { ...defaultProfile('video'), min: 20, max: 4 } })
                .success,
        ).toBe(false);
        expect(
            policySchema.safeParse({
                mode: 'custom',
                profile: { ...defaultProfile('image'), sizes: ['1024x1024'], ratios: ['9:16'] },
            }).success,
        ).toBe(false);
        expect(
            buildStudioEntries([row(id)], [{ ...template(id), policy: { mode: 'invalid' } }]).get(id)?.profile,
        ).toBeNull();
    });
    it('groups SD tariffs under the public ID and applies an opt-out to all SKUs', () => {
        const skus = ['sd-2-mini-480-novideo', 'sd-2-mini-720-novideo'];
        const entries = buildStudioEntries(
            skus.map((s) => row(s)),
            [{ slug: 'sd-2-mini', revision: 2, policy: { mode: 'off' } }],
        );
        expect(entries.size).toBe(1);
        expect(entries.get('sd-2-mini')).toMatchObject({ skus, profile: null, revision: 2 });
    });
    it('keeps reference-audio capability scoped to SD models with recorded successful tasks', () => {
        expect(builtinProfile('sd-2-vip')).toMatchObject({ kind: 'video', referenceAudio: true });
        expect(builtinProfile('sd-2.5-flash')).toMatchObject({ kind: 'video', referenceAudio: true, audio: true });
        expect(builtinProfile('sd-2-mini')).toMatchObject({ kind: 'video', referenceAudio: false });
        expect(builtinProfile('sd-2-mini')).not.toHaveProperty('audio');
        expect(
            fitsProfile(
                { ...defaultProfile('video'), referenceAudio: true } as StudioVideo,
                builtinProfile('sd-2-mini'),
            ),
        ).toBe(false);
    });
    it('does not allow a custom output-audio claim without a matching intrinsic capability', () => {
        const base: StudioVideo = {
            ...(defaultProfile('video') as StudioVideo),
            resolutions: ['480p'],
            max: 30,
        };
        expect(fitsProfile({ ...base, audio: true }, builtinProfile('sd-2-mini'))).toBe(false);
        expect(fitsProfile({ ...base, audio: true }, builtinProfile('sd-2.5-flash'))).toBe(true);
        expect(fitsProfile({ ...base, audio: false }, builtinProfile('sd-2.5-flash'))).toBe(false);
    });
    it('preserves fixed output audio for legacy custom profiles', () => {
        const id = 'sd-2.5-flash';
        const legacy: StudioVideo = { ...(builtinProfile(id) as StudioVideo) };
        delete legacy.audio;
        const entries = buildStudioEntries(
            [row('sd-2.5-flash-480-novideo')],
            [{ slug: id, revision: 3, policy: { mode: 'custom', profile: legacy } }],
        );
        const profile = entries.get(id)?.profile;
        expect(profile).toMatchObject({ kind: 'video', audio: true });
    });
    it('enforces custom sizes, image count, quality and reference restrictions even on a direct request', () => {
        const spec = {
            kind: 'image' as const,
            protocol: 'images' as const,
            reference: false,
            sizes: ['1K' as const],
            qualities: ['medium' as const],
            ratios: ['1:1' as const],
        };
        const body = { model: 'new-image', prompt: 'test' };
        expect(studioImageRequest(body, spec, false)).toMatchObject({ size: '1024x1024', quality: 'medium', n: 1 });
        for (const invalid of [{ size: '2048x2048' }, { quality: 'high' }, { n: 2 }])
            expect(studioImageRequest({ ...body, ...invalid }, spec, false)).toBeNull();
        expect(
            studioImageRequest({ ...body, images: [{ image_url: 'data:image/png;base64,AA==' }] }, spec, true),
        ).toBeNull();
        expect(
            studioAudioRequest(
                { ...body, references: [{ type: 'audio', role: 'reference', url: 'https://example.org/audio.wav' }] },
                false,
            ),
        ).toBeNull();
    });
});
