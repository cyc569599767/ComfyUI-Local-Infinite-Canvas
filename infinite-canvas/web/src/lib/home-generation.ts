import { LOCAL_GATEWAY_BASE_URL, LOCAL_GATEWAY_CHANNEL_ID } from "@/constant/app-mode";
import type { AiConfig } from "@/stores/use-config-store";
import type { VideoGenerationTask } from "@/services/api/video";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

export const HOME_VIDEO_MODEL = "minimax_h3_ref2va_hyperflow_flash_int8_convrot.safetensors";
export const HOME_VIDEO_WORKFLOW = "video-hyperflow-ref2va-6p2";

export type HomeSettings = {
    kind: "chat" | "image" | "video";
    imageModel: "qwen21" | "krea2";
    videoMode: "text" | "frames" | "reference";
    frameMode: "first" | "last" | "both";
    ratio: string;
    resolution: number;
    seconds: number;
};

export const DEFAULT_HOME_SETTINGS: HomeSettings = {
    kind: "chat",
    imageModel: "qwen21",
    videoMode: "text",
    frameMode: "both",
    ratio: "16:9",
    resolution: 1024,
    seconds: 5,
};

export type HomeAttachment = { id: string; kind: "image" | "video" | "audio"; name: string; url: string; storageKey?: string; mimeType?: string };
export type HomeStep = {
    id: string;
    kind: "tool" | "skill";
    title: string;
    status: "running" | "completed" | "failed" | "cancelled";
    detail?: string;
    startedAt: string;
    finishedAt?: string;
};
export type HomeMessage = {
    id: string;
    role: "user" | "assistant";
    content: string;
    createdAt: string;
    jobId?: string;
    attachments?: HomeAttachment[];
    steps?: HomeStep[];
    prompt?: string;
    assetIds?: string[];
};
export type HomeJob = {
    id: string;
    prompt: string;
    settings: HomeSettings;
    status: "planning" | "queued" | "running" | "completed" | "failed" | "cancelled";
    createdAt: string;
    assetIds: string[];
    error?: string;
    detail?: string;
    task?: VideoGenerationTask;
};

// 显式列出字段，禁止把调用方额外携带的配置或密钥写入任务快照。
export function snapshotHomeSettings(settings: HomeSettings): HomeSettings {
    return { kind: settings.kind, imageModel: settings.imageModel, videoMode: settings.videoMode, frameMode: settings.frameMode, ratio: settings.ratio, resolution: settings.resolution, seconds: settings.seconds };
}

function homeRatio(value: string) {
    const match = /^([1-9]\d{0,2}):([1-9]\d{0,2})$/.exec(value);
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || Math.max(width, height) / Math.min(width, height) > 3) return null;
    return { width, height };
}

export function homeOutputSize(settings: HomeSettings): string {
    if (settings.kind === "chat") return "";
    const ratio = homeRatio(settings.ratio);
    if (!ratio || !Number.isFinite(settings.resolution) || settings.resolution <= 0) return "";
    const scale = settings.resolution / (settings.kind === "image" ? Math.max(ratio.width, ratio.height) : Math.min(ratio.width, ratio.height));
    // Qwen 的输出画布至少 256px；显示的尺寸也必须体现这一限制。
    const minimum = settings.kind === "image" ? 256 : 32;
    let width = Math.max(minimum, Math.round((ratio.width * scale) / 32) * 32);
    let height = Math.max(minimum, Math.round((ratio.height * scale) / 32) * 32);
    const maxPixels = 1920 * 1088;
    if (settings.kind === "video" && width * height > maxPixels) {
        const reduction = Math.sqrt(maxPixels / (width * height));
        width = Math.max(32, Math.floor((width * reduction) / 32) * 32);
        height = Math.max(32, Math.floor((height * reduction) / 32) * 32);
    }
    return `${width}x${height}`;
}

