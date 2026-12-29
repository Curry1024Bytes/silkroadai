#!/usr/bin/env python3
"""Apply the LLmRoute managed model integration to the pinned Toonflow source."""
import json
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
PINNED_SHA = "2112d7cd65374d11ce67f64790705618c261f597"


def replace_once(text, old, new):
    if text.count(old) != 1:
        raise RuntimeError(f"Expected a unique patch anchor: {old[:100]!r}")
    return text.replace(old, new)


# Size labels and aspect ratios are independent controls in Toonflow. Every
# combination maps to explicit, valid GPT Image pixel dimensions.
VARIABLE_IMAGE_SIZES = {
    "1K": {"1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536", "16:9": "1280x720", "9:16": "720x1280"},
    "2K": {"1:1": "2048x2048", "3:2": "1920x1280", "2:3": "1280x1920", "16:9": "2048x1152", "9:16": "1152x2048"},
    "4K": {"1:1": "2880x2880", "3:2": "3456x2304", "2:3": "2304x3456", "16:9": "3840x2160", "9:16": "2160x3840"},
}
QUALITY_2 = ["low", "medium", "high"]
QUALITY_25 = QUALITY_2 + ["xhigh", "max"]
IMAGE_SPECS = {
    "gpt-image-2": {"sizes": VARIABLE_IMAGE_SIZES, "qualities": QUALITY_2},
    "gpt-image-2.5-flare": {"sizes": VARIABLE_IMAGE_SIZES, "qualities": QUALITY_25},
    "gpt-image-2.5-sunburst": {"sizes": VARIABLE_IMAGE_SIZES, "qualities": QUALITY_25},
    "gpt-image-2-1k": {"sizes": {"1024x1024": {"1:1": "1024x1024"}}, "qualities": QUALITY_2},
    "gpt-image-2-2k": {"sizes": {"2048x2048": {"1:1": "2048x2048"}}, "qualities": QUALITY_2},
    "gpt-image-2-4k": {"sizes": {"3840x2160": {"16:9": "3840x2160"}}, "qualities": QUALITY_2},
}


def image_definitions():
    return [
        {
            "id": model,
            "label": model,
            "type": "image",
            "mode": ["text", "singleImage"],
            "imageSizes": list(spec["sizes"]),
            "imageRatios": list(next(iter(spec["sizes"].values()))),
            "rules": [{
                "type": "select",
                "field": "quality",
                "title": "画质",
                "value": "low",
                "options": [{"label": quality, "value": quality} for quality in spec["qualities"]],
            }],
        }
        for model, spec in IMAGE_SPECS.items()
    ]


def configure_hosted_images(source):
    source = replace_once(
        source,
        "type ImageRequest = MediaRequest & {",
        "type ImageRequest = MediaRequest & {\n    other?: Record<string, unknown>;",
    )
    helper = (HERE / "image-parameters.ts.txt").read_text()
    helper = replace_once(helper, "__IMAGE_SPECS__", json.dumps(IMAGE_SPECS, ensure_ascii=False))
    source = replace_once(source, "// Toonflow's provider loader requires a default object literal.", helper + "\n// Toonflow's provider loader requires a default object literal.")
    start = source.index("        {\n            id: 'gpt-image-2-1k',", source.index("    models: ["))
    end = source.index("    ],\n    async generateImage", start)
    definitions = ",\n".join("        " + json.dumps(model, ensure_ascii=False) for model in image_definitions())
    source = source[:start] + definitions + ",\n" + source[end:]
    start = source.index("        if (request.model !== 'gpt-image-2-1k')")
    end = source.index("        if ((request.images?.length", start)
    source = source[:start] + "        const parameters = imageParameters(request);\n" + source[end:]
    source = replace_once(source, """            ...(request.quality ? { quality: request.quality } : {}),
            ...(request.outputFormat ? { output_format: request.outputFormat } : {}),""", """            ...parameters,
            n: 1,
            ...(request.outputFormat ? { output_format: request.outputFormat } : {}),""")
    return source


def configure_hosted_audio(source):
    source = replace_once(source, "type Task = { kind: 'image' | 'video';", "type Task = { kind: 'image' | 'video' | 'audio';")
    source = replace_once(source, "if (kind !== 'image' && kind !== 'video')", "if (kind !== 'image' && kind !== 'video' && kind !== 'audio')")
    source = replace_once(source, "    async generateVideo(", (HERE / "audio.ts.txt").read_text() + "    async generateVideo(")
    source = replace_once(source, "const path = (image ? '/images/tasks/' : '/videos/')", "const path = (image ? '/images/tasks/' : task.kind === 'audio' ? '/audio/generations/' : '/videos/')")
    source = replace_once(source, "if (!image && status === 'completed') return downloadVideo(context, path, key);", "if (!image && status === 'completed') return downloadMedia(context, path, key, task.kind === 'audio');")
    source = replace_once(source, "async function downloadVideo(context: ProviderContext, path: string, key: string)", "async function downloadMedia(context: ProviderContext, path: string, key: string, audio: boolean)")
    source = replace_once(source, "apiUrl + path + '/content'", "apiUrl + path + (audio ? '/artifacts/audio' : '/content')")
    source = replace_once(source, "Accept: 'video/mp4'", "Accept: audio ? 'audio/*' : 'video/mp4'")
    source = replace_once(source, "if (mimeType !== 'video/mp4' && mimeType !== 'application/octet-stream')", "if (!mimeType || (audio ? !mimeType.startsWith('audio/') : mimeType !== 'video/mp4' && mimeType !== 'application/octet-stream'))")
    source = replace_once(source, "mediaType: 'video' as const,\n            mimeType: 'video/mp4',", "mediaType: audio ? 'audio' as const : 'video' as const,\n            mimeType: audio ? mimeType : 'video/mp4',")
    start = source.index("async function downloadMedia(")
    end = source.index("async function waitForTask(")
    return source[:start] + source[start:end].replace("视频", "媒体").replace("MP4 媒体", "预期格式的媒体") + source[end:]


