type MediaInput =
    | { type: 'url'; url: string }
    | { type: 'base64'; data: string; mimeType: string; name?: string }
    | { type: 'binary'; data: Uint8Array; mimeType: string };

type MediaRequest = { model: string; prompt: string; images?: MediaInput[]; ratio?: string };
type ImageRequest = MediaRequest & {
    size?: string;
    n?: number;
    mask?: MediaInput;
    quality?: string;
    outputFormat?: string;
};
type VideoReferenceOrderItem =
    { type: 'image' | 'video' | 'audio'; index: number } | { type: 'firstFrame' | 'lastFrame' | 'text' };
type VideoRequest = MediaRequest & {
    duration?: number;
    resolution?: string;
    firstFrame?: MediaInput;
    lastFrame?: MediaInput;
    videos?: MediaInput[];
    audios?: MediaInput[];
    referenceOrder?: VideoReferenceOrderItem[];
    other?: Record<string, unknown>;
};
type Task = { kind: 'image' | 'video'; taskId: string };
type ProviderContext = {
    config: Record<string, unknown>;
    signal?: AbortSignal;
    signWorkspaceMedia?: (path: string, base64: string) => Promise<string>;
    saveTaskData?: (data: Task) => Promise<void>;
    tool: { fetch: typeof fetch; errorMessage: (value: unknown) => string };
};

const apiUrl = 'https://api.llmroute.club/v1';
const maxAssetBytes = 100 * 1024 * 1024;
const redirectStatuses = [301, 302, 303, 307, 308];
const videoContentOrigins = new Set([
    'https://api.llmroute.club',
    'https://images.llmroute.club',
    'https://oss.aigasapi.com',
    'https://v26-dreamina-de.jianying.com',
    'https://v3-dreamina-de.jianying.com',
    'https://video.sdkkwsys1122.live',
    'https://v5-octo-download.jianying.com',
    'https://v11-octo-download.jianying.com',
    'https://v26-octo-download.jianying.com',
    'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com',
    'https://2129163741-amk-2123777871-default-963137.vod.cn-north-1.volcvideo.com',
    'https://2133400172-amk-2103989665-default-531064.vod.cn-north-1.volcvideo.com',
]);

function fields(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function ipv4Octets(hostname: string): [number, number, number, number] | undefined {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return undefined;
    const octets = hostname.split('.').map(Number);
    if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined;
    return octets as [number, number, number, number];
}

function disallowedIpv4(hostname: string): boolean {
    const octets = ipv4Octets(hostname);
    if (!octets) return false;
    const [a, b] = octets;
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 0) ||
        (a === 192 && b === 168) ||
        (a === 198 && b >= 18 && b <= 19) ||
        (a === 198 && b === 51 && octets[2] === 100) ||
        (a === 203 && b === 0 && octets[2] === 113) ||
        a >= 224
    );
}

