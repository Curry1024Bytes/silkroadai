/**
 * /docs SSR smoke (W7 D4 PR-G — Tier 2).
 *
 * The /docs page is server-rendered with no client JS. Same
 * react-dom/server pattern used elsewhere — assert key copy +
 * structural anchors so a reader can verify the contract surface
 * without spinning up the dev server.
 *
 * Coverage:
 *   - Header chrome (logo + nav)
 *   - 通用配置 box surfaces both base URLs + /keys + /models links
 *   - 6 agent sections all present with the expected anchor IDs
 *   - Each agent section has its official-docs link with the right URL
 *   - Code snippets contain the right base URLs (verified live: /v1
 *     for OpenAI, root for Anthropic) and the W7 sample model names
 */
import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/partner/display-api', () => ({ docsDisplay: async () => ({ origin: 'https://api.llmroute.club' }) }));
import { renderToString } from 'react-dom/server';
import DocsPage from '@/app/docs/page';
import { DocsContent } from '@/app/docs/docs-content';
import WorkspaceDocsPage from '@/app/(authenticated)/workspace/docs/page';

describe('/docs page — header + chrome', () => {
    it('renders the brand <Logo /> and main heading 集成文档', async () => {
        const html = renderToString(await DocsPage());
        expect(html).toMatch(/<img[^>]*alt="LLmRoute"/);
        expect(html).toContain('集成文档');
    });

    it('uses the same Base URL for the common configuration card', async () => {
        const html = renderToString(await DocsPage());
        expect(html).toMatch(/>API Base URL<\/dt><dd[^>]*>https:\/\/api\.llmroute\.club<\/dd>/);
    });

    it('links to /portal/register, /keys, /models from the chrome', async () => {
        const html = renderToString(await DocsPage());
        expect(html).toMatch(/href="\/portal\/register"/);
        expect(html).toMatch(/href="\/keys"/);
        expect(html).toMatch(/href="\/models"/);
    });

    it('renders the ← 返回 affordance above the h1 (back-to-previous-page)', async () => {
        const html = renderToString(await DocsPage());
        // Now a <BackButton> (browser back) instead of a fixed href="/" link.
        expect(html).toContain('返回');
        expect(html).toMatch(/<button[^>]*>[\s\S]*返回/);
    });
});

describe('/workspace/docs page — authenticated chrome', () => {
    it('renders embedded docs without the public header and keeps model links in the workspace', async () => {
        const html = renderToString(await WorkspaceDocsPage());
        expect(html).toContain('DOCUMENTATION');
        expect(html).not.toMatch(/<img[^>]*alt="LLmRoute"/);
        expect(html).not.toContain('<span aria-hidden="true">←</span><span>返回</span>');
        expect(html).toMatch(/href="\/workspace\/models"/);
    });
});

describe('/docs page — 6 agent sections', () => {
    it('all 8 anchor sections render with the right IDs (toc consistency)', async () => {
        const html = renderToString(await DocsPage());
        // PR-S inserted a Gemini section (anchor=gemini) between node-sdk
        // and errors. Errors stays last; section count = 8.
        for (const id of ['cursor', 'cline', 'continue', 'claude-code', 'python-sdk', 'node-sdk', 'gemini', 'errors']) {
            expect(html, `section #${id} present`).toMatch(new RegExp(`<section[^>]*id="${id}"`));
        }
    });

    it('TOC list links to all 8 anchors via #', async () => {
        const html = renderToString(await DocsPage());
        for (const id of ['cursor', 'cline', 'continue', 'claude-code', 'python-sdk', 'node-sdk', 'gemini', 'errors']) {
            expect(html, `TOC #${id} link present`).toMatch(new RegExp(`href="#${id}"`));
        }
    });

    it('every agent section links to its official docs URL', async () => {
        const html = renderToString(await DocsPage());
        // Each URL is one we WebFetched + verified during pre-build research.
        // If any of these break, search engines + customers may follow stale
        // links; the test surfaces the breakage at PR time.
        const officialUrls = [
            'https://cursor.com/docs',
            'https://docs.cline.bot',
            'https://docs.continue.dev',
            'https://code.claude.com/docs/en/env-vars',
            'https://github.com/openai/openai-python',
            'https://github.com/openai/openai-node',
        ];
        for (const u of officialUrls) {
            expect(html, `official docs link for ${u}`).toContain(`href="${u}"`);
        }
    });
});