def managed_media_source():
    source = (HERE.parent / "llmRoute.ts").read_text()
    source = replace_once(source, "https://api.llmroute.club/v1", "http://127.0.0.1:39101/v1")
    source = replace_once(source, "saveTaskData?: (data: Task)", "saveTaskData?: (data: Task | {kind: Task['kind']; submissionId: string})")
    source = replace_once(source, "    let response: Response;\n    try {\n        response = await context.tool.fetch(apiUrl + path, {", """    // A local checkpoint is durable before the chargeable request begins. The Portal
    // records this UUID and allows poll-only recovery even when this response is lost.
    const submissionId = crypto.randomUUID();
    await context.saveTaskData?.({ kind, submissionId });
    let response: Response;
    try {
        response = await context.tool.fetch(apiUrl + path, {""")
    source = replace_once(source, "            body: JSON.stringify(payload),", "            body: JSON.stringify({ ...payload, studio_submission_id: submissionId }),")
    source = replace_once(source, "        const id = taskId(payload.taskId);\n        if ((kind !== 'image' && kind !== 'video') || !id) throw new Error('LLmRoute 恢复任务缺少有效的任务 ID。');", """        if (kind !== 'image' && kind !== 'video') throw new Error('LLmRoute 恢复任务缺少有效的任务类型。');
        let id = taskId(payload.taskId);
        if (!id && typeof payload.submissionId === 'string' && /^[a-f0-9-]{36}$/.test(payload.submissionId)) {
            const submission = await readTask(this, '/studio-submissions/' + payload.submissionId, keyFor());
            if (submission.kind === kind) id = taskId(submission.task_id);
            if (submission.kind === kind && submission.task_id === null && submission.submission_outcome === 'rejected') {
                throw Object.assign(new Error('原生成请求已被拒绝（HTTP ' + submission.status_code + '）。'), {
                    code: 'MEDIA_TASK_FAILED', status: submission.status_code,
                });
            }
            if (!id) throw new Error('LLmRoute 原提交暂未获得任务 ID，请核对原节点输出及“设置 → 账号与余额 → 消费记录”，避免重复提交。提交 ID ' + payload.submissionId);
            await this.saveTaskData?.({ kind, taskId: id });
        }
        if (!id) throw new Error('LLmRoute 恢复任务缺少有效的任务 ID。');""")
    start = source.index("function keyFor(")
    end = source.index("function deadline(", start)
    source = source[:start] + "function keyFor(): string {\n    return 'llmroute-managed';\n}\n\n" + source[end:]
    start = source.index("    readme: ")
    end = source.index("    models: [", start)
    source = (
        source[:start]
        + "    readme: 'LLmRoute 自动配置的图片、视频和音频模型，费用由平台账户统一结算。',\n"
        + source[end:]
    )
    source = source.replace("keyFor(this, 'image')", "keyFor()").replace("keyFor(this, 'video')", "keyFor()").replace("keyFor(this, kind)", "keyFor()")
    start = source.index("function imageAssets(")
    end = source.index("async function downloadVideo(", start)
    source = source[:start] + (HERE / "image-assets.ts.txt").read_text() + "\n" + source[end:]
    source = replace_once(source, "    let response = await get(\n        context,\n        contentUrl,", "    const response = await get(\n        context,\n        contentUrl,")
    start = source.index("    if (redirectStatuses.includes(response.status)) {")
    end = source.index("    if (!response.ok)", start)
    source = (
        source[:start]
        + """    if (redirectStatuses.includes(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('LLmRoute 视频已生成，素材尚未交付到工作台。请凭原任务 ID 查询。');
    }
"""
        + source[end:]
    )
    source = configure_hosted_images(source)
    source = configure_hosted_audio(source)
    # The hosted picker supplies the selected spec. Only Portal can authorize it.
    source = replace_once(source, "        if (request.model !== 'sd-2-mini' && !this.signWorkspaceMedia) throw new Error('请选择 sd-2-mini。');\n", "")
    start = source.index("        const resolution = request.resolution ??")
    end = source.index("        const key = keyFor();", start)
    source = source[:start] + source[end:]
    source = replace_once(source, "            duration: 4,\n            resolution,\n            aspect_ratio: '16:9',", """            duration: request.duration,
            resolution: request.resolution,
            aspect_ratio: request.ratio,""")
    source = replace_once(source, "if (image && status === 'success') return imageAssets(state.data);", "if (image && status === 'success') return imageAssets(state.data, task.taskId);")
    # Keep the OpenAI-compatible shape supplied by /videos. The bridge authorizes
    # this route and attaches the correct per-account credential on the Portal side.
    return source


MODEL_GUIDANCE = (
    "按当前账号可用的分组和模型选择，使用工具返回的 providerId 和 modelId。"
    "沿用用户已确认的分组、模型和规格，节点默认值不代表用户授权。"
    "若配置不兼容，先核对输入并说明原因，换模型或规格前须经用户确认。"
)
SOUND_GUIDANCE = "输出声音以 node:getConfig 返回的模型能力为准，仅 audio=optional 时可设置 generateAudio。"
MEDIA_GUIDANCE = f"""## 创作台模型、素材与费用
- {MODEL_GUIDANCE}
- 先用 getNodeTools 查询节点函数，再通过 nodeTools 调用。视频和音频节点先查 node:getConfig 的 referenceInputs。先处理 issue 和 missingOutputs。image 或 audio 的 source=canvas 且无冲突时，画布已提供素材，同类地址留空，提交时自动签名，无需索要公网链接。source=none 时先检查连线和来源输出，提示词标记不能代替素材。按 canvasRefs 编号引用，视频模式取 matchingModes。
- 参考音频用于输入。{SOUND_GUIDANCE}旧项目或工作流中的声音偏好也受此限制。
- 生成前说明具体方案、执行次数和费用，报价未知时说明未知，取得明确授权后再提交。结果未知时先查原节点 node:getGenerationStatus 和实际输出，禁止自动重试或新建节点重发。仅当用户明确要求放弃时才可调用 node:cancelGeneration。失败时如实说明工具返回的原因。
- 核对费用请查看“设置 → 账号与余额 → 消费记录”。仅依据实际账单说明扣费或退款，不能由节点状态推断。"""


def configure_agent_prompt(source):
    # A saved custom prompt can contain a copy of the previous default. Only
    # replace the two exact upstream fragments at read time, never user edits.
    start = source.index("- 通过工具选择文本、图片、视频或音频模型时，")
    selection = source[start:source.index("\n", start)]
    start = source.index("## 视频预扣费与失败退还")
    billing = source[start:source.index("\n\n## 项目与资料边界", start)]
    source = replace_once(source, "export const defaultSystemPrompt =", "const originalSystemPrompt =")
    marker = "export const maxSystemPromptLength"
    source = replace_once(source, marker, f'''const hostedGuidance = {json.dumps(MEDIA_GUIDANCE, ensure_ascii=False)};

function useAccountGuidance(template: string) {{
  if (!hostedEnabled()) return template;
  const prompt = template
    .replace({json.dumps(selection, ensure_ascii=False)}, "")
    .replace({json.dumps(billing, ensure_ascii=False)}, "");
  return prompt.includes(hostedGuidance) ? prompt : prompt + "\\n\\n" + hostedGuidance;
}}

export const defaultSystemPrompt = useAccountGuidance(originalSystemPrompt);
{marker}''')
    source = replace_once(source, "systemPrompt?.trim() ? systemPrompt : defaultSystemPrompt",
                          "systemPrompt?.trim() ? useAccountGuidance(systemPrompt) : defaultSystemPrompt")
    return 'import { hostedEnabled } from "@/utils/llmroute/hosted";\n' + source


