import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/lib/sd-special-video-delivery', () => ({
    getSdVideoDeliveryPool: () => ({ query }),
}));
vi.mock('@/lib/enterprise/video-probe', () => ({ probeVideoMeta: vi.fn() }));

import { readCustomerVideoTasks } from '@/lib/customer-video-tasks';

const taskId = `task_${'a'.repeat(32)}`;
const source = 'https://v26-octo-download.jianying.com/video/clip.mp4?signature=fixture';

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

    it('does not expose a non-allowlisted source URL', async () => {
        query.mockResolvedValue({ rows: [row('https://attacker.example/video.mp4?signature=fixture')] });

        const task = (await readCustomerVideoTasks(812, [taskId])).get(taskId);

        expect(task?.sourceUrl).toBeNull();
        expect(task?.mediaUrl).toBeNull();
    });
});
