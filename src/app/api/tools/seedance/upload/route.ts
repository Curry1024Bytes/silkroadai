import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

import { isBmp, normalizeReferenceImage, readFtyp } from '@/lib/image/normalize-reference';
import { sniffImageBytes } from '@/lib/image/transcode';
import { uploadImage } from '@/lib/r2/client';
import { activeSeedanceUploadUser } from '@/lib/seedance/upload-auth';
import {
    readSeedanceInput,
    SeedanceInputCapacityError,
    storeTemporarySeedanceInput,
} from '@/lib/seedance/temporary-inputs';

export const runtime = 'nodejs';

/**
 * Seedance 工具的参考素材上传。
 *
 * 上游需直接读取 HTTPS 素材。已配置 R2 的环境沿用原有链接，
 * 其余环境在单实例 Portal 中保存一小时，读取凭证仅在 query 中传递。
 */
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const AUDIO_MAX_BYTES = 15 * 1024 * 1024;
const FORM_MAX_BYTES = IMAGE_MAX_BYTES + 64 * 1024;
const PRIVATE_HEADERS = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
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
function matchesMediaType(bytes: Buffer, mime: string) {
    if (bytes.length < 12) return false;
    const header = bytes.toString('latin1', 0, 12);
    switch (mime) {
        case 'image/bmp':
            return isBmp(bytes);
        case 'image/gif':
            return /^GIF8[79]a/.test(header);
        case 'image/tiff':
            return header.startsWith('II*\0') || header.startsWith('MM\0*');
        case 'audio/aac':
            return (bytes.readUInt16BE() & 0xfff6) === 0xfff0 || header.startsWith('ADIF');
        case 'audio/flac':
            return header.startsWith('fLaC');
        case 'audio/m4a':
        case 'audio/mp4':
        case 'audio/x-m4a':
            return readFtyp(bytes) !== null && bytes.includes('soun') && !bytes.includes('vide');
        case 'audio/mp3':
        case 'audio/mpeg':
            return header.startsWith('ID3') || ((bytes.readUInt16BE() & 0xffe0) === 0xffe0 && (bytes[1] & 6) !== 0);
        case 'audio/ogg':
            return header.startsWith('OggS');
        case 'audio/wav':
        case 'audio/wave':
        case 'audio/x-wav':
            return bytes.length >= 44 && header.startsWith('RIFF') && header.endsWith('WAVE');
        case 'audio/webm':
            return bytes.readUInt32BE() === 0x1a45dfa3 && bytes.subarray(0, 4096).includes('webm');
        default:
            return `image/${sniffImageBytes(bytes)}` === (mime === 'image/jpg' ? 'image/jpeg' : mime);
    }
}

function jsonError(status: number, message: string) {
    return NextResponse.json({ error: { message } }, { status, headers: PRIVATE_HEADERS });
}

export async function POST(req: NextRequest) {
    const auth = req.headers.get('authorization') || '';
    if (!auth) return jsonError(401, '缺少 API Key');

    let userId: string | null;
    try {
        userId = await activeSeedanceUploadUser(auth);
    } catch {
        return jsonError(503, '暂时无法验证 API Key，请稍后重试');
    }
    if (!userId) return jsonError(401, 'API Key 无效');

    if (!req.body || !req.headers.get('content-type')?.toLowerCase().startsWith('multipart/form-data;'))
        return jsonError(400, '需要 multipart/form-data');
    if (Number(req.headers.get('content-length')) > FORM_MAX_BYTES) return jsonError(413, '上传请求过大');
    let total = 0;
    let form: FormData;
    try {
        const limited = req.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                    total += chunk.byteLength;
                    if (total > FORM_MAX_BYTES) throw new Error('Upload too large');
                    controller.enqueue(chunk);
                },
            }),
        );
        form = await new Response(limited, { headers: req.headers }).formData();
    } catch {
        if (total > FORM_MAX_BYTES) return jsonError(413, '上传请求过大');
        return jsonError(400, '需要 multipart/form-data');
    }
    const file = form.get('file');
    if (
        !(file instanceof File) ||
        form.getAll('file').length !== 1 ||
        Array.from(form.keys()).some((key) => key !== 'file')
    ) {
        return jsonError(400, '请上传一个素材文件');
    }

    const mime = (file.type || '').split(';', 1)[0].trim().toLowerCase();
    const isImage = IMAGE_MIME.has(mime);
    const isAudio = AUDIO_MIME.has(mime);
    if (!isImage && !isAudio) return jsonError(400, '仅支持常见图片或音频格式');
    const maxBytes = isImage ? IMAGE_MAX_BYTES : AUDIO_MAX_BYTES;
    if (file.size <= 0) return jsonError(400, '文件不能为空');
    if (file.size > maxBytes) return jsonError(400, isImage ? '图片不能超过 20MB' : '音频不能超过 15MB');

    try {
        let bytes: Buffer = Buffer.from(await file.arrayBuffer());
        if (!matchesMediaType(bytes, mime)) return jsonError(400, '素材格式与文件内容不符');
        let contentType = mime;
        if (isImage) {
            const normalized = await normalizeReferenceImage(bytes, mime);
            bytes = normalized.buf;
            contentType = normalized.mime;
        }
        if (bytes.length > maxBytes) return jsonError(400, isImage ? '图片不能超过 20MB' : '音频不能超过 15MB');

        const useR2 =
            process.env.R2_ACCOUNT_ID &&
            process.env.R2_ACCESS_KEY_ID &&
            process.env.R2_SECRET_ACCESS_KEY &&
            process.env.R2_BUCKET_NAME &&
            process.env.R2_PUBLIC_URL;
        if (!useR2) {
            const input = await storeTemporarySeedanceInput(userId, bytes, contentType);
            return NextResponse.json(
                { ...input, content_type: contentType, bytes: bytes.length },
                { headers: PRIVATE_HEADERS },
            );
        }

        const key = `seedance-input/${randomUUID()}`;
        const url = await uploadImage(key, bytes, contentType);
        try {
            if (new URL(url).protocol !== 'https:') throw new Error('public URL must use HTTPS');
        } catch {
            return jsonError(503, '参考素材公开地址配置无效，请联系管理员');
        }
        return NextResponse.json({ url, content_type: contentType, bytes: bytes.length }, { headers: PRIVATE_HEADERS });
    } catch (e) {
        if (e instanceof SeedanceInputCapacityError) return jsonError(429, '临时素材空间已满，请稍后再试');
        return jsonError(503, '参考素材存储暂不可用，请稍后重试');
    }
}

export async function GET(req: NextRequest) {
    try {
        const input = await readSeedanceInput(req.nextUrl.searchParams, req.method === 'HEAD');
        if (input) {
            return new NextResponse(input.body, {
                headers: { ...PRIVATE_HEADERS, 'content-type': input.mime, 'content-length': String(input.size) },
            });
        }
    } catch {
        // A concurrent cleanup or container replacement also invalidates this capability.
    }
    return new NextResponse(null, { status: 404, headers: PRIVATE_HEADERS });
}
export const HEAD = GET;
