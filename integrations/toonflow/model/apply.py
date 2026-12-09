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
    end = source.index("        {\n            id: 'sd-2-mini',", start)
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


def managed_media_source():
    source = (HERE.parent / "llmRoute.ts").read_text()
    source = replace_once(source, "https://api.llmroute.club/v1", "http://127.0.0.1:39101/v1")
    start = source.index("function keyFor(")
    end = source.index("function deadline(", start)
    source = source[:start] + "function keyFor(): string {\n    return 'llmroute-managed';\n}\n\n" + source[end:]
    start = source.index("    readme: ")
    end = source.index("    models: [", start)
    source = (
        source[:start]
        + "    readme: 'LLmRoute 自动配置的图片和视频模型，费用由平台账户统一结算。',\n"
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
    source = replace_once(source, "if (image && status === 'success') return imageAssets(state.data);", "if (image && status === 'success') return imageAssets(state.data, task.taskId);")
    # Keep the OpenAI-compatible shape supplied by /videos. The bridge authorizes
    # this route and attaches the correct per-account credential on the Portal side.
    return source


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

    edit("apps/server/src/utils/ai/provider.ts", [
        ('import { z } from "zod";', 'import { z } from "zod";\nimport { hostedEnabled, hostedProviders } from "@/utils/llmroute/hosted";'),
        ('export function getAccountToken() {', 'export function getAccountToken() {\n  if (hostedEnabled()) return "";'),
        ('export function getConfiguredProviders() {', 'export function getConfiguredProviders() {\n  if (hostedEnabled()) return hostedProviders();'),
    ])

    edit("apps/server/src/utils/ai/index.ts", [
        ('import { createBillingUsageTracker } from "@/utils/ai/billingUsage";', 'import { createBillingUsageTracker } from "@/utils/ai/billingUsage";\nimport { refreshHostedCatalog } from "@/utils/llmroute/hosted";'),
        ('export async function getConfiguredModel(providerId: string, modelId: string) {', 'export async function getConfiguredModel(providerId: string, modelId: string) {\n  await refreshHostedCatalog();'),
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

    media = "apps/server/src/utils/media/provider.ts"
    edit(media, [
        ('import { convertAudio } from "@/utils/media/audioProcessor";', 'import { convertAudio } from "@/utils/media/audioProcessor";\nimport { hostedEnabled, hostedMediaAvailable, hostedMediaLabel, hostedMediaSource, refreshHostedCatalog } from "@/utils/llmroute/hosted";'),
        ('export async function getMediaProvider(id: string) {', '''export async function getMediaProvider(id: string) {
  if (hostedEnabled()) {
    if (id !== "llmRoute") invalid("当前工作台只支持 LLmRoute 统一模型供应商", 403);
    await refreshHostedCatalog();
    const info = metadata("llmRoute.ts", hostedMediaSource);
    return { ...info, models: info.models.filter(model => hostedMediaAvailable(model.id)).map(model => ({ ...model, label: hostedMediaLabel(model.id) ?? model.label })), source: hostedMediaSource };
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
    hosted_dir = root / "apps/server/src/utils/llmroute"
    changes[hosted_dir / "hosted.ts"] = (HERE / "hosted.ts.txt").read_text()
    changes[hosted_dir / "mediaSource.ts"] = (
        "// Generated from integrations/toonflow/llmRoute.ts by model/apply.py.\n"
        + "export const hostedMediaIds = " + json.dumps([*IMAGE_SPECS, "sd-2-mini"]) + ";\n"
        + "export const hostedMediaSource = " + json.dumps(managed_media_source(), ensure_ascii=False) + ";\n"
    )
    # Validate every anchor before modifying the checkout.
    for path, content in changes.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)


if __name__ == "__main__":
    apply(Path(sys.argv[1]).resolve())
