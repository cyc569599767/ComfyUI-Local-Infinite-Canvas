import type { AiConfig } from "@/stores/use-config-store";

export const ANIME_TO_REAL_WORKFLOW = "image-qwen21-anime-to-real";
export const ANIME_TO_REAL_LOCAL6_WORKFLOW = "image-qwen21-anime-to-real-local6";
export const ANIME_TO_REAL_SIGMAS = "1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0";
export const ANIME_TO_REAL_PROMPT =
    "动漫转真人：将参考图中的动漫人物转换为真实演员的摄影形象。人物年龄、性别、脸部特征、神态、发型、服装、配饰、姿势、背景和构图均以参考图为准。保留原图视图数量及排布；如有多个视图，各视图保持同一人物、同一服装和同一发型。只将绘画质感转换为真实皮肤、毛发、布料和自然光影，不美化年轻化，不改变原有服装颜色，不增加装饰，不增减人物或视图，不裁切，不添加文字或水印。";
export const ANIME_TO_REAL_NEGATIVE_PROMPT =
    "anime, cartoon, illustration, painting, 3d render, plastic skin, over-smoothed skin, altered age, altered facial features, changed hairstyle, changed outfit, added accessories, extra people, missing view, inconsistent identity across views, cropped body, deformed hands, extra fingers, text, watermark";

/** New drafts / explicit reset only. Never inject defaults into historical request configs. */
export function animeToRealPromptDefaults(params: Record<string, unknown> = {}) {
    return { prompt: ANIME_TO_REAL_PROMPT, params: { ...params, negativePrompt: ANIME_TO_REAL_NEGATIVE_PROMPT } };
}
export const ANIME_TO_REAL_SIZES = ["auto", "512x512", "512x704", "1024x1024", "864x1152", "1152x864", "768x1344", "1344x768"];

export function isAnimeToRealModel(model: string) {
    return [ANIME_TO_REAL_WORKFLOW, ANIME_TO_REAL_LOCAL6_WORKFLOW].includes(model.split("::").pop() || "");
}

/** Isolated local-only profile: never inherit cloud/plugin, outpaint or another model's params. */
export function animeToRealConfig(base: AiConfig, localBaseUrl: string, settings: { model?: string; size: string; count: string; params?: Record<string, unknown> }): AiConfig {
    // Missing IDs belong to the original profile. Never migrate an old job to the new profile.
    const model = settings.model?.split("::").pop() || ANIME_TO_REAL_WORKFLOW;
    if (!isAnimeToRealModel(model)) throw new Error("不支持的动漫转真人工作流版本");
    const local6 = model === ANIME_TO_REAL_LOCAL6_WORKFLOW;
    const params = { steps: 8, cfg: 1, ...settings.params, fixedSize: settings.size !== "auto" };
    if (local6) Object.assign(params, { steps: 6, cfg: 1, sigmas: ANIME_TO_REAL_SIGMAS, realismStrength: Math.max(0, Math.min(2, Number.isFinite(Number(settings.params?.realismStrength)) ? Number(settings.params?.realismStrength) : 1)) });
    return {
        ...base,
        baseUrl: localBaseUrl,
        apiKey: "local",
        apiFormat: "openai",
        channels: [],
        models: [model],
        model,
        imageModel: model,
        systemPrompt: "",
        imageMode: "",
        background: "",
        outpaint: undefined,
        layout: undefined,
        quality: "auto",
        size: settings.size,
        count: settings.count,
        params,
    };
}