describe('/docs page — code snippets ground-truthed', () => {
    it('Claude Code section names ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN env vars', async () => {
        const html = renderToString(await DocsPage());
        // Both env vars verified against the official Claude Code docs
        // during pre-build research. Verbatim-quoted env var names are
        // the API contract we depend on.
        expect(html).toContain('ANTHROPIC_BASE_URL');
        expect(html).toContain('ANTHROPIC_AUTH_TOKEN');
    });

    it('Python SDK snippet uses base_url (snake_case) + api_key', async () => {
        const html = renderToString(await DocsPage());
        // Verified against github.com/openai/openai-python during pre-build
        // research — the Python SDK constructor uses snake_case `base_url`
        // and `api_key`.
        expect(html).toContain('base_url=&quot;https://api.llmroute.club&quot;');
        expect(html).toContain('api_key=');
        expect(html).toContain('from openai import OpenAI');
    });

    it('Node SDK snippet uses baseURL (camelCase) + apiKey', async () => {
        const html = renderToString(await DocsPage());
        // Verified against github.com/openai/openai-node — the Node SDK
        // constructor uses camelCase `baseURL` + `apiKey`.
        expect(html).toMatch(/baseURL:\s*(?:&quot;|&#x27;)https:\/\/api\.llmroute\.club(?:&quot;|&#x27;)/);
        expect(html).toContain('apiKey:');
        // React renderToString escapes single quotes in text content as
        // &#x27; — match either form for robustness across React minor
        // versions.
        expect(html).toMatch(/import OpenAI from\s*(?:'|&#x27;)openai(?:'|&#x27;);/);
    });

    it('sample models reflect W7 SKUs (claude-sonnet-4-6 + gpt-5.4)', async () => {
        const html = renderToString(await DocsPage());
        expect(html).toContain('claude-sonnet-4-6');
        expect(html).toContain('gpt-5.4');
    });
});

describe('/docs page — W7 D4 PR-H Tier B common-errors section', () => {
    it('renders the 常见错误码 heading and Portal error codes', async () => {
        const html = renderToString(await DocsPage());
        expect(html).toContain('常见错误码');
        // Keep the LLmRoute image/API contract codes.
        expect(html).toContain('invalid_api_key');
        expect(html).toContain('insufficient_quota');
        expect(html).toContain('moderation_blocked');
    });

    it('links insufficient_user_quota to the recharge surface (/balance + /pay)', async () => {
        const html = renderToString(await DocsPage());
        // Customer who hits the quota error should be one click from
        // either checking their balance or recharging.
        expect(html).toMatch(/href="\/balance"/);
        expect(html).toMatch(/href="\/pay"/);
    });

    it('explains that body error.code is the source of truth (not HTTP status)', async () => {
        const html = renderToString(await DocsPage());
        // Critical hint — the W7 D4 PR-H Tier B doc fallback exists
        // precisely because we haven't rewritten HTTP 403 → 402 yet.
        // Customers must read body.error.code to disambiguate.
        expect(html).toContain('error.code');
    });
});

describe('/docs page — page-level metadata', () => {
    it('exposes a Chinese title + description in the metadata export', async () => {
        const mod = await import('@/app/docs/page');
        const meta = await mod.generateMetadata();
        expect(meta.title).toContain('集成文档');
        expect(typeof meta.description).toBe('string');
        expect((meta.description as string).length).toBeGreaterThan(20);
    });
});

describe('/docs page — W10 API 契约三件套(流式契约 / 模型目录 / key 自查)', () => {
    const html = renderToString(<DocsContent />);

    it('第 09 章追加流式契约:keep-alive 注释 + 流中断错误帧 + finish_reason 标准集', async () => {
        expect(html).toContain('keep-alive');
        expect(html).toContain('upstream_stream_interrupted');
        expect(html).toContain('finish_reason');
        // 标准集里的 error 语义(流中断)必须在表里
        expect(html).toContain('content_filter');
    });

    it('第 18 章 模型目录:anchor + silkroadai 字段 + 标记头 + 档次价格语义', async () => {
        expect(html).toContain('id="api-models-catalog"');
        expect(html).toContain('silkroadai');
        expect(html).toContain('X-Silkroadai-Enriched');
        expect(html).toContain('input_usd_per_1m');
        expect(html).toContain('output_usd_per_1m');
        expect(html).toContain('per_image_usd');
        expect(html).toContain('旧版 cny 字段仍可用');
        expect(html).toContain('context_window');
    });

    it('第 19 章 Key 自查:anchor + 账户级余额语义 + stale + recent_used_usd', async () => {
        expect(html).toContain('id="api-key-inspect"');
        expect(html).toContain('GET /v1/key');
        expect(html).toContain('account_balance');
        expect(html).toContain('stale');
        expect(html).toContain('recent_used_usd');
        expect(html).toContain('tier_display_name');
    });

    it('第 10 章速查表登记两个新端点(带章节指引)', async () => {
        expect(html).toContain('GET /v1/models');
        expect(html).toContain('见第 18 章');
        expect(html).toContain('见第 19 章');
    });

    it('TOC 含两个新章节入口', async () => {
        expect(html).toContain('#api-models-catalog');
        expect(html).toContain('#api-key-inspect');
        expect(html).toContain('程序化价格发现');
        expect(html).toContain('余额监控');
    });
});

describe('/docs page — 第 22 章 Batch API 批量生图(#422 OpenAI Batch 兼容)', () => {
    const html = renderToString(<DocsContent />);

    it('anchor + TOC 入口 + 第 10 章速查表登记', async () => {
        expect(html).toMatch(/<section[^>]*id="api-batch"/);
        expect(html).toContain('#api-batch');
        expect(html).toContain('批量生图');
        // 第 10 章速查表新行(带章节指引)
        expect(html).toContain('/v1/files + /v1/batches');
        expect(html).toContain('见第 22 章');
    });

    it('四步流程 + 全部管理端点在场', async () => {
        expect(html).toContain('POST /v1/files');
        expect(html).toContain('POST /v1/batches');
        expect(html).toContain('/content');
        expect(html).toContain('/cancel');
        expect(html).toContain('input_file_id');
        expect(html).toContain('output_file_id');
        expect(html).toContain('error_file_id');
    });

    it('JSONL 行格式四字段 + 示例模型(避开 default 组无渠道的 2.5)', async () => {
        expect(html).toContain('custom_id');
        // 示例只用 default 组有渠道的两个模型(2.5 在第 12 章出现属正常,不在本章示例里)
        expect(html).toContain('gemini-3.1-flash-image-preview');
        expect(html).toContain('gpt-image-2');
        // edits 行的输入图字段说明
        expect(html).toContain('/v1/images/edits');
    });

    it('限制表:20MB / 1000 行 / 5 批 / 24h / b64_json 改写 / 同步价', async () => {
        expect(html).toContain('20MB');
        expect(html).toContain('1000 行');
        expect(html).toContain('completion_window');
        expect(html).toContain('b64_json');
        expect(html).toContain('5 折');
    });

    it('状态机 + 常见错误码', async () => {
        for (const s of ['validating', 'in_progress', 'expired', 'cancelled']) {
            expect(html, `status ${s}`).toContain(s);
        }
        expect(html).toContain('unsupported_endpoint');
        expect(html).toContain('batch_limit_reached');
        expect(html).toContain('duplicate_custom_id');
        expect(html).toContain('no available');
    });
});

describe('/docs page — 第 13 章 gpt-image 流式返回(stream + partial_images,#548/#550 占位动图)', () => {
    const html = renderToString(<DocsContent />);

    it('参数表有 stream / partial_images 两行', async () => {
        expect(html).toContain('partial_images');
        expect(html).toContain('Images streaming');
    });

    it('事件表三件 + keep-alive,说明占位动图不是渐进渲染、不计费、n=1', async () => {
        for (const s of [
            'image_generation.partial_image',
            'image_generation.completed',
            'partial_image_index',
            'sequence_number',
            'keep-alive',
            'image_edit.',
            '占位动图',
            'APNG',
            '占位帧不计费',
        ])
            expect(html, s).toContain(s);
    });

    it('curl -N 与 Python SDK 流式示例', async () => {
        expect(html).toContain('curl -N');
        expect(html).toContain('stream=True');
        expect(html).toContain('partial_images=2');
    });
});

describe('/docs page — 第 24 章 火山方舟原生接口(Seedance 视频)', () => {
    const html = renderToString(<DocsContent />);

    it('章节与目录锚点都在,客户 Base URL 指向平台 /api/v3', async () => {
        expect(html).toMatch(/<section[^>]*id="ark-native-video"/);
        expect(html).toMatch(/href="#ark-native-video"/);
        expect(html).toContain('https://api.llmroute.club/api/v3');
        expect(html).toContain('/contents/generations/tasks');
        expect(html).not.toContain('token.xinhankr.com');
    });

    it('列出四个对客模型名,不出现上游模型名', async () => {
        for (const m of [
            'doubao-seedance-2-5-260628',
            'doubao-seedance-2-0-260128',
            'doubao-seedance-2-0-fast-260128',
            'doubao-seedance-2-0-mini-260615',
        ])
            expect(html, m).toContain(m);
        expect(html).not.toContain('artsdance');
    });

    it('写明接口行为:task_ 任务号、不支持 callback_url、签名链接过期', async () => {
        expect(html).toContain('task_xxx');
        expect(html).toContain('callback_url');
        expect(html).toContain('24 小时后过期');
        expect(html).toContain('volcenginesdkarkruntime');
    });

    it('Seedance 客户章节使用平台措辞,不展示服务商地址或“上游”字样', async () => {
        for (const id of ['seedance', 'seedance-overseas', 'seedance-cn', 'ark-native-video']) {
            const start = html.indexOf(`<section id="${id}"`);
            const end = html.indexOf('</section>', start);
            const section = html.slice(start, end);
            expect(section, id).not.toContain('上游');
            expect(section, id).not.toContain('xinhankr');
            expect(section, id).not.toContain('artsdance');
        }

        const start = html.indexOf('<section id="ark-native-video"');
        const end = html.indexOf('</section>', start);
        const section = html.slice(start, end);
        expect(section).toContain('https://api.llmroute.club/api/v3');
        expect(section).toContain('Ark(base_url=&quot;https://api.llmroute.club&quot;');
        expect(section).toContain('LLmRoute API');
    });
});

describe('/docs page — SD特惠按秒视频', () => {
    const html = renderToString(<DocsContent />);
    const section = html.match(/<section id="sd-special-video"[\s\S]*?<\/section>/)?.[0] ?? '';

    it('links from the TOC and API quick reference and renders in the workspace', async () => {
        expect(html.match(/href="#sd-special-video"/g)).toHaveLength(2);
        expect(section).toContain('href="/models"');
        const workspace = renderToString(await WorkspaceDocsPage());
        expect(workspace.match(/<section id="sd-special-video"[\s\S]*?<\/section>/)?.[0]).toContain(
            'href="/workspace/models"',
        );
    });

    it('shows customer endpoints, billing, and discovery instructions', () => {
        for (const text of [
            'https://api.llmroute.club/v1/videos',
            'POST /v1/videos',
            'GET /v1/videos/{id}',
            'GET /v1/videos/{id}/content',
            'href="/keys"',
            'Authorization: Bearer $LLMROUTE_API_KEY',
            'queued',
            'in_progress',
            'completed',
            'failed',
            '下载 MP4',
            'GET /v1/models',
            '超时不要自动重发提交',
            '任务终态的实扣或退款以用量账单为准',
        ]) {
            expect(section, text).toContain(text);
        }
        expect(section).not.toMatch(/aigasapi\.com|metadata\.url|out_task_id/);
    });

    it('documents only the five public IDs and includes resolution and reference patterns', () => {
        const rows = section.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] ?? '';
        expect(rows.match(/<tr\b/g)).toHaveLength(5);
        for (const id of ['sd-2-mini', 'sd-2-fast', 'sd-2-vip', 'sd-2.5', 'sd-2.5-flash']) {
            expect(rows, id).toContain(`>${id}</td>`);
        }
        expect(rows.match(/<tr[^>]*>.*?1080p.*?<\/tr>/g)).toHaveLength(1);
        expect(section).not.toMatch(/-novideo|官方版|限时特价|sd-2-mini-480/);
        for (const material of ['@image1', '@video1', '@audio1', 'first_frame', 'last_frame']) {
            expect(section, material).toContain(material);
        }
        expect(section).toContain('参考视频选计费档');
    });

    it('documents the submission envelope and legacy fields without promising provider identifiers', () => {
        for (const text of [
            '提交响应示例',
            'created_at',
            'watermark',
            '旧版请求字段',
            'seconds',
            'ratio',
            'orientation',
            'landscape',
            'portrait',
            'square',
            'videos',
            '非空时使用有参考视频档',
            '会返回 HTTP 400',
        ]) {
            expect(section, text).toContain(text);
        }
    });

    it('renders comparable request examples, task outcomes, and troubleshooting', () => {
        for (const text of [
            '无参考素材 · 无参考视频档',
            '仅参考图 · 无参考视频档',
            '仅参考视频 · 有参考视频档',
            '查询响应示例 · 已完成',
            '查询响应示例 · 生成失败',
            'video_generation_failed',
            '无参考视频允许时长（秒）',
            '素材与画幅限制',
            '30 MiB',
            '100 MiB',
            'model_not_found',
            'invalid_request_error',
        ]) {
            expect(section, text).toContain(text);
        }
    });

    it('shows the expanded model list and unavailable video reference combination only when enabled', () => {
        vi.stubEnv('PORTAL_SD_EXPANDED_MODELS_ENABLED', 'true');
        try {
            const expanded =
                renderToString(<DocsContent />).match(/<section id="sd-special-video"[\s\S]*?<\/section>/)?.[0] ?? '';
            const rows = expanded.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] ?? '';
            expect(rows.match(/<tr\b/g)).toHaveLength(10);
            expect(rows.replace(/<!-- -->/g, '')).toContain('4k 不支持');
            expect(expanded).toContain('官方版和限时特价同一分辨率下有无参考视频同价');
        } finally {
            vi.unstubAllEnvs();
        }
    });
});
