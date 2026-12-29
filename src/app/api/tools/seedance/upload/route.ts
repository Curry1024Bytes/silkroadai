import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

import { normalizeReferenceImage } from '@/lib/image/normalize-reference';
import { resolveUserIdFromAuthHeader } from '@/lib/oss/store';
import { uploadImage } from '@/lib/r2/client';

export const runtime = 'nodejs';

/**
 * Seedance 工具的参考素材上传。
 *
 * 浏览器的 data: URL 只适合预览，SD 特惠和部分上游不会读取它。这里把
 * 图片/音频放到平台已配置的公开 R2 域名，返回 HTTPS URL 给工具请求使用。
 * API key 只用于确认上传归属，绝不写入对象名、响应或日志。
 */
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const AUDIO_MAX_BYTES = 15 * 1024 * 1024;
const IMAGE_MIME = new Set([
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/bmp',
    'image/tiff',
]);
const AUDIO_MIME = new Set([
    'audio/aac',
    'audio/flac',
    'audio/m4a',
    'audio/mp3',
    'audio/mpeg',
    'audio/mp4',
    'audio/ogg',
    'audio/wav',
    'audio/wave',
    'audio/webm',
    'audio/x-m4a',
    'audio/x-wav',
]);
function jsonError(status: number, message: string) {
    return NextResponse.json({ error: { message } }, { status });
}

export async function POST(req: NextRequest) {
    const auth = req.headers.get('authorization') || '';
    if (!auth) return jsonError(401, '缺少 API Key');

    let userId: string | null;
    try {
        userId = await resolveUserIdFromAuthHeader(auth);
    } catch (e) {
        console.error('[tools-seedance-upload] token lookup failed', e instanceof Error ? e.message : String(e));
        return jsonError(503, '暂时无法验证 API Key，请稍后重试');
    }
    if (!userId) return jsonError(401, 'API Key 无效');

    let form: FormData;
    try {
        form = await req.formData();
    } catch {
        return jsonError(400, '需要 multipart/form-data');
    }
    const file = form.get('file');
    if (!(file instanceof File)) return jsonError(400, 'file 字段必填');

    const mime = (file.type || '').split(';', 1)[0].trim().toLowerCase();
    const isImage = IMAGE_MIME.has(mime);
    const isAudio = AUDIO_MIME.has(mime);
    if (!isImage && !isAudio) return jsonError(400, '仅支持常见图片或音频格式');
    const maxBytes = isImage ? IMAGE_MAX_BYTES : AUDIO_MAX_BYTES;
    if (file.size <= 0) return jsonError(400, '文件不能为空');
    if (file.size > maxBytes) return jsonError(400, isImage ? '图片不能超过 20MB' : '音频不能超过 15MB');

    try {
        // Keep this as the Node Buffer type used by normalizeReferenceImage and
        // uploadImage. A generic Buffer<ArrayBufferLike> here can become
        // incompatible with the ArrayBuffer-backed Buffer returned by sharp.
        let bytes: Buffer = Buffer.from(await file.arrayBuffer());
        let contentType = mime;
        if (isImage) {
            const normalized = await normalizeReferenceImage(bytes, mime);
            bytes = normalized.buf;
            contentType = normalized.mime;
        }
        if (bytes.length > maxBytes) return jsonError(400, isImage ? '图片不能超过 20MB' : '音频不能超过 15MB');

        // 无扩展名可避免部分上游按 URL 后缀误判媒体格式。content-type 仍按真实格式发送。
        const key = `seedance-input/${randomUUID()}`;
        const url = await uploadImage(key, bytes, contentType);
        try {
            if (new URL(url).protocol !== 'https:') throw new Error('public URL must use HTTPS');
        } catch {
            return jsonError(503, '参考素材公开地址配置无效，请联系管理员');
        }
        return NextResponse.json({ url, content_type: contentType, bytes: bytes.length });
    } catch (e) {
        console.error('[tools-seedance-upload] storage upload failed', e instanceof Error ? e.message : String(e));
        return jsonError(503, '参考素材存储暂不可用，请稍后重试');
    }
}
