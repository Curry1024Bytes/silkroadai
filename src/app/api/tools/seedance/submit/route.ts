import { NextRequest, NextResponse } from 'next/server';

import { PORTAL_SELF_V1_BASE } from '@/lib/seedance/tools-proxy-base';
import { isSeedanceInputUsable, isTemporarySeedanceInput } from '@/lib/seedance/temporary-inputs';
import { activeSeedanceUploadUser } from '@/lib/seedance/upload-auth';

/**
 * Seedance 测试工具 — 提交代理(同源,绕浏览器 CORS)。
 * 客户在工具里填自己的 key → 本路由原样转发到【portal /v1 代理】(不是 new-api 直连,
 * 原因见 tools-proxy-base.ts:seedance-cn 的拦截/门控/自扣计费都在代理层),key 仅服务端中转。
 * 不加任何限流(运营策略)。本路由不持久化请求体。无 R2 时，参考文件由上传路由保存为有时效的
 * 私有临时文件，并在提交前核对文件仍属于当前 Key 对应账户。
 */
const BASE = PORTAL_SELF_V1_BASE;

// The tool supports several JSON formats, including manually edited nested references.
function temporaryInputs(body: string) {
    const urls = new Set<string>();
    JSON.parse(body, (_key, value: unknown) => {
        if (typeof value === 'string' && isTemporarySeedanceInput(value.trim())) urls.add(value.trim());
        return value;
    });
    return urls;
}

export async function POST(req: NextRequest) {
    const auth = req.headers.get('authorization') || '';
    if (!auth) return NextResponse.json({ error: '缺少 API Key' }, { status: 401 });
    const body = await req.text();
    let uploads: Set<string>;
    try {
        uploads = temporaryInputs(body);
    } catch {
        return NextResponse.json({ error: { message: '请求 JSON 无效' } }, { status: 400 });
    }
    if (uploads.size) {
        try {
            const userId = await activeSeedanceUploadUser(auth);
            if (!userId) return NextResponse.json({ error: { message: 'API Key 无效' } }, { status: 401 });
            for (const url of uploads) {
                if (!(await isSeedanceInputUsable(url, userId))) {
                    return NextResponse.json(
                        { error: { message: '参考素材已过期或不可用，请重新上传' } },
                        { status: 400 },
                    );
                }
            }
        } catch {
            return NextResponse.json({ error: { message: '暂时无法核对参考素材，请稍后重试' } }, { status: 503 });
        }
    }
    try {
        const up = await fetch(`${BASE}/v1/videos`, {
            method: 'POST',
            headers: { Authorization: auth, 'Content-Type': 'application/json' },
            body,
        });
        return new NextResponse(await up.text(), {
            status: up.status,
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (e) {
        return NextResponse.json({ error: { message: `上游不可达: ${String(e)}` } }, { status: 502 });
    }
}
