/**
 * Seedance 测试工具 buildBody —— 国内企业级(cn)档字段约定回归。
 * 修复背景:客户选 -ref 模型 + 图生,但请求体没带图 → 适配器 400「requires a reference」。
 * 根因是 state/竞态(见 generate 改为实时重建),这里锁住 buildBody 对 cn 档各玩法的字段映射。
 */
import { describe, expect, it } from 'vitest';
import { buildBody, modesForModel } from '../seedance-tool';
import { resolveSdSpecialVideoRequest, SD_SPECIAL_MODELS } from '@/lib/sd-special-video';

const IMG = 'data:image/png;base64,aGVsbG8=';

describe('buildBody · 国内企业级(cn)', () => {
    it('图生:-ref 模型 → image 字段带上参考图', () => {
        const b = buildBody('seedance2.0-pro-720p-ref', 'image', 'p', '5', '9:16', [IMG], '');
        expect(b.model).toBe('seedance2.0-pro-720p-ref');
        expect(b.image).toBe(IMG);
        expect(b.duration).toBe(5);
        expect(b.aspect_ratio).toBe('9:16');
    });

    it('图生:选了无 -ref 名 → 自动补 -ref', () => {
        const b = buildBody('seedance2.0-pro-720p', 'image', 'p', '5', '16:9', [IMG], '');
        expect(b.model).toBe('seedance2.0-pro-720p-ref');
        expect(b.image).toBe(IMG);
    });

    it('多图:images 数组', () => {
        const b = buildBody('seedance2.0-pro-720p-ref', 'multi', 'p', '5', '16:9', [IMG, IMG], '');
        expect(b.images).toEqual([IMG, IMG]);
    });

    it('首尾帧:first_frame / last_frame', () => {
        const b = buildBody('seedance2.0-pro-1080p-ref', 'frames', 'p', '5', '16:9', ['a', 'b'], '');
        expect(b.first_frame).toBe('a');
        expect(b.last_frame).toBe('b');
    });

    it('参考音频:image + audio_url', () => {
        const b = buildBody('seedance2.0-pro-720p-ref', 'audio', 'p', '5', '16:9', [IMG], 'data:audio/mp3;base64,QQ==');
        expect(b.image).toBe(IMG);
        expect(b.audio_url).toBe('data:audio/mp3;base64,QQ==');
    });

    it('文生:纯文字,不带媒体字段', () => {
        const b = buildBody('seedance2.0-pro-2k', 'text', 'p', '10', '16:9', [], '');
        expect(b.image).toBeUndefined();
        expect(b.images).toBeUndefined();
        expect(b.duration).toBe(10);
    });

    it.each([
        'seedance2.0-fast-720p',
        'seedance2.0-mini-480p',
        'seedance2.0-global-pro-720p',
        'seedance2.0-promax-fast-720p',
        'seedance2.5-720p',
        'seedance2.5-promax-720p',
        'seedance2.5-global-480p',
    ])('识别企业级变体 %s', (model) => {
        expect(buildBody(model, 'multi', 'p', '5', '16:9', [IMG], '')).toMatchObject({
            model: `${model}-ref`,
            images: [IMG],
            duration: 5,
        });
        expect(buildBody(`${model}-ref`, 'text', 'p', '5', '16:9', [], '').model).toBe(model);
    });
});

describe('buildBody · 官转 Seedance', () => {
    const model = 'doubao-seedance-2-0-260128';
    const image = 'https://example.com/ref.png';
    const audio = 'https://example.com/ref.mp3';

    it('使用 Ark ratio、resolution 与 content', () => {
        expect(buildBody(model, 'text', 'p', '5', '9:16', [], '', '1080p')).toEqual({
            model,
            content: [{ type: 'text', text: 'p' }],
            duration: 5,
            ratio: '9:16',
            resolution: '1080p',
        });
    });

    it('多图及音频使用明确的角色', () => {
        expect(buildBody(model, 'multi', 'p', '5', '16:9', [image, IMG], '').content).toEqual([
            { type: 'text', text: 'p' },
            { type: 'image_url', role: 'reference_image', image_url: { url: image } },
            { type: 'image_url', role: 'reference_image', image_url: { url: IMG } },
        ]);
        expect(buildBody(model, 'audio', 'p', '5', '16:9', [image], audio).content).toContainEqual({
            type: 'audio_url',
            role: 'reference_audio',
            audio_url: { url: audio },
        });
    });

    it('2.5 首尾帧固定 adaptive 并保留显式帧角色', () => {
        expect(buildBody('doubao-seedance-2-5-260628', 'frames', 'p', '5', '16:9', [image, IMG], '')).toMatchObject({
            ratio: 'adaptive',
            content: [
                { type: 'text', text: 'p' },
                { type: 'image_url', role: 'first_frame', image_url: { url: image } },
                { type: 'image_url', role: 'last_frame', image_url: { url: IMG } },
            ],
        });
    });

    it('Flash 使用试点约束', () => {
        expect(buildBody('doubao-seedance-flash-261101', 'text', 'p', '5', '9:16', [], '')).toMatchObject({
            duration: 4,
            ratio: '16:9',
            resolution: '720p',
        });
    });
});

describe('buildBody · SD 特惠', () => {
    it('不显示后端不接受的多图参考玩法', () => {
        const models = Object.keys(SD_SPECIAL_MODELS);
        for (const model of models) {
            expect(modesForModel(model, models), model).not.toContain('multi');
        }
    });

    it('只向已确认支持参考音频的 SD 型号显示音频玩法', () => {
        const models = ['sd-2-mini', 'sd-2-vip', 'sd-2.5', 'sd-2.5-flash'];
        expect(modesForModel('sd-2-mini', models)).not.toContain('audio');
        expect(modesForModel('sd-2.5', models)).not.toContain('audio');
        expect(modesForModel('sd-2-vip', models)).toContain('audio');
        expect(modesForModel('sd-2.5-flash', models)).toContain('audio');
    });

    it('保留对客模型名与显式分辨率，并通过公开路由的参考素材解析', () => {
        const model = 'sd-2.5';
        const b = buildBody(
            model,
            'audio',
            'p',
            '5',
            '16:9',
            ['https://example.com/ref.png'],
            'https://example.com/ref.mp3',
            '480p',
        );
        expect(b).toEqual({
            model,
            prompt: 'p',
            duration: 5,
            aspect_ratio: '16:9',
            resolution: '480p',
            references: [
                { type: 'image', role: 'reference', url: 'https://example.com/ref.png' },
                { type: 'audio', role: 'reference', url: 'https://example.com/ref.mp3' },
            ],
        });
        expect(resolveSdSpecialVideoRequest(b, model)).toMatchObject({
            body: { model: 'sd-2.5-480P-novideo', references: b.references },
        });
    });
});