def apply(root):
    if subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip() != PINNED_SHA:
        raise RuntimeError("Unexpected Toonflow revision")
    changes = {}

    def edit(relative_path, replacements):
        path = root / relative_path
        text = changes.get(path, path.read_text())
        for old, new in replacements:
            text = replace_once(text, old, new)
        changes[path] = text

    prompt = root / "apps/server/src/agent/runtime/prompt.ts"
    changes[prompt] = configure_agent_prompt(prompt.read_text())
    edit("packages/tools/canvas/src/runtime.ts", [
        ("dataKeys 仅选择 data 的自身属性。",
         "dataKeys 仅选择 data 的自身属性。视频和音频的实际输入请先用 getNodeTools 查询，再通过 nodeTools 调用 node:getConfig 查看 referenceInputs，外部地址为空时仍可能有画布素材。"),
    ])
    edit("packages/skills/canvas/SKILL.md", [
        ("未指定供应商时默认按工具返回顺序选择实际可用且满足需求的 Toonflow 模型，用户明确指定或已确认的选择优先，不能把节点自动默认值当成用户选择；没有适用的 Toonflow 模型时先说明并确认替代供应商或模型。", MODEL_GUIDANCE),
    ])
    edit("packages/skills/canvas/references/videoProduction.md", [
        ("未指定供应商时默认按工具返回顺序选择实际可用且支持所需输入、型号与规格的 Toonflow 模型，节点自动填入的默认模型不算用户指定；没有适用的 Toonflow 模型则说明并确认替代供应商或模型。", MODEL_GUIDANCE),
        ("声音默认开启并服从模型音频能力。", SOUND_GUIDANCE + "参考音频按 referenceInputs 判断，画布提供的素材无需补填地址。"),
    ])
    workflow = "packages/skills/workflow/references"
    edit(f"{workflow}/preferences.md", [
        ("生成音频默认打开（模型支持时同遍生成）", "待确认。" + SOUND_GUIDANCE),
        ("ToonFlow 供应商最新「全能图片」，分辨率取最低档", "按账号可用分组选择支持当前素材的图片模型，沿用已确认规格"),
        ("ToonFlow 供应商最新 Seedance，分辨率取最低档", "按账号可用分组选择支持当前素材的视频模型，沿用已确认规格"),
        ("生成前先试 1 条。", "试样也要先说明费用并取得用户明确授权。"),
        ("**视频生成音频：默认打开**（模型支持时同遍生成声音）。", SOUND_GUIDANCE),
        ("不要因为默认打开就省略声音块。只有唱歌镜临时关掉", "保留声音块。仅在支持切换时可按需关闭唱歌镜的声音"),
        ("ToonFlow 最新全能图片，最低分辨率", "待确认分组、图片模型与分辨率"),
        ("ToonFlow 最新 Seedance，最低分辨率", "待确认分组、视频模型与分辨率"),
        ("视频生成音频：默认打开（2026-11-26 确认）", "视频生成音频：待确认。" + SOUND_GUIDANCE),
    ])
    edit(f"{workflow}/methods/sound.md", [
        ("## 一、生成音频默认打开", "## 一、先核实生成音频能力"),
        ("，不因为默认打开就省掉声音块", ""),
        ("项目 `AGENTS.md` 的生产偏好默认打开视频的同遍音频。打开不等于不用写：", SOUND_GUIDANCE),
        ("只有唱歌镜临时关掉", "仅在支持切换时可临时关闭唱歌镜的声音"),
        ("这一镜关掉生成音频", "支持时关闭生成音频，否则后期静音"),
        ("先录轨、关生成音频、锁嘴型", "先录轨、支持时关生成音频、锁嘴型"),
    ])
    edit(f"{workflow}/methods/generationAndRevision.md", [
        ("唱歌镜临时关生成音频", "模型支持切换时可临时关闭唱歌镜的生成音频"),
        ("先录轨、关生成音频、锁嘴型", "先录轨、支持时关生成音频、锁嘴型"),
    ])
    edit(f"{workflow}/sop/musicAndMotion/musicVideo.md", [
        ("口型镜关掉生成音频", "口型镜支持切换时关掉生成音频，否则后期静音"),
    ])
    edit("apps/server/src/utils/ai/provider.ts", [
        ('import { z } from "zod";', 'import { z } from "zod";\nimport { hostedEnabled, hostedProviders } from "@/utils/llmroute/hosted";'),
        ('export function getAccountToken() {', 'export function getAccountToken() {\n  if (hostedEnabled()) return "";'),
        ('export function getConfiguredProviders() {', 'export function getConfiguredProviders() {\n  if (hostedEnabled()) return hostedProviders();'),
    ])

    edit("apps/server/src/utils/ai/index.ts", [
        ('import { createBillingUsageTracker } from "@/utils/ai/billingUsage";', 'import { createBillingUsageTracker } from "@/utils/ai/billingUsage";\nimport { refreshHostedCatalog, hostedSelection } from "@/utils/llmroute/hosted";'),
        ('export async function getConfiguredModel(providerId: string, modelId: string) {', 'export async function getConfiguredModel(providerId: string, modelId: string) {\n  await refreshHostedCatalog();'),
        ('modelId: model.id, label: model.label,', 'modelId: model.id, label: model.label, ...hostedSelection(model.id),'),
        ('export async function listAiModels() {', 'export async function listAiModels() {\n  await refreshHostedCatalog();'),
    ])

    edit("apps/server/src/routes/settings/get.ts", [
        ('import { success } from "@/lib/responseFormat";', 'import { success } from "@/lib/responseFormat";\nimport { hostedSettings } from "@/utils/llmroute/hosted";'),
        ('  res.json(success({ ...settings, multiTenantEnabled: u.multiTenant.isEnabled() }));', '  res.json(success(await hostedSettings({ ...settings, multiTenantEnabled: u.multiTenant.isEnabled() })));'),
    ])

    edit("apps/server/src/routes/settings/save.ts", [
        ('import { nodeToolPermissionsSchema } from "@toonflow/tool-canvas/runtime";', 'import { nodeToolPermissionsSchema } from "@toonflow/tool-canvas/runtime";\nimport { hostedSettings, preserveUnmanagedSettings } from "@/utils/llmroute/hosted";'),
        ('    const previousAccount = previousSettings.toonflowAccount', '    preserveUnmanagedSettings(settings, previousSettings);\n    const previousAccount = previousSettings.toonflowAccount'),
        (
            '    return { customProviders: settings.customProviders ?? [], mediaProviderConfigs: settings.mediaProviderConfigs ?? {}, toonflowProvider: settings.toonflowProvider ?? null,\n      aiModels: await u.ai.listAiModels(), nodeMenu: u.conf.get("settings.general.nodeMenu") ?? null, multiTenantEnabled: u.multiTenant.isEnabled() };',
            '    return hostedSettings({ customProviders: settings.customProviders ?? [], mediaProviderConfigs: settings.mediaProviderConfigs ?? {}, toonflowProvider: settings.toonflowProvider ?? null,\n      aiModels: await u.ai.listAiModels(), nodeMenu: u.conf.get("settings.general.nodeMenu") ?? null, multiTenantEnabled: u.multiTenant.isEnabled() });',
        ),
    ])

    edit("apps/server/src/utils/multiTenant/mode.ts", [
        ('import conf from "@/utils/conf";', 'import conf from "@/utils/conf";\nimport { hostedEnabled } from "@/utils/llmroute/hosted";'),
        ('export function isEnabled() { return conf.get("settings", {}).multiTenantEnabled === true; }',
         'export function isEnabled() { return !hostedEnabled() && conf.get("settings", {}).multiTenantEnabled === true; }'),
    ])

    # Hosted generation must have a persisted execution record even when an
    # older client omits taskId and the native Toonflow gateway is disabled.
    edit("apps/server/src/routes/ai/media/generate.ts", [
        ('import u from "@/utils";', 'import u from "@/utils";\nimport { hostedEnabled } from "@/utils/llmroute/hosted";'),
        ('const executionTaskId = u.multiTenant.modelGateway.enabled() ? randomUUID() : undefined;',
         'const executionTaskId = (hostedEnabled() || u.multiTenant.modelGateway.enabled()) ? randomUUID() : undefined;'),
        ('if (executionTaskId && controller.signal.aborted) { await u.mediaTasks.cancel(cwd, [executionTaskId], owner); return; }',
         'if (executionTaskId && controller.signal.aborted) { if (!hostedEnabled()) await u.mediaTasks.cancel(cwd, [executionTaskId], owner); return; }'),
        ('await u.mediaTasks.wait(cwd, executionTaskId, owner, controller.signal)',
         'await u.mediaTasks.wait(cwd, executionTaskId, owner, controller.signal, !hostedEnabled())'),
    ])

    edit("apps/server/src/agent/tools/index.ts", [
        ('import * as mediaTasks from "@/utils/media/tasks";', 'import * as mediaTasks from "@/utils/media/tasks";\nimport { hostedEnabled } from "@/utils/llmroute/hosted";'),
        ('if (!modelGateway.enabled()) return generateMedia(cwd, mediaType, request, signal);', 'if (!hostedEnabled() && !modelGateway.enabled()) return generateMedia(cwd, mediaType, request, signal);'),
        ('if (!actor) throw Object.assign(new Error("请先登录 Toonflow"), { status: 401 });', 'if (!actor && !hostedEnabled()) throw Object.assign(new Error("请先登录 Toonflow"), { status: 401 });'),
        ('return mediaTasks.wait(cwd, taskId, actor, signal);', 'return mediaTasks.wait(cwd, taskId, actor, signal, !hostedEnabled());'),
    ])

    edit("apps/server/src/utils/media/tasks.ts", [
        ('owner?: AuthIdentity | null, signal?: AbortSignal): Promise<GeneratedMedia[]> {', 'owner?: AuthIdentity | null, signal?: AbortSignal, cancelOnAbort = true): Promise<GeneratedMedia[]> {'),
        ('if (signal?.aborted) { await cancel(cwd, [taskId], owner); signal.throwIfAborted(); }', 'if (signal?.aborted) { if (cancelOnAbort) await cancel(cwd, [taskId], owner); signal.throwIfAborted(); }'),
        ('void cancel(cwd, [taskId], owner).catch(() => { console.warn("取消媒体任务失败"); });', 'if (cancelOnAbort) void cancel(cwd, [taskId], owner).catch(() => { console.warn("取消媒体任务失败"); });'),
    ])

    media = "apps/server/src/utils/media/provider.ts"
    edit(media, [
        ('import { createHash } from "node:crypto";', 'import { createHash, randomUUID } from "node:crypto";'),
        ('import { convertAudio } from "@/utils/media/audioProcessor";', 'import { convertAudio } from "@/utils/media/audioProcessor";\nimport { shared, signWorkspaceMedia } from "@/utils/llmroute/shared";\nimport { hostedEnabled, hostedMediaAvailable, hostedMediaLabel, hostedMediaSource, hostedVideoModels, hostedImageSpec, hostedImages, hostedAudioModels, refreshHostedCatalog } from "@/utils/llmroute/hosted";'),
        ('    AbortController, AbortSignal, setTimeout, clearTimeout,\n  }, { codeGeneration:', '    AbortController, AbortSignal, setTimeout, clearTimeout,\n    ...(hostedEnabled() ? { crypto: { randomUUID }, llmrouteImageSpec: hostedImageSpec } : {}),\n  }, { codeGeneration:'),
        ('  const provider = {\n    ...definition,', '''  const provider = {
    ...definition,
    ...(hostedEnabled() && shared ? {
      signWorkspaceMedia: async (path: string, data: string) => {
        if (typeof path !== "string" || !path || typeof data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
          invalid("工作区参考素材无效");
        }
        const bytes = Buffer.from(data, "base64");
        if (!bytes.length || bytes.length > 100 * 1024 * 1024 || bytes.toString("base64") !== data) {
          invalid("工作区参考素材无效或超过 100 MiB");
        }
        return signWorkspaceMedia(cwd, path, createHash("sha256").update(bytes).digest("hex"));
      },
    } : {}),'''),

        ('export async function getMediaProvider(id: string) {', '''export async function getMediaProvider(id: string) {
  if (hostedEnabled()) {
    if (id !== "llmRoute") invalid("当前工作台只支持 LLmRoute 统一模型供应商", 403);
    await refreshHostedCatalog();
    const info = metadata("llmRoute.ts", hostedMediaSource);
    const images = info.models.filter(model => hostedMediaAvailable(model.id)).map(model => ({ ...model, label: hostedMediaLabel(model.id) ?? model.label }));
    const models = mediaModelsSchema.parse([...images, ...hostedImages(), ...hostedVideoModels(), ...hostedAudioModels()]);
    return { ...info, models, source: hostedMediaSource };
  }'''),
        ('export async function listMediaProviders() {', '''export async function listMediaProviders() {
  if (hostedEnabled()) {
    const { source, ...provider } = await getMediaProvider("llmRoute");
    return [provider];
  }'''),
        ('export async function getMediaProviderSource(fileName: string) {', 'export async function getMediaProviderSource(fileName: string) {\n  if (hostedEnabled()) invalid("LLmRoute 模型供应商由平台统一管理", 403);'),
        ('export async function addMediaProvider(source: string, signal?: AbortSignal, allowTerminal = false) {', 'export async function addMediaProvider(source: string, signal?: AbortSignal, allowTerminal = false) {\n  if (hostedEnabled()) invalid("LLmRoute 模型供应商由平台统一管理", 403);'),
        ('export async function installAccountProvider(sources: ProviderSources, token: string, signal?: AbortSignal) {', 'export async function installAccountProvider(sources: ProviderSources, token: string, signal?: AbortSignal) {\n  if (hostedEnabled()) invalid("LLmRoute 模型供应商由平台统一管理", 403);'),
        ('export async function saveMediaProvider(fileName: string, content: string | z.infer<typeof mediaModelsSchema>, revision: string, expectedApiKey?: string, allowTerminal = false) {', 'export async function saveMediaProvider(fileName: string, content: string | z.infer<typeof mediaModelsSchema>, revision: string, expectedApiKey?: string, allowTerminal = false) {\n  if (hostedEnabled()) invalid("LLmRoute 模型供应商由平台统一管理", 403);'),
        ('export async function refreshMediaProviderModels(fileName: string, revision: string) {', 'export async function refreshMediaProviderModels(fileName: string, revision: string) {\n  if (hostedEnabled()) invalid("LLmRoute 模型供应商由平台统一管理", 403);'),
        ('export async function deleteMediaProvider(fileName: string, revision: string) {', 'export async function deleteMediaProvider(fileName: string, revision: string) {\n  if (hostedEnabled()) invalid("LLmRoute 模型供应商由平台统一管理", 403);'),
        (
            '  saveTaskData?: (data: ProviderTaskData) => Promise<void>, platformAccount = false) {\n  signal?.throwIfAborted();',
            '''  saveTaskData?: (data: ProviderTaskData) => Promise<void>, platformAccount = false) {
  if (hostedEnabled()) {
    if (source !== hostedMediaSource) invalid("当前工作台只支持 LLmRoute 统一模型供应商", 403);
    config = {};
  }
  signal?.throwIfAborted();''',
        ),
    ])
    price_signature = 'export async function getMediaPrice(directory: string | undefined, mediaType: "image" | "video" | "audio", request: MediaGenerationRequest, signal?: AbortSignal, fresh = false, videoDurations?: number[]) {'
    edit("apps/server/src/utils/media/generation.ts", [
        ('import { beginGeneration, getProviderPrice }', 'import { hostedEnabled, hostedVideoPrice, hostedAudioPrice, hostedSelection } from "@/utils/llmroute/hosted";\nimport { beginGeneration, getProviderPrice }'),
        # Hosted providers sign references first, then persist a submission ID immediately before POST.
        ('if (!task?.modelRouteCipher || submitted) throw cause;',
         'if (!task || submitted || (!task.modelRouteCipher && !hostedEnabled())) throw cause;'),
        ('task ? data => task.save({ providerData: data }) : undefined, false, modelRouteCipher);',
         '''task ? async data => {
          await task.save({ providerData: data });
          markSubmitted();
        } : undefined, false, modelRouteCipher);'''),
        ('      markSubmitted();\n      assets = type ===',
         '      if (!hostedEnabled() || !task) markSubmitted();\n      assets = type ==='),
        ('// ACT: 仅向已适配引用映射的内置供应商传递，其他第三方适配器仍接收原有公共参数。', '// ACT: 仅向已适配引用映射的供应商传递，其他第三方适配器仍接收原有公共参数。'),
        ('["toonflow", "apiMart", "metaso", "compshare"].includes(request.providerId)', '["toonflow", "apiMart", "metaso", "compshare", "llmRoute"].includes(request.providerId)'),
        ('modelId: model.id, label: model.label, type: model.type,', 'modelId: model.id, label: model.label, type: model.type, ...hostedSelection(model.id),'),
        ('supportsPrice: "supportsPrice" in provider', 'supportsPrice: hostedEnabled() ? model.type === "video" || model.type === "audio" : "supportsPrice" in provider'),
        (price_signature + '\n  signal?.throwIfAborted();', price_signature + '\n  signal?.throwIfAborted();' + """
  if (hostedEnabled() && mediaType === "audio") {
    return request.providerId === "llmRoute" ? hostedAudioPrice(request.modelId, fresh) : null;
  }
  if (hostedEnabled() && mediaType === "video") {
    return request.providerId === "llmRoute" ? hostedVideoPrice(request, fresh) : null;
  }"""),
    ])
    # The agent reads node tools directly. Report the same references the node
    # will submit, including connected media whose optional URL fields are empty.
    changes[root / "packages/nodeShared/src/hostedReferences.ts"] = (HERE / "hosted-references.ts.txt").read_text()
    edit("packages/nodeShared/package.json", [
        ('    "./useNodeGeneration":', '    "./hostedReferences": "./src/hostedReferences.ts",\n    "./useNodeGeneration":'),
    ])
    edit("packages/nodeShared/src/useNodeGeneration.ts", [
        ('import { useNode, useVueFlow }', 'import { ElMessageBox } from "element-plus";\nimport { useNode, useVueFlow }'),
        ('  async function cancelGeneration(persist = true) {',
         '''  async function abandonPending() {
    if (!pendingRecovery.value || cancelling.value) return;
    const original = savedTasks()[0];
    const confirmed = await ElMessageBox.confirm(
      "请先核对节点输出和消费记录。放弃后将停止复查，已受理的任务仍可能扣费。再次生成会另行计费。",
      "放弃原任务？",
      { confirmButtonText: "放弃原任务", cancelButtonText: "保留任务", type: "warning", closeOnClickModal: false },
    ).then(() => true, () => false);
    if (!confirmed || lifetime.signal.aborted || !pendingRecovery.value || cancelling.value) return;
    if (findNode(id) !== node || savedTasks()[0] !== original) return;
    await cancelGeneration();
  }

  async function cancelGeneration(persist = true) {'''),
        ('generateBatch, resume, cancel: cancelGeneration', 'generateBatch, resume, abandonPending, cancel: cancelGeneration'),
        ('return { status: generating.value ? "running" : status.value, outputs: outputs.value,',
         'return { status: generating.value ? "running" : status.value, pendingRecovery: pendingRecovery.value, outputs: outputs.value,'),
        ('// ACT: 失败即终态，节点回到可发送状态；卸载或画布已关闭时保留任务，重新打开后按 ID 复查。批量中其余未完成任务一并结束。',
         '// The hosted bridge can recover a pending submission by ID even after a lost response.'),
        ('    for (const task of tasks) {\n      task.state = "failed";',
         '''    const pending = tasks[0]!;
    if (savedTasks().length === 1 && pending.providerId === "llmRoute" && ownsTask(pending, context)) return;
    for (const task of tasks) {
      task.state = "failed";'''),
        ('当前节点仍有未确认的生成任务，已结束该任务，请重新生成', '当前节点有未确认的生成任务，请先复查原任务'),
        ('保存的生成任务归属无效，无法恢复，请重新生成', '保存的生成任务归属无效，请核对原画布和节点'),
        ('生成或恢复失败即结束任务，可直接重新生成；仅画布关闭时中断的任务会在重新打开后自动复查',
         'pendingRecovery 为 true 时须复查原任务，即使等待失败也不能推断生成失败。先核对原任务状态和输出，避免重复提交和扣费'),
        ('结果未知时须先核对供应商任务', '结果未知时须先查 node:getGenerationStatus 和实际输出，用户明确要求放弃后才可调用'),
        ('上次生成结果未知，可能已接单或扣费；重新生成前请先核对供应商任务。',
         '上次生成结果未知，请先核对原节点输出及“设置 → 账号与余额 → 消费记录”。确认放弃原任务后才能重新生成。'),
    ])
    edit("packages/nodeScaffold/src/nodeAi.ts", [
        ('生成任务响应无效，无法确认任务状态，请确认 Toonflow 服务端已更新后重试。',
         '生成任务响应无效，请先在原节点复查任务状态，避免重复提交。'),
    ])
    for node, quote in (("imageGenerationNode", "priceInput"), ("videoGenerationNode", "priceInput"), ("audioGenerationNode", "generationInput")):
        edit(f"packages/nodes/{node}/src/index.vue", [
            ('IconArrowUp,', 'IconArrowUp, IconRefresh,'),
            ('running ? IconPlayerStop : IconArrowUp', 'running ? IconPlayerStop : pendingRecovery ? IconRefresh : IconArrowUp'),
            (f'<mediaPrice v-if="{quote}" :quote="mediaQuote" />',
             '''<el-button v-if="pendingRecovery" text size="small" :disabled="cancelling || deleting || uploading"
              @click.stop="generationState.abandonPending().catch(error => showNodeError(error, '放弃原任务失败'))">放弃原任务</el-button>
            ''' + f'<mediaPrice v-else-if="{quote}" :quote="mediaQuote" />'),
        ])
    edit("packages/nodes/imageGenerationNode/src/index.vue", [
        ('import { useNodeReferences }',
         'import { checkReferenceMarkers } from "@toonflow/node-shared/hostedReferences";\nimport { useNodeReferences }'),
        ('  if (references.some(item => item.value === undefined))',
         '''  if (!data.value.inpaint) checkReferenceMarkers(selectedModel.value, data.value.prompt, refList.value);
  if (references.some(item => item.value === undefined))'''),
    ])
    for node in ("videoGenerationNode", "audioGenerationNode"):
        edit(f"packages/nodes/{node}/src/index.vue", [
            ('import { useNodeReferences }',
             'import { checkHostedUpdates, hostedReferences } from "@toonflow/node-shared/hostedReferences";\nimport { useNodeReferences }'),
            ('function getConfig() {\n  return {',
             '''function getConfig() {
  const referenceInputs = hostedReferences(selectedModel.value, refList.value, data.value.other);
  return {
    referenceInputs,'''),
            ('models 中的 rules 声明自定义字段',
             '先看 referenceInputs 核对画布素材和冲突，已连接且有输出的素材会自动签名，无需提供公网地址。models 中的 rules 声明自定义字段'),
            ('other 按目标模型 rules 的 field 和值要求填写',
             '画布已提供的素材须留空同类地址，外部地址才填入 other，参考 getConfig 的 referenceInputs 和目标模型 rules'),
            ('    const other = getModelFormValues(choice,',
             '    checkHostedUpdates(choice, refList.value, args.other);\n    const other = getModelFormValues(choice,'),
            ('  if (refList.value.some(item => item.value === undefined))',
             '''  const referenceIssue = hostedReferences(selectedModel.value, refList.value, data.value.other)?.issue;
  if (referenceIssue) throw new Error(referenceIssue);
  if (refList.value.some(item => item.value === undefined))'''),
        ])
    edit("packages/nodes/videoGenerationNode/src/index.vue", [
        ('import { checkHostedUpdates, hostedReferences }',
         'import { checkHostedUpdates, hostedReferences, hostedVideoModes }'),
        ('function getMatchingModes(choice?: NodeMediaModel) {',
         '''function getMatchingModes(choice?: NodeMediaModel, other = data.value.other) {
  const hosted = hostedVideoModes(choice, hostedReferences(choice, refList.value, other));
  if (hosted) return hosted;'''),
        ('    if (args.mode !== undefined && !getMatchingModes(choice).some((item) => JSON.stringify(item) === JSON.stringify(args.mode))) throw new Error("所选模式不受当前模型支持或不适用于当前引用，请根据模型能力及已连接素材选择");\n', ''),
        ('    data.value.model = getNodeModelKey(choice);',
         '''    if (args.mode !== undefined && !getMatchingModes(choice, other).some((item) => JSON.stringify(item) === JSON.stringify(args.mode))) {
      throw new Error("所选模式不匹配，请核对 getConfig 的 referenceInputs 和 matchingModes。");
    }
    data.value.model = getNodeModelKey(choice);'''),
        ('支持 {{ref 1}} 等参考标记；时长', '按 referenceInputs 的 canvasRefs 编号使用 {{ref N}}，标记本身不能提供素材；时长'),
        ('当前模型没有适合这些参考素材的生成模式，请更换模型或调整引用',
         '当前模型与参考素材不匹配，请先检查连线、来源输出和参考素材类型'),
        ('使用当前提示词、模型、模式、时长、分辨率、比例和参考素材',
         '使用当前提示词、模型、模式、时长、分辨率、比例和参考素材。画布素材自动签名，无需填写同类地址。原任务结果未知时先查 node:getGenerationStatus，避免重复生成'),
    ])
    edit("packages/nodes/audioGenerationNode/src/index.vue", [
        ('import { checkHostedUpdates, hostedReferences }', 'import { checkHostedUpdates, checkReferenceMarkers, hostedReferences }'),
        ('  if (!referencesAllowed(refList.value)) throw',
         '  checkReferenceMarkers(selectedModel.value, data.value.prompt, refList.value);\n  if (!referencesAllowed(refList.value)) throw'),
        ('    inputLimits: { text: "unlimited", imageOrAudio: 1 },',
         '''    inputLimits: referenceInputs
      ? { text: "unlimited", image: 0, audio: Number(referenceInputs.audio.supported), imageOrAudio: Number(referenceInputs.audio.supported) }
      : { text: "unlimited", imageOrAudio: 1 },'''),
        ('文本不限，图片与音频互斥且合计最多一个，具体模型能力由供应商校验',
         '文本不限，媒体限制以 inputLimits 为准'),
        ('和可选参考图片或音频启动后台生成；图片与音频互斥且合计最多一个，文本不限',
         '和 getConfig 允许的参考素材启动后台生成。画布参考音频自动签名，无需填同类地址。原任务结果未知时先查 getGenerationStatus'),
    ])
    hosted_dir = root / "apps/server/src/utils/llmroute"
    changes[hosted_dir / "hosted.ts"] = (HERE / "hosted.ts.txt").read_text()
    changes[hosted_dir / "mediaSource.ts"] = (
        "// Generated from integrations/toonflow/llmRoute.ts by model/apply.py.\n"
        + "export const hostedMediaIds = " + json.dumps(list(IMAGE_SPECS)) + ";\n"
        + "export const hostedMediaSource = " + json.dumps(managed_media_source(), ensure_ascii=False) + ";\n"
    )
    changes[hosted_dir / "shared.ts"] = (HERE / "shared.ts.txt").read_text()
    edit("apps/server/src/app.ts", [
        ('  app.use(cors());', '''  const { sharedAccess, shared } = await import("@/utils/llmroute/shared");
  if (shared) app.use(sharedAccess);
  else app.use(cors());'''),
    ])
    edit("apps/server/src/index.ts", [
        ('await startMultiTenantRuntime(app);', '''const shared = process.env.TOONFLOW_SHARED_RUNTIME === "true";
if (shared) {
  const fs = await import("node:fs");
  process.umask(0o007);
  fs.rmSync(resolve(dataDirectory, "shared"), { recursive: true, force: true });
  fs.rmSync("/run/toonflow/studio.sock", { force: true });
} else await startMultiTenantRuntime(app);'''),
        ('const server = app.listen(realPort,', 'const server = app.listen(shared ? "/run/toonflow/studio.sock" : realPort,'),
        ('  if (error) throw error;', '  if (error) throw error;\n  if (shared) return;'),
    ])
    edit("packages/file/src/access.ts", [
        ('    controller.signal.throwIfAborted();\n    return release;',
         '    controller.signal.throwIfAborted();\n    await (globalThis as any).llmrouteFileAccess?.(paths, kind);\n    return release;'),
    ])
    for component in ['workspace/index', 'assets/index', 'media/tasks', 'personalization']:
        path = root / ('apps/server/src/utils/' + component + '.ts')
        imported = 'dataRoot, withWorkspaceTask, sharedWrite' if component == 'media/tasks' else 'dataRoot'
        changes[path] = 'import { ' + imported + ' } from "@/utils/llmroute/shared";\n' + changes.get(path, path.read_text()).replace('dirname(conf.path)', 'dataRoot(dirname(conf.path))')
    edit('apps/server/src/utils/assets/index.ts', [
        ('type AssetSearch = { key: string; directory: string;', 'type AssetSearch = { key: string; root: string; directory: string;'),
        ('assetSearches.set(id, { key, directory: resolved.path,', 'assetSearches.set(id, { key, root: directory, directory: resolved.path,'),
        ('''      while (assetSearches.size > 4) {
        const oldest = assetSearches.keys().next().value!;
        await closeAssetSearch(oldest, assetSearches.get(oldest)!);
      }''', '''      const owned = [...assetSearches].filter(([, search]) => search.root === directory);
      for (const [oldest, search] of owned.slice(0, -4)) await closeAssetSearch(oldest, search);'''),
    ])
    edit('apps/server/src/utils/media/tasks.ts', [
        ('上次生成已中断，缺少可恢复的任务凭据，请先确认供应商任务状态',
         '上次生成已中断，缺少可恢复的任务凭据，请先核对原任务输出和消费记录'),
        ('const result = errorFromCause(cause);',
         '''const result = errorFromCause(cause);
        if (notSubmitted && !record.modelRouteCipher) result.message = "未提交到模型。" + result.message;'''),
        ('async function persist(task: MediaTask, exclusive = false) {',
         'async function persist(task: MediaTask, exclusive = false) {\n  return sharedWrite(() => persistRecord(task, exclusive));\n}\n\nasync function persistRecord(task: MediaTask, exclusive: boolean) {'),
        ('task.completion = execute(task, resume);', 'task.completion = withWorkspaceTask(() => execute(task, resume));'),
    ])
    edit('apps/server/src/routes/tools/renderers.ts', [
        ('import { success } from "@/lib/responseFormat";', 'import { success } from "@/lib/responseFormat";\nimport { shared, sharedToolPlugins } from "@/utils/llmroute/shared";'),
        ('tools.filter(tool => tool.enabled && !tool.loadError && tool.components.length)',
         'tools.filter(tool => tool.enabled && !tool.loadError && tool.components.length && (!shared || sharedToolPlugins.has(tool.name)))'),
    ])
    edit('apps/server/src/routes/tools/client.ts', [
        ('import { error } from "@/lib/responseFormat";', 'import { error } from "@/lib/responseFormat";\nimport { shared, sharedToolPlugins } from "@/utils/llmroute/shared";'),
        ('  const { name, version } = req.query as { name: string; version: string };',
         '  const { name, version } = req.query as { name: string; version: string };\n  if (shared && !sharedToolPlugins.has(name)) return res.status(404).json(error("工具界面不存在或已禁用", null, 404));'),
    ])
    edit('apps/server/src/agent/tools/index.ts', [
        ('import { hostedEnabled }', 'import { shared, sharedToolPlugins } from "@/utils/llmroute/shared";\nimport { hostedEnabled }'),
        ('  const tools = createPluginMarketTools(question);', '  const tools: ToolDefinition[] = shared ? [] : createPluginMarketTools(question);'),
        ('  for (const item of await listTools()) {', '  for (const item of await listTools()) {\n    if (shared && !sharedToolPlugins.has(item.name)) continue;'),
        ('  if (includeMcp) appendTools', '  if (includeMcp && !shared) appendTools'),
    ])
    edit('apps/server/src/agent/runtime/index.ts', [
        ('if (!scheduled && !isMultiTenantEnabled())', 'if (!scheduled && process.env.TOONFLOW_SHARED_RUNTIME !== "true" && !isMultiTenantEnabled())'),
    ])
    edit('apps/server/src/routes/agent.ts', [
        ('import u from "@/utils";', 'import u from "@/utils";\nimport { sharedWrite, withWorkspaceTask } from "@/utils/llmroute/shared";'),
        ('    await u.agent.run({ ...options, runId, cwd, canvas: bridge?.context, question: questions.context, signal: controller.signal, onCancel: stop }, send);',
         '    const publish = send;\n    await withWorkspaceTask(async () => {\n      try { await u.agent.run({ ...options, runId, cwd, canvas: bridge?.context, question: questions?.context, signal: controller.signal, onCancel: stop }, publish); }\n      finally { await sharedWrite(); }\n    });'),
    ])
    edit('apps/server/src/routes/workspaces/files/stream.ts', [
        ('  const file = await u.workspaceFile.resolveWorkspacePath(directory, path);', '''  if (process.env.TOONFLOW_SHARED_RUNTIME === "true") await u.workspace.resolveWorkspace(req, directory);
  const file = await u.workspaceFile.resolveWorkspacePath(directory, path);'''),
    ])
    edit('apps/server/src/routes/settings/get.ts', [
        ('import u from "@/utils";', 'import u from "@/utils";\nimport { shared, readSettings, personalSettings } from "@/utils/llmroute/shared";'),
        ('  const user = u.multiTenant.requestIdentity(req);', '''  if (shared) {
    const { settings, revision } = await readSettings();
    res.set("X-Toonflow-Settings-Revision", String(revision));
    const saved = { ...u.multiTenant.userSettings(settings), personalization: personalSettings(settings) };
    return res.json(success(await hostedSettings({ ...saved, multiTenantEnabled: false })));
  }
  const user = u.multiTenant.requestIdentity(req);'''),
    ])
    edit('apps/server/src/routes/settings/save.ts', [
        ('import u from "@/utils";', 'import u from "@/utils";\nimport { shared, writeSettings, personalSettings } from "@/utils/llmroute/shared";'),
        ('  const user = u.multiTenant.requestIdentity(req);', '''  if (shared) {
    const saved = { ...u.multiTenant.userSettings(settings), personalization: personalSettings(settings) };
    const revision = await writeSettings(saved, req.body.expectedRevision);
    res.set("X-Toonflow-Settings-Revision", String(revision));
    return res.json(success({ multiTenantEnabled: false }, "设置已保存"));
  }
  const user = u.multiTenant.requestIdentity(req);'''),
    ])
    edit('apps/server/src/utils/personalization.ts', [
        ('import { dataRoot }', 'import { dataRoot, shared, current }'),
        ('export function isMemoryEnabled() {', 'export function isMemoryEnabled() {\n  if (shared) return current().memoryEnabled;'),
    ])
    edit('apps/server/src/agent/runtime/sessions.ts', [
        ('const activeRuns = new Map<string, ActiveAgentRun>();',
         'import { catalogKey } from "@/utils/llmroute/shared";\nconst activeRuns = new Map<string, ActiveAgentRun>();'),
        ('if (activeRuns.has(run.runId))', 'const key = `${catalogKey()}:${run.runId}`;\n  if (activeRuns.has(key))'),
        ('activeRuns.set(run.runId, run)', 'activeRuns.set(key, run)'),
        ('activeRuns.delete(run.runId)', 'activeRuns.delete(key)'),
        ('const run = activeRuns.get(runId);', 'const key = `${catalogKey()}:${runId}`;\n    const run = activeRuns.get(key);'),
        ('activeRuns.get(runId) !== run', 'activeRuns.get(key) !== run'),
    ])
    edit('apps/server/src/utils/singleAgent/index.ts', [
        ('import conf from "@/utils/conf";', 'import conf from "@/utils/conf";\nimport { catalogKey, shared } from "@/utils/llmroute/shared";'),
        ('  id: string;\n  cwd: string;\n  workspaceAvailable: boolean;', '  id: string;\n  ownerKey: string;\n  cwd: string;\n  workspaceAvailable: boolean;'),
        ('  if (!session || session.closed) throw Object.assign(new Error("临时对话不存在或已关闭"), { status: 404 });', '  if (!session || session.closed || (shared && session.ownerKey !== catalogKey())) throw Object.assign(new Error("临时对话不存在或已关闭"), { status: 404 });'),
        ('  return session;\n}\n\nfunction setStatus', '  return session;\n}\n\nexport function assertSession(sessionId: string) {\n  getSession(sessionId);\n}\n\nfunction setStatus'),
        ('    id, cwd, workspaceAvailable: !!options.directory, history: SessionManager.inMemory(cwd),', '    id, ownerKey: catalogKey(), cwd, workspaceAvailable: !!options.directory, history: SessionManager.inMemory(cwd),'),
        ('  for (const session of sessions.values()) {\n    if (browserRuntime.hasOwner', '  for (const session of sessions.values()) {\n    if (shared && session.ownerKey !== catalogKey()) continue;\n    if (browserRuntime.hasOwner'),
        ('  const session = sessions.get(sessionId);\n  if (!session) return;\n  if (session.closing)', '  const session = sessions.get(sessionId);\n  if (!session) {\n    if (shared) throw Object.assign(new Error("临时对话不存在或已关闭"), { status: 404 });\n    return;\n  }\n  if (shared && session.ownerKey !== catalogKey()) throw Object.assign(new Error("临时对话不存在或已关闭"), { status: 404 });\n  if (session.closing)'),
    ])
    edit('apps/server/src/routes/singleAgent/create.ts', [
        ('import u from "@/utils";', 'import u from "@/utils";\nimport { shared } from "@/utils/llmroute/shared";'),
        ('  const input = inputSchema.parse(req.body);\n  const directory = input.directory ? await u.workspace.resolveWorkspace(req, input.directory) : undefined;', '  const input = inputSchema.parse(req.body);\n  if (shared && !input.directory) throw Object.assign(new Error("请选择当前账号的工作区"), { status: 400 });\n  const directory = input.directory ? await u.workspace.resolveWorkspace(req, input.directory) : undefined;'),
    ])
    edit('apps/server/src/routes/singleAgent/run.ts', [
        ('import { detectMimeType } from "@/utils/media/priceReference";', 'import { detectMimeType } from "@/utils/media/priceReference";\nimport { sharedWrite, withWorkspaceTask } from "@/utils/llmroute/shared";'),
        ('  const input = inputSchema.parse(req.body);\n  await getAgentModelConfiguration(input.providerId, input.modelId, input.thinkingLevel);', '  const input = inputSchema.parse(req.body);\n  u.singleAgent.assertSession(input.sessionId);\n  await getAgentModelConfiguration(input.providerId, input.modelId, input.thinkingLevel);'),
        ('    await u.singleAgent.run(input, event => {', '    await withWorkspaceTask(async () => {\n      try {\n        await u.singleAgent.run(input, event => {'),
        ('      if (!res.destroyed) res.write(`${JSON.stringify(event.type === "error" ? { ...event, message: translateError(new Error(event.message)) } : event)}\\n`);', '          if (!res.destroyed) res.write(`${JSON.stringify(event.type === "error" ? { ...event, message: translateError(new Error(event.message)) } : event)}\\n`);'),
        ('    }, controller.signal, () => {\n      res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });\n      res.flushHeaders();\n      heartbeat = setInterval(() => { if (!res.destroyed && !res.writableNeedDrain) res.write("\\n"); }, 1000);\n    });\n    if (!res.destroyed) res.end();', '        }, controller.signal, () => {\n          res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });\n          res.flushHeaders();\n          heartbeat = setInterval(() => { if (!res.destroyed && !res.writableNeedDrain) res.write("\\n"); }, 1000);\n        });\n      } finally { await sharedWrite(); }\n    });\n    if (!res.destroyed) res.end();'),
    ])
    # Run persistence after the last handler resolves, independent of HTTP disconnects.
    for route in ('settings/save', 'settings/personalization/save', 'agent/create', 'singleAgent/create', 'agent/branch',
                  'agent/rename', 'agent/message', 'agent/command', 'assets/mkdir', 'assets/remove',
                  'assets/rename', 'assets/save', 'workspaces/files/copy', 'workspaces/files/mkdir',
                  'workspaces/files/remove', 'workspaces/files/rename', 'workspaces/files/write',
                  'workspaces/files/importImage'):
        path = root / 'apps/server/src/routes' / (route + '.ts')
        handler = changes.get(path, path.read_text()).rstrip()
        if not handler.endswith('});') or 'res.json' not in handler and '.json(' not in handler:
            raise RuntimeError('Unexpected JSON handler: ' + route)
        handler = replace_once(handler, 'async (req, res) => {', 'sharedMutation(async (req, res) => {')
        if route == 'singleAgent/create':
            handler = replace_once(
                handler,
                'import { shared } from "@/utils/llmroute/shared";',
                'import { shared, sharedMutation } from "@/utils/llmroute/shared";',
            )
        else:
            handler = 'import { sharedMutation } from "@/utils/llmroute/shared";\n' + handler
        changes[path] = handler[:-3] + '}));\n'
    # Validate every anchor before modifying the checkout.
    for path, content in changes.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)


if __name__ == "__main__":
    apply(Path(sys.argv[1]).resolve())