export function validateHomeRequest(settings: HomeSettings, attachments: HomeAttachment[]): string | null {
    if (!["chat", "image", "video"].includes(settings.kind)) return "不支持的对话模式。";
    if (attachments.some((item) => !["image", "video", "audio"].includes(item.kind) || (!item.url && !item.storageKey))) return "附件类型或文件地址无效，请重新选择。";
    if (attachments.some((item) => !item.name.trim() || item.name.length > 255)) return "附件名称不能为空，且不能超过 255 字符。";
    if (attachments.some((item) => item.mimeType && item.mimeType !== "application/octet-stream" && !item.mimeType.startsWith(`${item.kind}/`))) return "附件的媒体类型与文件类型不一致。";
    if (settings.kind === "chat") {
        if (attachments.some((item) => item.kind === "audio")) return "当前不支持音频分析，请改用图片或视频；视频仅抽样画面，不分析声音。";
        if (attachments.length > 3) return "视觉分析最多支持 3 个图片或视频素材（合计不超过 12 帧）。";
        return null;
    }
    if (!["qwen21", "krea2"].includes(settings.imageModel)) return "不支持的图片模型。";
    if (!["text", "frames", "reference"].includes(settings.videoMode)) return "不支持的视频模式。";
    if (!["first", "last", "both"].includes(settings.frameMode)) return "不支持的首尾帧模式。";
    if (!homeRatio(settings.ratio)) return "画面比例必须为正整数比例，且长短边比不超过 3。";
    if (!(settings.kind === "image" ? [512, 1024, 2048] : [480, 720, 1080]).includes(settings.resolution)) return settings.kind === "image" ? "图片长边仅支持 512、1024、2048 档。" : "视频短边仅支持 480、720、1080 档。";
    if (!Number.isInteger(settings.seconds) || settings.seconds < 2 || settings.seconds > 15) return "视频时长必须为 2–15 秒的整数。";
    const images = attachments.filter((item) => item.kind === "image").length;
    const videos = attachments.filter((item) => item.kind === "video").length;
    const audios = attachments.filter((item) => item.kind === "audio").length;
    if (settings.kind === "image") {
        if (settings.imageModel === "krea2" && attachments.length) return "Krea2 仅支持文本生成，请移除附件或改选 Qwen 2.1。";
        if (videos || audios) return "图片生成仅支持图片附件。";
        if (images > 3) return "Qwen 2.1 最多支持 3 张参考图。";
    } else if (settings.videoMode === "text") {
        if (attachments.length) return "文生视频不使用附件，请移除附件或切换模式。";
    } else if (settings.videoMode === "frames") {
        if (videos || audios) return "首尾帧模式仅接收图片，不接收视频或音频。";
        const required = settings.frameMode === "both" ? 2 : 1;
        if (images !== required) return settings.frameMode === "both" ? "首尾帧模式需要恰好 2 张图片，依次作为首帧和尾帧。" : "单帧模式需要恰好 1 张图片。";
    } else {
        if (!attachments.length) return "全参考模式至少需要一个参考素材。";
        if (images > 6 || videos > 1 || audios > 2) return "全参考模式最多支持 6 张图片、1 段视频、2 段音频，不能静默丢弃附件。";
    }
    return null;
}

export function homeModelLabel(settings: HomeSettings): string {
    if (settings.kind === "chat") return "普通对话";
    return settings.kind === "video" ? "MiniMax H3 HyperFlow Flash INT8" : settings.imageModel === "krea2" ? "Krea2 Turbo" : "Qwen Image 2.1";
}

export function homeModelValue(settings: HomeSettings): string {
    if (settings.kind !== "image" && settings.kind !== "video") throw new Error("普通对话禁止调用生成模型。");
    return `${LOCAL_GATEWAY_CHANNEL_ID}::${settings.kind === "video" ? HOME_VIDEO_WORKFLOW : settings.imageModel === "krea2" ? "image-krea2-turbo" : "image-qwen21"}`;
}