function ipv6Bytes(hostname: string): number[] | undefined {
    let value = hostname;
    if (value.includes('.')) {
        const separator = value.lastIndexOf(':');
        if (separator < 0) return undefined;
        const octets = ipv4Octets(value.slice(separator + 1));
        if (!octets) return undefined;
        const [a, b, c, d] = octets;
        value = `${value.slice(0, separator)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const halves = value.split('::');
    if (halves.length > 2) return undefined;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const groups = [...left, ...right];
    if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return undefined;
    if (halves.length === 1 && groups.length !== 8) return undefined;
    if (halves.length === 2 && groups.length >= 8) return undefined;
    const expanded = [...left, ...Array(8 - groups.length).fill('0'), ...right];
    const bytes: number[] = [];
    for (const group of expanded) {
        const value = Number.parseInt(group, 16);
        bytes.push(value >> 8, value & 0xff);
    }
    return bytes;
}

function disallowedIpv6(hostname: string): boolean {
    if (!hostname.includes(':')) return false;
    const bytes = ipv6Bytes(hostname);
    if (!bytes) return true;
    const allZero = bytes.every((byte) => byte === 0);
    const loopback = allZero ? false : bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
    const mappedIpv4 = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
    const compatibleIpv4 = bytes.slice(0, 12).every((byte) => byte === 0);
    const embeddedIpv4 = mappedIpv4 || compatibleIpv4;
    const embedded = bytes
        .slice(12)
        .reduce((value, byte) => value * 256 + byte, 0)
        .toString(16)
        .padStart(8, '0')
        .match(/.{2}/g)!
        .map((value) => Number.parseInt(value, 16));
    const embeddedPrivate = embeddedIpv4 && disallowedIpv4(embedded.join('.'));
    return (
        allZero ||
        loopback ||
        embeddedPrivate ||
        (bytes[0] & 0xfe) === 0xfc || // unique-local fc00::/7
        (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) || // link-local fe80::/10
        bytes[0] === 0xff || // multicast ff00::/8
        (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) || // deprecated site-local fec0::/10
        (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) // documentation 2001:db8::/32
    );
}

function publicHttpsUrl(raw: string): string {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error('素材地址须为可公开读取的 HTTPS URL。');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
        throw new Error('素材地址须为可公开读取的 HTTPS URL。');
    }
    const hostname = url.hostname
        .replace(/^\[|\]$/g, '')
        .toLowerCase()
        .replace(/\.+$/, '');
    if (
        !hostname ||
        hostname === 'localhost' ||
        hostname.endsWith('.localhost') ||
        hostname === 'local' ||
        hostname.endsWith('.local') ||
        hostname === 'internal' ||
        hostname.endsWith('.internal') ||
        disallowedIpv4(hostname) ||
        disallowedIpv6(hostname)
    ) {
        throw new Error('素材地址须为可公开读取的 HTTPS URL。');
    }
    return url.href;
}

function videoContentUrl(raw: string): string {
    const url = publicHttpsUrl(raw);
    if (!videoContentOrigins.has(new URL(url).origin)) {
        throw new Error('LLmRoute 视频下载地址不属于已接入的媒体服务。');
    }
    return url;
}

function videoPrompt(request: VideoRequest, hasImage: boolean, hasAudio: boolean): string {
    const { prompt, referenceOrder } = request;
    const resolved = prompt.replace(/\{\{ref (\d+)\}\}/g, (marker, rawIndex: string) => {
        const reference = referenceOrder?.[Number(rawIndex) - 1];
        if (reference?.type === 'image' && reference.index === 0 && request.images?.length) return '@image1';
        if (reference?.type === 'audio' && reference.index === 0 && request.audios?.length) return '@audio1';
        if (reference?.type === 'text') return `参考${rawIndex}`;
        // Older runtimes omitted the ordering. Only infer an unambiguous canvas reference.
        if (
            !referenceOrder &&
            rawIndex === '1' &&
            Boolean(request.images?.length) !== Boolean(request.audios?.length)
        ) {
            return request.images?.length ? '@image1' : '@audio1';
        }
        throw new Error(`提示词中的 ${marker} 没有可用的参考素材。`);
    });
    for (const [marker, kind, index] of resolved.matchAll(/@(image|audio)(\d+)(?![\w])/gi)) {
        const image = kind.toLowerCase() === 'image';
        if (index !== '1' || !(image ? hasImage : hasAudio)) {
            throw new Error(
                `提示词中的 ${marker} 缺少对应素材，请检查画布上的${image ? '参考图' : '参考音频'}连接和编号。`,
            );
        }
    }
    return resolved;
}

function keyFor(context: ProviderContext, kind: Task['kind']): string {
    const value = context.config[kind === 'image' ? 'imageApiKey' : 'videoApiKey'];
    const key =
        typeof value === 'string'
            ? value
                  .trim()
                  .replace(/^Bearer(?:\s+|$)/i, '')
                  .trim()
            : '';
    if (!key || /\s/.test(key)) {
        throw new Error(
            kind === 'image' ? '请填写 LLmRoute 图片分组 API Key。' : '请填写 LLmRoute SD 特惠分组 API Key。',
        );
    }
    return key;
}

function deadline(context: ProviderContext, milliseconds: number): AbortSignal {
    const timeout = AbortSignal.timeout(milliseconds);
    return context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
}

async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', abort);
            resolve();
        }, milliseconds);
        function abort() {
            clearTimeout(timer);
            reject(signal?.reason);
        }
        signal?.addEventListener('abort', abort, { once: true });
    });
}

async function httpError(context: ProviderContext, response: Response, operation: string): Promise<Error> {
    const requestId = response.headers.get('x-request-id') || response.headers.get('x-oneapi-request-id');
    const detail = context.tool.errorMessage(await response.text().catch(() => ''));
    return new Error(
        `LLmRoute ${operation}失败（HTTP ${response.status}）${requestId ? `，请求 ID ${requestId}` : ''}${detail ? `。${detail}` : ''}`,
    );
}

function taskId(value: unknown): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

async function submit(
    context: ProviderContext,
    kind: Task['kind'],
    key: string,
    path: string,
    payload: object,
): Promise<Task> {
    const unknownState = 'LLmRoute 提交结果未知。请先核对任务和用量，再决定是否重新生成。';
    let response: Response;
    try {
        response = await context.tool.fetch(apiUrl + path, {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(payload),
            redirect: 'error',
            signal: deadline(context, 60_000),
        });
    } catch {
        context.signal?.throwIfAborted();
        throw new Error(unknownState);
    }
    if (!response.ok) {
        const error = await httpError(context, response, '提交');
        const state = response.headers.get('x-llmroute-submission-state');
        if (state === 'not_submitted' || state === 'rejected') {
            const reason = state === 'not_submitted' ? '未提交到模型。' : '生成请求已被拒绝。';
            throw Object.assign(new Error(reason + error.message), {
                code: 'MEDIA_TASK_FAILED',
                status: response.status,
            });
        }
        throw response.status >= 500 ? new Error(`${unknownState} ${error.message}`) : error;
    }
    const result = fields(await response.json().catch(() => undefined));
    const id = taskId(kind === 'image' ? fields(result.data).task_id : result.id);
    if (!id) throw new Error(unknownState);
    const task = { kind, taskId: id };
    try {
        await context.saveTaskData?.(task);
    } catch {
        context.signal?.throwIfAborted();
        throw new Error(`LLmRoute 已接单，任务 ID ${id}。保存恢复记录失败，请凭任务 ID 核对。`);
    }
    return task;
}

async function get(context: ProviderContext, url: string, init: RequestInit, operation: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        let response: Response | undefined;
        try {
            response = await context.tool.fetch(url, init);
        } catch {
            context.signal?.throwIfAborted();
        }
        if (response && response.status < 500 && response.status !== 429) return response;
        if (attempt >= 3 && response) return response;
        if (attempt >= 3) throw new Error(`LLmRoute ${operation}暂时不可用，请核对原任务。`);
        await response?.body?.cancel().catch(() => undefined);
        await delay(1_000 * (attempt + 1), context.signal);
    }
}

async function readTask(context: ProviderContext, path: string, key: string) {
    const response = await get(
        context,
        apiUrl + path,
        {
            headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
            redirect: 'error',
            signal: deadline(context, 120_000),
        },
        '查询任务',
    );
    if (!response.ok) throw await httpError(context, response, '查询任务');
    return fields(await response.json());
}

function inputImageUrl(input: MediaInput): string {
    if (input.type === 'url') return publicHttpsUrl(input.url);
    if (!/^image\/[a-z0-9.+-]+$/i.test(input.mimeType)) throw new Error('参考素材须为图片。');
    const encoded = input.type === 'binary' ? Buffer.from(input.data).toString('base64') : input.data;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('参考图片的 base64 内容无效。');
    return `data:${input.mimeType};base64,${encoded}`;
}

async function workspaceMediaUrl(
    context: ProviderContext,
    input: MediaInput,
    mediaType: 'image' | 'audio',
): Promise<string> {
    if (input.type !== 'base64' || typeof input.name !== 'string' || !input.name.trim()) {
        throw new Error(
            mediaType === 'image'
                ? '画布参考图必须来自当前工作区中的图片文件。'
                : '参考音频必须来自当前工作区中的音频文件。',
        );
    }
    if (!new RegExp(`^${mediaType}/[a-z0-9.+-]+$`, 'i').test(input.mimeType)) {
        throw new Error(mediaType === 'image' ? '画布参考图必须是图片文件。' : '参考音频必须是音频文件。');
    }
    if (
        !/^[A-Za-z0-9+/]+={0,2}$/.test(input.data) ||
        input.data.length % 4 === 1 ||
        input.data.length > Math.ceil(maxAssetBytes / 3) * 4
    ) {
        throw new Error(
            mediaType === 'image' ? '画布参考图片的内容无效或超过 100 MiB。' : '参考音频的内容无效或超过 100 MiB。',
        );
    }
    if (!context.signWorkspaceMedia) throw new Error('当前工作区暂不能安全读取参考素材，请重新进入工作台。');
    return publicHttpsUrl(await context.signWorkspaceMedia(input.name, input.data));
}

async function workspaceImageUrl(context: ProviderContext, input: MediaInput): Promise<string> {
    return workspaceMediaUrl(context, input, 'image');
}

async function workspaceAudioUrl(context: ProviderContext, input: MediaInput): Promise<string> {
    return workspaceMediaUrl(context, input, 'audio');
}

function imageAssets(result: unknown) {
    const items = fields(result).data;
    if (!Array.isArray(items) || items.length === 0) throw new Error('LLmRoute 图片任务没有返回成图。');
    return items.map((item: unknown) => {
        const { url, b64_json } = fields(item);
        if (typeof url === 'string' && url.startsWith('data:')) {
            const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
            if (match)
                return { type: 'base64' as const, mediaType: 'image' as const, mimeType: match[1], data: match[2] };
        }
        if (typeof url === 'string' && url.startsWith('https://')) {
            return { type: 'url' as const, mediaType: 'image' as const, url: publicHttpsUrl(url) };
        }
        if (typeof b64_json === 'string' && b64_json) {
            return { type: 'base64' as const, mediaType: 'image' as const, mimeType: 'image/png', data: b64_json };
        }
        throw new Error('LLmRoute 成图缺少有效的 HTTPS 地址或图片内容。');
    });
}

async function downloadVideo(context: ProviderContext, path: string, key: string) {
    const signal = deadline(context, 90_000);
    const contentUrl = apiUrl + path + '/content';
    let response = await get(
        context,
        contentUrl,
        {
            headers: { Authorization: `Bearer ${key}`, Accept: 'video/mp4' },
            redirect: 'manual',
            signal,
        },
        '下载视频',
    );
    if (redirectStatuses.includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location) throw new Error('LLmRoute 视频下载重定向缺少目标地址。');
        // 存储地址通过自己的签名授权，下载请求始终省略客户 API Key。
        const url = videoContentUrl(new URL(location, contentUrl).href);
        response = await get(context, url, { headers: { Accept: 'video/mp4' }, redirect: 'error', signal }, '下载视频');
    }
    if (!response.ok) throw await httpError(context, response, '下载视频');
    const mimeType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (mimeType !== 'video/mp4' && mimeType !== 'application/octet-stream') {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('LLmRoute 未返回 MP4 视频。');
    }
    if (Number(response.headers.get('content-length')) > maxAssetBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('视频超过 Toonflow 的 100 MiB 文件大小上限。');
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('LLmRoute 返回了空视频。');
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxAssetBytes) throw new Error('视频超过 Toonflow 的 100 MiB 文件大小上限。');
            chunks.push(value);
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
    if (!total) throw new Error('LLmRoute 返回了空视频。');
    return [
        {
            type: 'binary' as const,
            mediaType: 'video' as const,
            mimeType: 'video/mp4',
            data: Buffer.concat(chunks, total),
        },
    ];
}

async function waitForTask(context: ProviderContext, task: Task, key: string) {
    const image = task.kind === 'image';
    const path = (image ? '/images/tasks/' : '/videos/') + task.taskId;
    const end = Date.now() + (image ? 11 : 50) * 60_000;
    do {
        const result = await readTask(context, path, key);
        const state = image ? fields(result.data) : result;
        const status = typeof state.status === 'string' ? state.status.toLowerCase() : '';
        if (image && status === 'success') return imageAssets(state.data);
        if (!image && status === 'completed') return downloadVideo(context, path, key);
        if (status === (image ? 'failure' : 'failed')) {
            const detail = context.tool.errorMessage(state);
            throw Object.assign(new Error(detail || 'LLmRoute 生成任务失败。'), { code: 'MEDIA_TASK_FAILED' });
        }
        if (!['in_progress', 'queued'].includes(status)) {
            throw new Error(`LLmRoute 返回了无法识别的任务状态，任务 ID ${task.taskId}。`);
        }
        await delay(image ? 5_000 : 8_000, context.signal);
    } while (Date.now() < end);
    throw new Error(`LLmRoute 任务仍未完成，任务 ID ${task.taskId}。请查询原任务。`);
}

// Toonflow's provider loader requires a default object literal.
// eslint-disable-next-line import/no-anonymous-default-export
export default {
    id: 'llmRoute',
    label: 'LLmRoute',
    version: '0.1.0',
    readme: '用 LLmRoute 客户分组 Key 生成图片和视频。视频节点可填写一张公网 HTTPS 参考图，提示词用 @image1。',
    rules: [
        {
            type: 'input',
            field: 'imageApiKey',
            title: '图片分组 API Key',
            value: '',
            required: false,
            props: { type: 'password' },
        },
        {
            type: 'input',
            field: 'videoApiKey',
            title: 'SD 特惠分组 API Key',
            value: '',
            required: false,
            props: { type: 'password' },
        },
    ],
    models: [
        {
            id: 'gpt-image-2-1k',
            label: 'GPT Image 2 · 1K',
            type: 'image',
            mode: ['text', 'singleImage'],
            imageSizes: ['1024x1024'],
            imageRatios: ['1:1'],
        },
        {
            id: 'sd-2-mini',
            label: 'SD 2 Mini',
            type: 'video',
            mode: ['text'],
            durationResolutionMap: [{ duration: [4], resolution: ['480p', '720p'], ratio: ['16:9'] }],
            rules: [
                { type: 'input', field: 'referenceImageUrl', title: '参考图 HTTPS 地址', value: '', required: false },
            ],
        },
    ],
    async generateImage(this: ProviderContext, request: ImageRequest) {
        if (request.model !== 'gpt-image-2-1k') throw new Error('请选择 gpt-image-2-1k。');
        if ((request.ratio && request.ratio !== '1:1') || (request.size && request.size !== '1024x1024')) {
            throw new Error('gpt-image-2-1k 的固定尺寸为 1024×1024，比例为 1:1。');
        }
        if ((request.images?.length ?? 0) > 1 || request.mask || (request.n !== undefined && request.n !== 1)) {
            throw new Error('当前图片节点每次生成一张图，可提供一张参考图。');
        }
        const key = keyFor(this, 'image');
        const images = request.images?.map((input) => ({ image_url: inputImageUrl(input) }));
        const path = images?.length ? '/images/edits?async=true' : '/images/generations?async=true';
        const task = await submit(this, 'image', key, path, {
            model: request.model,
            prompt: request.prompt,
            ...(images?.length ? { images } : {}),
            ...(request.quality ? { quality: request.quality } : {}),
            ...(request.outputFormat ? { output_format: request.outputFormat } : {}),
        });
        return waitForTask(this, task, key);
    },
    async generateVideo(this: ProviderContext, request: VideoRequest) {
        if (request.model !== 'sd-2-mini' && !this.signWorkspaceMedia) throw new Error('请选择 sd-2-mini。');
        if ((request.images?.length ?? 0) > 1) throw new Error('当前视频节点只支持一张参考图。');
        if (request.firstFrame || request.lastFrame) throw new Error('当前视频节点暂不支持首帧或尾帧输入。');
        if (request.videos?.length) throw new Error('当前视频节点暂不支持参考视频输入。');
        if ((request.audios?.length ?? 0) > 1) throw new Error('当前视频节点只支持一条参考音频。');
        const input = request.other?.referenceImageUrl;
        if (input != null && typeof input !== 'string') throw new Error('参考图地址须为 HTTPS URL。');
        const manualReference = input?.trim() ? publicHttpsUrl(input.trim()) : undefined;
        if (request.images?.length && manualReference)
            throw new Error('请只选择一张画布参考图，或填写参考图 HTTPS 地址，不能同时使用两种方式。');
        const audioInput = request.other?.referenceAudioUrl;
        if (audioInput != null && typeof audioInput !== 'string') throw new Error('参考音频地址须为 HTTPS URL。');
        if (request.audios?.length && audioInput?.trim())
            throw new Error('请只选择一条工作区参考音频，或填写参考音频 HTTPS 地址，不能同时使用两种方式。');
        const manualAudio = audioInput?.trim() ? publicHttpsUrl(audioInput.trim()) : undefined;
        const prompt = videoPrompt(
            request,
            !!(request.images?.length || manualReference),
            !!(request.audios?.length || manualAudio),
        );
        const reference = request.images?.[0] ? await workspaceImageUrl(this, request.images[0]) : manualReference;
        const referenceAudio = request.audios?.[0] ? await workspaceAudioUrl(this, request.audios[0]) : manualAudio;
        const references = [
            ...(reference ? [{ type: 'image' as const, role: 'reference' as const, url: reference }] : []),
            ...(referenceAudio ? [{ type: 'audio' as const, role: 'reference' as const, url: referenceAudio }] : []),
        ];
        const resolution = request.resolution ?? (reference ? '720p' : '480p');
        if (
            (request.duration ?? 4) !== 4 ||
            !['480p', '720p'].includes(resolution) ||
            (request.ratio && request.ratio !== '16:9')
        ) {
            throw new Error('当前视频节点支持 4 秒、480p 或 720p，比例为 16:9。');
        }
        const key = keyFor(this, 'video');
        const task = await submit(this, 'video', key, '/videos', {
            model: request.model,
            prompt,
            duration: 4,
            resolution,
            aspect_ratio: '16:9',
            ...(references.length ? { references } : {}),
        });
        return waitForTask(this, task, key);
    },
    async resumeTask(this: ProviderContext, payload: Record<string, unknown>) {
        const { kind } = payload;
        const id = taskId(payload.taskId);
        if ((kind !== 'image' && kind !== 'video') || !id) throw new Error('LLmRoute 恢复任务缺少有效的任务 ID。');
        return waitForTask(this, { kind, taskId: id }, keyFor(this, kind));
    },
};
