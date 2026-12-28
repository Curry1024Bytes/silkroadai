import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/lib/sd-special-video-delivery', () => ({
    getSdVideoDeliveryPool: () => ({ query }),
}));
vi.mock('@/lib/enterprise/video-probe', () => ({ probeVideoMeta: vi.fn() }));

import { readCustomerVideoTasks } from '@/lib/customer-video-tasks';

const taskId = `task_${'a'.repeat(32)}`;
const source = 'https://v26-octo-download.jianying.com/video/clip.mp4?signature=fixture';
const aigasSources = [
    'https://video.sdkkwsys1122.live/video/clip.mp4?signature=fixture',
    'https://v26-dreamina-de.jianying.com/video/clip.mp4?signature=fixture',
    'https://v3-dreamina-de.jianying.com/video/clip.mp4?signature=fixture',
];

function row(mediaUrl: string) {
    return {
        task_id: taskId,
        owner_id: 812,
        model: 'sd-2-mini-480-novideo',
        status: 'SUCCESS',
        progress: '100%',
        submit_time: 100,
        finish_time: 110,
        output_seconds: '4',
        output_resolution: '480p',
        output_ratio: '16:9',
        request_summary: {},
        media_url: mediaUrl,
        result_url: 'https://api.llmroute.club/v1/videos/task_x/content',
    };
}

beforeEach(() => vi.resetAllMocks());

describe('readCustomerVideoTasks source URL', () => {
    it('retains the allowlisted upstream URL separately from the client delivery URL', async () => {
        query.mockResolvedValue({ rows: [row(source)] });

        const task = (await readCustomerVideoTasks(812, [taskId])).get(taskId);

        expect(task?.model).toBe('sd-2-mini');
        expect(task?.sourceUrl?.href).toBe(source);
        expect(task?.mediaUrl?.href).toBe(source);
    });

    it.each(aigasSources)(
        'accepts the exact AIGAS video source used by completed production tasks %s',
        async (aigasSource) => {
            query.mockResolvedValue({ rows: [row(aigasSource)] });

            const task = (await readCustomerVideoTasks(812, [taskId])).get(taskId);

            expect(task?.sourceUrl?.href).toBe(aigasSource);
            expect(task?.mediaUrl?.href).toBe(aigasSource);
            expect(task?.display.mediaAvailable).toBe(true);
        },
    );

    it.each([
        ['sd-2.5-flash-720P', 'sd-2.5-flash'],
        ['sd-2.5-flash-720-novideo', 'sd-2.5-flash'],
        ['sd-2.5-flash-720anci', 'sd-2.5-flash-720anci'],
    ])('returns the historical task name for %s and keeps the source with the owner', async (model, expected) => {
        query.mockResolvedValue({ rows: [{ ...row(source), model, output_resolution: '720p' }] });
        const task = (await readCustomerVideoTasks(812, [taskId])).get(taskId);
        expect(task?.model).toBe(expected);
        expect(task?.sourceUrl?.href).toBe(source);
        expect((await readCustomerVideoTasks(813, [taskId])).size).toBe(0);
    });

    it('does not expose a non-allowlisted source URL', async () => {
        query.mockResolvedValue({ rows: [row('https://attacker.example/video.mp4?signature=fixture')] });

        const task = (await readCustomerVideoTasks(812, [taskId])).get(taskId);

        expect(task?.sourceUrl).toBeNull();
        expect(task?.mediaUrl).toBeNull();
    });

    it.each([
        'https://evilvideo.sdkkwsys1122.live/video/clip.mp4?signature=fixture',
        'https://video.sdkkwsys1122.live.attacker.example/video/clip.mp4?signature=fixture',
        'http://video.sdkkwsys1122.live/video/clip.mp4?signature=fixture',
    ])('rejects an untrusted variation of the AIGAS source %s', async (untrustedUrl) => {
        query.mockResolvedValue({ rows: [row(untrustedUrl)] });

        const task = (await readCustomerVideoTasks(812, [taskId])).get(taskId);

        expect(task?.sourceUrl).toBeNull();
        expect(task?.mediaUrl).toBeNull();
    });
});