export function homeGenerationConfig(config: AiConfig, settings: HomeSettings, attachments: HomeAttachment[] = []): AiConfig {
    const model = homeModelValue(settings);
    const imageModel = `${LOCAL_GATEWAY_CHANNEL_ID}::${settings.imageModel === "krea2" ? "image-krea2-turbo" : "image-qwen21"}`;
    const size = homeOutputSize(settings);
    return {
        ...config,
        channelMode: "local",
        baseUrl: LOCAL_GATEWAY_BASE_URL,
        apiKey: "local",
        apiFormat: "openai",
        // 不复用用户渠道上的脚本、底模变体或回落渠道，采样只能落到本地网关。
        channels: [{ id: LOCAL_GATEWAY_CHANNEL_ID, name: "本地 ComfyUI", baseUrl: LOCAL_GATEWAY_BASE_URL, apiKey: "local", apiFormat: "openai", models: [
            { name: "image-qwen21", workflowId: "image-qwen21", capability: "image", imageInputs: 3 },
            { name: "image-krea2-turbo", workflowId: "image-krea2-turbo", capability: "image", imageInputs: 0 },
            { name: HOME_VIDEO_WORKFLOW, workflowId: HOME_VIDEO_WORKFLOW, capability: "video", imageInputs: 6 },
        ] }],
        model,
        models: [imageModel, `${LOCAL_GATEWAY_CHANNEL_ID}::${HOME_VIDEO_WORKFLOW}`],
        imageModel,
        videoModel: `${LOCAL_GATEWAY_CHANNEL_ID}::${HOME_VIDEO_WORKFLOW}`,
        systemPrompt: "",
        count: "1",
        canvasImageCount: "1",
        size,
        quality: "auto",
        background: "",
        imageMode: settings.imageModel === "qwen21" ? (attachments.length ? "edit" : "t2i") : "",
        outpaint: undefined,
        layout: undefined,
        videoMode: settings.videoMode,
        frameMode: settings.frameMode,
        videoSeconds: String(settings.seconds),
        vquality: String(settings.resolution),
        videoInterpolation: "off",
        videoSelfLiftMode: "fast",
        videoGenerateAudio: "true",
        videoWatermark: "false",
        referenceAcceleration: false,
        proxyEnabled: false,
        seed: "",
        seedFixed: "false",
        params: settings.kind === "video" ? { unet: HOME_VIDEO_MODEL, loras: [] } : { resolution: settings.resolution, ...(settings.imageModel === "qwen21" && attachments.length ? { editCanvasSize: size } : {}), loras: [] },
    };
}

export function homeReferences(attachments: HomeAttachment[]): { images: ReferenceImage[]; videos: ReferenceVideo[]; audios: ReferenceAudio[] } {
    const images: ReferenceImage[] = [];
    const videos: ReferenceVideo[] = [];
    const audios: ReferenceAudio[] = [];
    for (const item of attachments) {
        const ref = { id: item.id, name: item.name, url: item.url, storageKey: item.storageKey, type: item.mimeType || (item.kind === "image" ? "image/png" : item.kind === "video" ? "video/mp4" : "audio/mpeg") };
        if (item.kind === "image") images.push({ ...ref, dataUrl: item.storageKey ? "" : item.url });
        else if (item.kind === "video") videos.push(ref);
        else audios.push(ref);
    }
    return { images, videos, audios };
}

export function findHomeOutput<T extends { id: string; source?: string; metadata?: Record<string, unknown> }>(assets: T[], generationId: string, outputIndex: number): T | undefined {
    return assets.find((asset) => asset.source === "home-agent" && asset.metadata?.generationId === generationId && asset.metadata?.outputIndex === outputIndex);
}

export type HomeAgentResult = { reply: string; generate: boolean; prompt: string };

export function parseHomeStep(value: unknown): HomeStep {
    const step = value as Partial<HomeStep> | null;
    if (!step || typeof step.id !== "string" || !step.id || step.id.length > 200 || !["tool", "skill"].includes(step.kind || "") || typeof step.title !== "string" || !step.title.trim() || step.title.length > 500 || !["running", "completed", "failed", "cancelled"].includes(step.status || "") || typeof step.startedAt !== "string" || !Number.isFinite(Date.parse(step.startedAt)) || (step.detail !== undefined && (typeof step.detail !== "string" || step.detail.length > 8000)) || (step.finishedAt !== undefined && (typeof step.finishedAt !== "string" || !Number.isFinite(Date.parse(step.finishedAt))))) throw new Error("首页 Agent 返回了无效的步骤事件。");
    return { id: step.id, kind: step.kind!, title: step.title, status: step.status!, startedAt: step.startedAt, ...(step.detail !== undefined ? { detail: step.detail } : {}), ...(step.status !== "running" ? { finishedAt: step.finishedAt || new Date().toISOString() } : {}) };
}

