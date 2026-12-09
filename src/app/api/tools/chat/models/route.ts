import { NextRequest, NextResponse } from 'next/server';
import { categorizeByType, HIDDEN_MODELS } from '@/lib/models/categorize';
import { PORTAL_SELF_V1_BASE } from '@/lib/seedance/tools-proxy-base';

// 工具 — 对话模型列表(用客户 key 拉 /v1/models,只回 chat/vision 类)。

const CONVERSATIONAL_ENDPOINTS = new Set(['openai', 'openai-response', 'anthropic', 'gemini']);

export async function GET(req: NextRequest) {
    const auth = req.headers.get('authorization') || '';
    if (!auth) return NextResponse.json({ error: '缺少 API Key' }, { status: 401 });
    let up: Response;
    try {
        up = await fetch(`${PORTAL_SELF_V1_BASE}/v1/models`, { headers: { Authorization: auth } });
    } catch (e) {
        return NextResponse.json({ error: { message: `上游不可达: ${String(e)}` } }, { status: 502 });
    }
    const text = await up.text();
    if (!up.ok) return new NextResponse(text, { status: up.status, headers: { 'Content-Type': 'application/json' } });
    let ids: string[];
    try {
        const d = JSON.parse(text) as {
            data?: Array<{ id?: string; supported_endpoint_types?: string[] }>;
        };
        if (!Array.isArray(d.data)) throw new Error('Invalid model list');
        ids = d.data
            .filter((entry) => {
                if (!entry || typeof entry.id !== 'string' || !entry.id) return false;
                const endpoints = entry.supported_endpoint_types;
                return (
                    !Array.isArray(endpoints) ||
                    !endpoints.length ||
                    endpoints.some((endpoint) => CONVERSATIONAL_ENDPOINTS.has(endpoint))
                );
            })
            .map((entry) => entry.id as string);
    } catch {
        return NextResponse.json({ error: { message: '模型列表解析失败' } }, { status: 502 });
    }
    const chat = [...new Set(ids)]
        .filter((id) => !HIDDEN_MODELS.has(id))
        .filter((id) => {
            const t = categorizeByType(id);
            return t === 'chat' || t === 'vision';
        })
        .sort();
    return NextResponse.json({ models: chat });
}