export async function readHomeAgentResponse(response: Response, signal: AbortSignal, onStep: (step: HomeStep) => void): Promise<HomeAgentResult> {
    if (signal.aborted) throw new DOMException("用户停止了请求", "AbortError");
    if (!response.body) throw new Error("首页 Agent 返回了空响应。");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const streaming = response.headers.get("content-type")?.includes("application/x-ndjson");
    let buffer = "";
    let bytes = 0;
    let events = 0;
    let result: HomeAgentResult | undefined;
    const parse = (line: string) => {
        if (!line.trim()) return;
        if (++events > 512) throw new Error("首页 Agent 步骤事件过多。");
        let value;
        try { value = JSON.parse(line); } catch { throw new Error(`首页 Agent 返回了非 JSON 响应（HTTP ${response.status}）。`); }
        if (!value || typeof value !== "object") throw new Error("首页 Agent 返回格式无效，未提交生成任务。");
        if (!response.ok || value.type === "error" || value.ok === false) {
            throw new Error(typeof value.error === "string" ? value.error : value.error?.message || value.message || `首页 Agent 请求失败（HTTP ${response.status}）。`);
        }
        if (streaming && value.type === "step") {
            if (result) throw new Error("首页 Agent 在结果之后仍返回步骤事件。");
            onStep(parseHomeStep(value.step));
            return;
        }
        if ((streaming && value.type !== "result") || result || value.ok !== true || typeof value.reply !== "string" || !value.reply.trim() || typeof value.generate !== "boolean" || typeof value.prompt !== "string" || (value.generate && !value.prompt.trim())) throw new Error("首页 Agent 返回格式无效，未提交生成任务。");
        result = { reply: value.reply, generate: value.generate, prompt: value.prompt.trim() };
    };
    const abort = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener("abort", abort, { once: true });
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (signal.aborted) throw new DOMException("用户停止了请求", "AbortError");
            if (value) bytes += value.byteLength;
            if (bytes > 1024 * 1024) throw new Error("首页 Agent 响应超过大小限制。");
            buffer += decoder.decode(value, { stream: !done });
            if (streaming) {
                let newline;
                while ((newline = buffer.indexOf("\n")) >= 0) {
                    parse(buffer.slice(0, newline));
                    buffer = buffer.slice(newline + 1);
                }
            }
            if (done) break;
        }
        parse(buffer);
        if (!result) throw new Error("首页 Agent 响应中断，未返回最终结果。");
        return result;
    } finally {
        signal.removeEventListener("abort", abort);
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

export function recoverHomeMessages(messages: HomeMessage[], jobs: HomeJob[]): HomeMessage[] {
    return messages.map((message) => ({
        ...message,
        ...(message.steps ? { steps: message.steps.map((step) => step.status === "running" ? { ...step, status: "cancelled" as const, finishedAt: new Date().toISOString(), detail: "页面刷新中断了该步骤；不会自动重新采样。" } : step) } : {}),
        ...(message.role === "assistant" && message.jobId && !message.assetIds ? { assetIds: jobs.find((job) => job.id === message.jobId)?.assetIds || [] } : {}),
    }));
}

export function homeJobIsActive(job: HomeJob) {
    return job.status === "planning" || job.status === "queued" || job.status === "running";
}

export function recoverHomeJobs(jobs: HomeJob[]): HomeJob[] {
    return jobs.map((job) => {
        if (!homeJobIsActive(job)) return job;
        if (job.status !== "planning" && job.settings.kind === "video" && job.task?.id && job.task.provider === "openai" && job.task.model === homeModelValue(job.settings)) return { ...job, detail: "任务已保留，等待恢复远端状态。" };
        return { ...job, status: "failed", error: "页面刷新中断了本次请求，未自动重新采样。请确认远端状态后重新提交。", detail: "请求已中断" };
    });
}
