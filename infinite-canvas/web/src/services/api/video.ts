import axios from "axios";
import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { isLocalGatewayUrl } from "@/constant/app-mode";
import { dataUrlToFile, readFileAsDataUrl } from "@/lib/image-utils";
import { clampVideoSeconds, computeVideoSize, draftLongSideSize, draftShortSideSize, inferVideoRatio } from "@/lib/media-size";
import { buildAcceleratedReference } from "@/lib/canvas/reference-acceleration";
import { isFinalVideoResult, isStillImageUrl, rejectStillImageBlob } from "@/lib/video-result";
import { baseVideoWorkflowId, videoWorkflowId, resolveVideoWorkflowMode } from "@/lib/canvas/video-model-mode";
import { checkH3CanvasLimit } from "@/lib/canvas/h3-canvas-limit";
import { getMediaBlob, resolveMediaUrl, setMediaBlob, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { imageToDataUrl } from "@/services/image-storage";
import { boolConfig, buildApiUrl, modelOptionName, resolveModelRequestConfig, resolveModelScript, withLocalProxy, type AiConfig } from "@/stores/use-config-store";
import { runModelPlugin } from "./model-plugin";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

/** 后端在「生成成功但取回文件失败」时会带上它：视频其实躺在 ComfyUI 的 output 目录里，别让用户以为白跑了。 */
type VideoPartialOutput = { promptId?: string | null; filename?: string | null; subfolder?: string | null; type?: string | null };
type VideoResponse = { id: string; status?: string; error?: { message?: string }; url?: string; result_url?: string; video_url?: string; content?: { video_url?: string; url?: string } | null; preview?: { url?: string; mime?: string; step?: number; total?: number }; steps?: { step?: number; total?: number }; created_at?: string; completed_at?: string; partial_output?: VideoPartialOutput | null; partialOutput?: VideoPartialOutput | null };
type ApiVideoResponse = VideoResponse | { code?: number | string; data?: VideoResponse | null; msg?: string; message?: string; error?: { message?: string } };
type ApiEnvelope<T> = T | { code?: number | string; data?: T | null; msg?: string; message?: string; error?: { message?: string } };
type RequestOptions = { signal?: AbortSignal; params?: Record<string, unknown> };
type VideoMediaOptions = RequestOptions & { videos?: ReferenceVideo[]; audios?: ReferenceAudio[]; taskId?: string };
const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);


export type VideoGenerationResult = { blob?: Blob; url?: string; mimeType?: string };
export type VideoGenerationTask = { id: string; provider: "openai" | "gemini" | "plugin"; model: string };
export type VideoUpscaleSource = { name: string; type?: string; url?: string; storageKey?: string };
export type VideoUpscaleParams = { scale: number; resolution: number; fps?: number; seed?: number; batchSize?: number; colorCorrection?: string; factor?: number; detail?: number; color?: number; style?: string; motion?: string };

/** 视频超分方式 → 网关工作流模型。默认 SeedVR2，未传时保持旧行为。 */
export type VideoUpscaleMethod = "seedvr2" | "relayvsr" | "dlss5";
const VIDEO_UPSCALE_MODELS: Record<VideoUpscaleMethod, string> = {
    seedvr2: "video-seedvr2-upscale",
    relayvsr: "video-relayvsr-upscale",
    dlss5: "video-dlss5-upscale",
};
export type VideoInterpolateSource = VideoUpscaleSource;
export type VideoInterpolateParams = { multiplier: 2 | 3 };
/** 时间线片段：与视频编辑工作台的 EditClip 对齐，source 指向本次上传的第几个文件。 */
export type VideoMergeClip = { source: number; inPoint: number; outPoint: number; duration: number; start: number; track: number; layer?: number; volume: number };
export type VideoPreview = { url: string; mime?: string; step?: number; total?: number };
type WaitOptions = RequestOptions & { cancelOnAbort?: boolean; onPreview?: (preview: VideoPreview | null) => void; onSteps?: (steps: { step: number; total: number }) => void };
type GeminiInlineData = { bytesBase64Encoded: string; mimeType: string };
type GeminiVideoOperation = {
    name?: string;
    done?: boolean;
    error?: { message?: string };
    response?: { generateVideoResponse?: { generatedSamples?: Array<{ video?: { uri?: string } }> } };
};
export type VideoGenerationTaskState = { status: "pending"; preview?: VideoPreview; steps?: { step: number; total: number } } | { status: "completed"; result: VideoGenerationResult } | { status: "failed"; error: string; cancelled?: boolean };

export class VideoTaskError extends Error {
    constructor(message: string, readonly terminal = false, readonly status?: string) { super(message); this.name = terminal ? "VideoTaskFailed" : "VideoTaskError"; }
}

export async function ensureVideoTaskSupport(config: AiConfig) {
    const requestConfig = resolveModelRequestConfig(config, config.model || config.videoModel);
    if (!isLocalGatewayUrl(requestConfig.baseUrl) || requestConfig.apiFormat !== "openai" || resolveModelScript(config, config.model || config.videoModel)) throw new VideoTaskError("可恢复视频任务仅支持本地网关，不调用云端或模型脚本", true);
    try {
        const response = await axios.get(aiApiUrl(requestConfig, "/videos/capabilities"), { headers: aiHeaders(requestConfig), timeout: 5000 });
        if (response.data?.clientTaskId !== true) throw new Error();
        if (modelOptionName(config.model || config.videoModel) === "video-h3-pika-lipsync" && response.data?.lipSync !== 1) throw new Error();
    } catch { throw new VideoTaskError("网关尚未支持视频任务 ID 或连接失败，请检查并更新网关；未提交视频任务", true); }
}

/** Results for scripted (plugin) video models, which run their own create+poll in one shot at task creation. */
const pluginVideoResults = new Map<string, VideoGenerationResult>();

function aiApiUrl(config: AiConfig, path: string) {
    return buildApiUrl(config.baseUrl, path);
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationResult> {
    return waitForVideoGenerationTask(config, await createVideoGenerationTask(config, prompt, references, options), options);
}

export async function waitForVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: WaitOptions): Promise<VideoGenerationResult> {
    try {
        for (;;) {
            if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            const state = await pollVideoGenerationTask(config, task, options);
            if (state.status === "completed") {
                options?.onPreview?.(null);
                return state.result;
            }
            if (state.status === "failed") {
                options?.onPreview?.(null);
                throw new VideoTaskError(state.error, true, state.cancelled ? "cancelled" : "failed");
            }
            if (state.preview) options?.onPreview?.(state.preview);
            if (state.steps) options?.onSteps?.(state.steps);
            await delay(2500, options?.signal);
        }
    } catch (error) {
        // 只有用户主动停止才取消远端任务；页面卸载/切换节点仍保留可恢复的视频任务。
        if (options?.cancelOnAbort !== false && options?.signal?.aborted && options.signal.reason === "user-stop" && task.provider === "openai") {
            await cancelVideoGenerationTask(config, task).catch(() => undefined);
        }
        throw error;
    }
}

/** Cancel a queued/running gateway video task; safe to call after completion. */
export async function cancelVideoGenerationTask(config: AiConfig, task: Pick<VideoGenerationTask, "id" | "model">) {
    const requestConfig = resolveModelRequestConfig(config, task.model);
    return (await axios.post<{ status: string }>(aiApiUrl(requestConfig, `/videos/${task.id}/cancel`), {}, {
        headers: aiHeaders(requestConfig, "application/json"),
        timeout: 5000,
    })).data;
}

export function isVideoTaskFailed(error: unknown) {
    return error instanceof Error && error.name === "VideoTaskFailed";
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const selectedModel = (config.model || config.videoModel).trim();
    const effectiveMode = resolveVideoWorkflowMode(config, selectedModel, config.videoMode);
    const requestConfig = { ...resolveModelRequestConfig(config, selectedModel), videoMode: effectiveMode };
    const script = resolveModelScript(config, selectedModel);
    if (options?.taskId && (!/^video_[a-zA-Z0-9_-]{1,100}$/.test(options.taskId) || !isLocalGatewayUrl(requestConfig.baseUrl) || requestConfig.apiFormat !== "openai" || script)) throw new VideoTaskError("可恢复视频任务的 ID 或本地网关配置无效", true);
    if (script) return createPluginVideoTask(requestConfig, selectedModel, script, prompt, references, options);
    assertVideoConfig(requestConfig, requestConfig.model);
    if (requestConfig.apiFormat === "gemini") return createGeminiVideoTask(requestConfig, selectedModel, prompt, references, options);
    return createOpenAIVideoTask(requestConfig, selectedModel, prompt, references, options);
}

export async function createVideoUpscaleTask(config: AiConfig, source: VideoUpscaleSource, params: VideoUpscaleParams, options?: RequestOptions & { method?: VideoUpscaleMethod }): Promise<VideoGenerationTask> {
    const file = await referenceMediaToFile(source, "source.mp4", "invalidReferenceVideo", options);
    const method = options?.method === "relayvsr" ? "relayvsr" : options?.method === "dlss5" ? "dlss5" : "seedvr2";
    const model = VIDEO_UPSCALE_MODELS[method];
    const formData = new FormData();
    formData.append("video", file, file.name);
    formData.append("model", model);
    // 三种方法的参数互斥，只发本方法真正用到的字段，避免后端误用默认值。
    const payload =
        method === "relayvsr"
            ? { scale: params.scale, resolution: params.resolution, fps: params.fps ?? 24, seed: params.seed, factor: params.factor ?? 2, detail: params.detail ?? 1 }
            : method === "dlss5"
              ? {
                    // DLSS5 的倍率由 upscaling_mode 决定（1.5/1.724/2/3），不传 batch/color_correction。
                    scale: params.scale,
                    resolution: params.resolution,
                    fps: params.fps ?? 24,
                    factor: params.factor ?? 1.5,
                    detail: params.detail ?? 1,
                    color: params.color ?? 1,
                    style: params.style || "default",
                    motion: params.motion || "auto",
                }
              : {
                    scale: params.scale,
                    resolution: params.resolution,
                    fps: params.fps ?? 24,
                    seed: params.seed,
                    batch_size: params.batchSize ?? 5,
                    color_correction: params.colorCorrection || "wavelet",
                };
    formData.append("params", JSON.stringify(payload));
    const requestConfig = resolveModelRequestConfig(config, model);
    try {
        const created = unwrapVideoResponse(
            (await axios.post<ApiVideoResponse>(aiApiUrl(requestConfig, "/videos/upscale"), formData, {
                headers: aiHeaders(requestConfig),
                signal: options?.signal,
            })).data,
        );
        if (!created.id) throw new Error(apiText("noVideoTaskId"));
        return { id: created.id, provider: "openai", model };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

export async function createVideoInterpolateTask(config: AiConfig, source: VideoInterpolateSource, params: VideoInterpolateParams, options?: RequestOptions): Promise<VideoGenerationTask> {
    const file = await referenceMediaToFile(source, "source.mp4", "invalidReferenceVideo", options);
    const formData = new FormData();
    formData.append("video", file, file.name);
    formData.append("multiplier", `${params.multiplier}x`);
    const requestConfig = resolveModelRequestConfig(config, config.videoModel || config.model);
    try {
        const created = unwrapVideoResponse(
            (await axios.post<ApiVideoResponse>(aiApiUrl(requestConfig, "/videos/interpolate"), formData, {
                headers: aiHeaders(requestConfig),
                signal: options?.signal,
            })).data,
        );
        if (!created.id) throw new Error(apiText("noVideoTaskId"));
        return { id: created.id, provider: "openai", model: modelOptionName(config.videoModel || config.model) };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

export type VideoMergeSource = { name: string; type?: string; url?: string; storageKey?: string; duration?: number };
export type VideoMergeParams = {
    /** 按播放顺序排好的片段；source 是 sources 数组的下标。 */
    clips: VideoMergeClip[];
    sources: VideoMergeSource[];
    totalSeconds?: number;
    size?: string;
    fps?: number;
    /** 合并只在本地网关有实现；默认沿用当前视频模型所在的通道。 */
    model?: string;
};

/**
 * 把时间线合并成一个 mp4。
 *
 * 复用超分/插帧那套「上传素材 → 建任务 → 轮询 /v1/videos/:id」的链路：
 * 合并本身在网关用 ffmpeg 跑，前端不需要额外依赖，也不必把整条时间线塞进内存。
 */
export async function createVideoMergeTask(config: AiConfig, params: VideoMergeParams, options?: RequestOptions): Promise<VideoGenerationTask> {
    if (!params.clips.length) throw new Error(apiText("noVideoTask"));
    const formData = new FormData();
    // 同一素材被裁成两段时只上传一次，clips.source 复用它 —— 上传量是素材数而不是片段数。
    const files = await Promise.all(
        params.sources.map(async (source, index) => {
            return referenceMediaToFile({ ...source, name: source.name || `clip_${index + 1}.mp4` }, "source.mp4", "invalidReferenceVideo", options);
        }),
    );
    if (!files.length) throw new Error(apiText("noVideoTaskId"));
    // Resolution may finish out of order; append only after Promise.all so each
    // timeline.source continues to point to the intended multipart file.
    files.forEach(file => formData.append("videos", file, file.name));
    formData.append("timeline", JSON.stringify(params.clips));
    if (Number(params.totalSeconds) > 0) formData.append("total_seconds", String(params.totalSeconds));
    if (params.size) formData.append("size", params.size);
    if (Number(params.fps) > 0) formData.append("fps", String(params.fps));
    // 合并只是网关的 ffmpeg 拼接，不挑模型；但通道必须落在本地网关上，
    // 桌面版默认通道就是它，云端通道没有 /videos/merge 这条路由。
    // 显式传入带通道编码的模型名，create 和 poll 就会解析到同一个通道。
    const channelModel = params.model || config.videoModel || config.model;
    if (!channelModel) throw new Error(apiText("videoModelRequired"));
    const requestConfig = resolveModelRequestConfig(config, channelModel);
    try {
        const created = unwrapVideoResponse(
            (await axios.post<ApiVideoResponse>(aiApiUrl(requestConfig, "/videos/merge"), formData, {
                headers: aiHeaders(requestConfig),
                signal: options?.signal,
            })).data,
        );
        if (!created.id) throw new Error(apiText("noVideoTaskId"));
        return { id: created.id, provider: "openai", model: channelModel };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

export async function pollVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    if (task.provider === "plugin") {
        const result = pluginVideoResults.get(task.id);
        return result ? { status: "completed", result } : { status: "failed", error: apiText("pluginVideoExpired") };
    }
    const requestConfig = resolveModelRequestConfig(config, task.model);
    assertVideoConfig(requestConfig, requestConfig.model);
    if (task.provider === "gemini") return pollGeminiVideoTask(requestConfig, task, options);
    return pollOpenAIVideoTask(requestConfig, task, options);
}

export type VideoTaskResumeInfo = { status: string; createdAtMs: number | null; completedAtMs: number | null };

/** Gateway task state used when resuming a canvas timer; timestamps let the caller avoid ghost durations. */
export async function readVideoTaskResumeInfo(config: AiConfig, task: VideoGenerationTask): Promise<VideoTaskResumeInfo | null> {
    if (task.provider !== "openai") return null;
    const requestConfig = resolveModelRequestConfig(config, task.model);
    assertVideoConfig(requestConfig, requestConfig.model);
    const video = unwrapVideoResponse((await axios.get<ApiVideoResponse>(aiApiUrl(requestConfig, `/videos/${task.id}`), { headers: aiHeaders(requestConfig), timeout: 5000 })).data);
    const parseTime = (value?: string) => {
        const parsed = value ? Date.parse(value) : NaN;
        return Number.isFinite(parsed) ? parsed : null;
    };
    return {
        status: video.status || "running",
        createdAtMs: parseTime(video.created_at),
        completedAtMs: parseTime(video.completed_at),
    };
}

async function createPluginVideoTask(config: AiConfig, model: string, script: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
    const refs = await Promise.all(references.map((image) => imageToDataUrl(image)));
    const videos = await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const audios = await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    const result = videoPluginResult(
        await runModelPlugin({
            capability: "video",
            script,
            config,
            prompt,
            images: refs,
            videos,
            audios,
            params: {
                ...(options?.params || config.params || {}),
                seconds: normalizeVideoSeconds(config.videoSeconds),
                size: normalizeVideoSize(config.size, config.vquality),
                resolution: normalizeVideoResolution(config.vquality),
                ratio: videoAspectRatio(config.size),
                generateAudio: boolConfig(config.videoGenerateAudio, true),
                watermark: boolConfig(config.videoWatermark, false),
                mode: resolveVideoMode(config.videoMode, refs.length),
            },
            signal: options?.signal,
        }),
    );
    const id = nanoid();
    pluginVideoResults.set(id, result);
    return { id, provider: "plugin", model };
}

function videoPluginResult(result: unknown): VideoGenerationResult {
    if (result instanceof Blob) return { blob: result };
    if (typeof result === "string") return { url: result, mimeType: "video/mp4" };
    if (result && typeof result === "object") {
        const record = result as Record<string, unknown>;
        if (record.blob instanceof Blob) return { blob: record.blob };
        const url = [record.url, record.video_url, record.result_url].find((value) => typeof value === "string" && value) as string | undefined;
        if (url) return { url, mimeType: "video/mp4" };
    }
    throw new Error(apiText("scriptNoVideo"));
}

export async function storeGeneratedVideo(result: VideoGenerationResult, storageKey?: string): Promise<UploadedFile> {
    if (storageKey) {
        const existing = await getMediaBlob(storageKey);
        if (existing) return { url: await resolveMediaUrl(storageKey, ""), storageKey, bytes: existing.size, mimeType: existing.type };
        const blob = result.blob || (result.url ? (await axios.get<Blob>(withLocalProxy(result.url), { responseType: "blob" })).data : undefined);
        if (!blob) throw new Error(apiText("noPlayableVideo"));
        await assertVideoBlob(blob);
        return { url: await setMediaBlob(storageKey, blob), storageKey, bytes: blob.size, mimeType: blob.type };
    }
    if (result.blob) {
        await assertVideoBlob(result.blob);
        return uploadMediaFile(result.blob, "video");
    }
    if (result.url) {
        if (isStillImageUrl(result.url)) throw new Error(apiText("noPlayableVideo"));
        try {
            return await uploadMediaFile(result.url, "video");
        } catch {
            return { url: result.url, storageKey: "", bytes: 0, mimeType: result.mimeType || "video/mp4" };
        }
    }
    throw new Error(apiText("noPlayableVideo"));
}

async function readFileDurationMs(file: File): Promise<number> {
    if (typeof document === "undefined") return 0;
    return await new Promise((resolve) => {
        const url = URL.createObjectURL(file);
        const element = document.createElement("video");
        let settled = false;
        const finish = (value: number) => {
            if (settled) return;
            settled = true;
            URL.revokeObjectURL(url);
            resolve(value);
        };
        element.preload = "metadata";
        element.onloadedmetadata = () => finish(Number.isFinite(element.duration) ? element.duration * 1000 : 0);
        element.onerror = () => finish(0);
        element.src = url;
    });
}

async function createOpenAIVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const mode = resolveVideoMode(config.videoMode, references.length);
    const fastDraft = baseVideoWorkflowId(videoWorkflowId(config, model)) === "video-h3-fast";
    const frameMode = config.frameMode || (references.length >= 2 ? "both" : "first");
    const creationH3 = /^creation-video-h3-(768|1080)$/.test(modelOptionName(model));
    const hyperflow = baseVideoWorkflowId(videoWorkflowId(config, model)) === "video-hyperflow-ref2va-6p2";
    const lipSync = baseVideoWorkflowId(videoWorkflowId(config, model)) === "video-h3-pika-lipsync";
    if (lipSync && (mode !== "reference" || references.length + (options?.videos?.length || 0) !== 1 || (options?.audios?.length || 0) !== 1)) {
        throw new Error("对口型视频需要且仅需要一张人物图片或一段参考视频，以及一段驱动音频。");
    }
    if (hyperflow) {
        const videoCount = options?.videos?.length || 0;
        const audioCount = options?.audios?.length || 0;
        if (mode === "text" && (references.length || videoCount || audioCount)) throw new Error("文生视频不使用参考素材，请切换首尾帧或全参考模式。");
        if (mode === "frames" && (videoCount || audioCount || references.length !== (frameMode === "both" ? 2 : 1))) throw new Error("首尾帧素材数量不符：双帧需要两张图，单帧需要一张图，不能混入视频或音频。");
        if (mode === "reference" && (!references.length && !videoCount && !audioCount || references.length > 6 || videoCount > 1 || audioCount > 2)) throw new Error("全参考模式至少关联一个素材，最多 6 张图片、1 段视频、2 段音频。");
    }
    if (creationH3 && (references.length > 9 || (options?.videos?.length || 0) > 3 || (options?.audios?.length || 0) > 3)) throw new Error("创作H3最多支持9张图、3段视频、3段音频，不能静默截断引用。");
    // H3 角色替换的额度与网关绑定一致（6 图 / 1 源视频 / 2 音频）。超限必须报错拒绝：
    // 静默截断会让用户以为第 7 张角色参考也参与了换人，出片后才发现换错了人。
    const swapWorkflow = baseVideoWorkflowId(videoWorkflowId(config, model)) === "video-h3-character-swap";
    if (swapWorkflow) {
        const overImages = references.length > 6;
        const overVideos = (options?.videos?.length || 0) > 1;
        const overAudios = (options?.audios?.length || 0) > 2;
        if (overImages || overVideos || overAudios) {
            const parts = [
                overImages ? `${references.length} 张参考图（上限 6）` : "",
                overVideos ? `${options?.videos?.length} 段源视频（上限 1）` : "",
                overAudios ? `${options?.audios?.length} 段音频（上限 2）` : "",
            ].filter(Boolean).join("、");
            throw new Error(`H3 角色替换超出入参上限：${parts}。请先删掉多余的参考，避免被静默丢弃。`);
        }
    }
    const selectedImages = references.slice(0, mode === "text" ? 0 : mode === "frames" ? 2 : creationH3 ? 9 : 6);
    const selectedVideos = mode === "reference" ? (options?.videos || []).slice(0, creationH3 ? 3 : 1) : [];
    const selectedAudios = mode === "reference" ? (options?.audios || []).slice(0, creationH3 ? 3 : 2) : [];
    const requestSize = fastDraft ? normalizeFastDraftSize(config.size, config.vquality) : normalizeVideoSize(config.size, config.vquality) || "1280x720";
    // H3 画布的硬上限是 1920×1088 = 2,088,960 像素（模型侧 MAX_PIXELS）。
    // 4K 卡片会算出 3840x2176（上限的 4 倍），以前要跑到 ComfyUI 才报错。
    // 这里提前拦下，并算出建议尺寸，省掉一轮 GPU 排队。
    const limitCheck = checkH3CanvasLimit(requestSize);
    if (limitCheck.exceeded) throw new Error(limitCheck.message);
    const accelerateReference = Boolean(config.referenceAcceleration) && !creationH3 && mode === "reference" && !fastDraft && selectedImages.length > 1;
    let images: File[];
    if (accelerateReference) {
        const match = /^(\d+)x(\d+)$/.exec(requestSize);
        const target = { width: match ? Number(match[1]) : 1280, height: match ? Number(match[2]) : 720 };
        images = [dataUrlToFile(await buildAcceleratedReference(selectedImages, target))];
    } else {
        images = await Promise.all(selectedImages.map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) })));
    }
    const videos = await Promise.all(selectedVideos.map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const audios = await Promise.all(selectedAudios.map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    const ratio = inferVideoRatio(config.size || "16:9");
    const body = new FormData();
    if (options?.taskId) body.append("task_id", options.taskId);
    body.append("model", modelOptionName(model));
    body.append("prompt", prompt);
    body.append("seconds", normalizeVideoSeconds(config.videoSeconds));
    body.append("size", requestSize);
    if (ratio && ratio !== "auto") {
        body.append("ratio", ratio);
    }
    body.append("resolution_name", normalizeVideoResolution(config.vquality));
    body.append("generate_audio", String(boolConfig(config.videoGenerateAudio, true)));
    body.append("watermark", String(boolConfig(config.videoWatermark, false)));
    body.append("mode", mode);
    const requestParams = {
        ...(options?.params || config.params || {}),
        ...(!creationH3 && config.videoInterpolation && config.videoInterpolation !== "off" ? { interpolation: config.videoInterpolation } : {}),
        ...(!creationH3 && !lipSync ? { transition_step: config.videoSelfLiftMode === "quality" ? 5 : 6 } : {}),
        ...(mode === "frames" ? { frameMode } : {}),
    };
    if (Object.keys(requestParams).length) {
        body.append("params", JSON.stringify(requestParams));
    }
    if (mode === "frames") {
        if ((frameMode === "first" || frameMode === "both") && images[0]) {
            body.append("first_frame", images[0], "first.png");
            if (!hyperflow) body.append("images", images[0], "first.png");
        }
        if (frameMode === "last" || frameMode === "both") {
            const last = frameMode === "both" ? images[1] : images[0];
            if (last) {
                body.append("last_frame", last, "last.png");
                if (!hyperflow) body.append("images", last, "last.png");
            }
        }
    } else if (mode === "reference") {
        images.forEach((file, idx) => {
            if (!creationH3 && !hyperflow && !lipSync) body.append("image[]", file, `ref_${idx + 1}.png`);
            body.append("images", file, `ref_${idx + 1}.png`);
        });
    }
    videos.forEach((file) => body.append(creationH3 ? "videos" : "video[]", file));
    audios.forEach((file) => body.append(creationH3 ? "audios" : "audio[]", file));
    // 角色替换等「跟随源视频」的工作流靠它算帧数：ffprobe 探不到时后端用这个时长兜底。
    if (mode === "reference" && selectedVideos.length) {
        let durationMs = Number(selectedVideos[0]?.durationMs) || 0;
        if (!durationMs && videos[0]) durationMs = await readFileDurationMs(videos[0]);
        if (Number.isFinite(durationMs) && durationMs > 0) {
            body.append("source_duration_seconds", String(durationMs / 1000));
        }
    }
    options?.signal?.throwIfAborted();
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(aiApiUrl(config, "/videos"), body, { headers: aiHeaders(config), signal: options?.signal })).data);
        if (options?.taskId && created.id !== options.taskId) throw new VideoTaskError("网关未返回预存的视频任务 ID；已保留原 ID，未自动重发，请检查网关版本");
        if (!created.id) throw new Error(apiText("noVideoTaskId"));
        return { id: created.id, provider: "openai", model };
    } catch (error) {
        if (options?.taskId) {
            if (error instanceof VideoTaskError) throw error;
            const status = axios.isAxiosError(error) ? error.response?.status : undefined;
            if (status && status < 500 && ![408, 429].includes(status)) throw new VideoTaskError(readAxiosError(error, apiText("videoTaskCreateFailed")), true);
            // 回包丢失/超时只能按预存 ID 查询，绝不再次 POST。
            return { id: options.taskId, provider: "openai", model };
        }
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

async function pollOpenAIVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const video = unwrapVideoResponse((await axios.get<ApiVideoResponse>(aiApiUrl(config, `/videos/${task.id}`), { headers: aiHeaders(config), signal: options?.signal })).data);
        if (task.id.startsWith("video_") && (video.id !== task.id || !["queued", "running", "cancelling", "completed", "failed", "cancelled"].includes(video.status || ""))) throw new VideoTaskError("网关未返回有效视频任务，已保留 ID；未自动重新提交");
        const url = videoResultUrl(video);
        if (url && isFinalVideoResult(video.status)) return { status: "completed", result: await videoResultFromUrl(url, options) };
        if (video.status === "completed") {
            const content = await axios.get<Blob>(aiApiUrl(config, `/videos/${task.id}/content`), { headers: aiHeaders(config), responseType: "blob", signal: options?.signal });
            await assertVideoBlob(content.data);
            return { status: "completed", result: { blob: content.data } };
        }
        if (video.status === "failed" || video.status === "cancelled") {
            const partial = video.partialOutput || video.partial_output || null;
            const reason = readApiErrorMessage(video.error?.message) || apiText("videoGenerationFailed");
            // 视频已经渲染好了，只是网关没能把它取回来。这条线索比"失败"本身有用得多。
            if (partial?.filename) {
                const where = [partial.subfolder, partial.filename].filter(Boolean).join("/");
                return { status: "failed", error: apiText("videoOutputPartial", { reason, file: where }) };
            }
            return { status: "failed", error: reason, cancelled: video.status === "cancelled" };
        }
        const preview = video.preview?.url
            ? {
                  url: resolvePreviewUrl(config, video.preview.url),
                  mime: video.preview.mime,
                  step: video.preview.step,
                  total: video.preview.total,
              }
            : undefined;
        const totalSteps = Number(video.steps?.total) || 0;
        const steps = totalSteps > 0
            ? { step: Math.min(totalSteps, Math.max(0, Number(video.steps?.step) || 0)), total: totalSteps }
            : undefined;
        return { status: "pending", preview, steps };
    } catch (error) {
        if (axios.isAxiosError(error) && error.response?.status === 404) throw new VideoTaskError("暂未找到视频任务，已保留任务 ID；重新加载项目可继续查询，不会自动重新提交");
        throw new Error(readAxiosError(error, apiText("videoTaskQueryFailed")));
    }
}

function resolvePreviewUrl(config: AiConfig, url: string) {
    try {
        return new URL(url, config.baseUrl).toString();
    } catch {
        return url;
    }
}

async function videoResultFromUrl(url: string, options?: RequestOptions): Promise<VideoGenerationResult> {
    if (isStillImageUrl(url)) throw new Error(apiText("noPlayableVideo"));
    let blob: Blob;
    try {
        blob = (await axios.get<Blob>(withLocalProxy(url), { responseType: "blob", signal: options?.signal })).data;
    } catch (error) {
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        // Some hosted services prohibit JS downloads but allow direct video playback.
        return { url, mimeType: "video/mp4" };
    }
    // A received image/error is a validation failure, never a CORS URL fallback.
    await assertVideoBlob(blob);
    return { blob };
}

async function createGeminiVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const images = await Promise.all(references.map((image) => imageToDataUrl(image)));
    const videos = await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const audios = await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    const mode = resolveVideoMode(config.videoMode, images.length);
    const instance: Record<string, unknown> = { prompt };
    if (mode === "frames") {
        if (images[0]) instance.image = parseDataUrlInline(images[0]);
        if (images[1]) instance.lastFrame = parseDataUrlInline(images[1]);
    } else {
        instance.referenceImages = images.map((dataUrl) => ({ image: parseDataUrlInline(dataUrl), referenceType: "asset" }));
    }
    if (videos[0]) instance.video = await fileToGeminiInline(videos[0]);
    if (audios[0]) instance.audio = await fileToGeminiInline(audios[0]);
    try {
        const created = unwrapEnvelope((await axios.post<ApiEnvelope<GeminiVideoOperation>>(geminiVideoUrl(config, model, "predictLongRunning"), {
            instances: [instance],
            parameters: {
                aspectRatio: videoAspectRatio(config.size),
                durationSeconds: Number(normalizeVideoSeconds(config.videoSeconds)) || 8,
                resolution: normalizeVideoResolution(config.vquality),
                generateAudio: boolConfig(config.videoGenerateAudio, true),
                addWatermark: boolConfig(config.videoWatermark, false),
            },
        }, { headers: geminiVideoHeaders(config), signal: options?.signal })).data, apiText("noVideoTask"));
        if (!created.name) throw new Error(apiText("noVideoTaskId"));
        return { id: created.name, provider: "gemini", model };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

async function pollGeminiVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const state = unwrapEnvelope((await axios.get<ApiEnvelope<GeminiVideoOperation>>(geminiOperationUrl(config, task.id), { headers: geminiVideoHeaders(config), signal: options?.signal })).data, apiText("videoTaskQueryFailed"));
        if (state.error) return { status: "failed", error: readApiErrorMessage(state.error.message) || apiText("videoGenerationFailed") };
        if (!state.done) return { status: "pending" };
        const uri = state.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
        if (!uri) return { status: "failed", error: apiText("noPlayableVideo") };
        const url = uri.includes("key=") ? uri : `${uri}${uri.includes("?") ? "&" : "?"}key=${config.apiKey}`;
        return { status: "completed", result: await videoResultFromUrl(url, options) };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskQueryFailed")));
    }
}

function assertVideoConfig(config: AiConfig, model: string) {
    if (!model) throw new Error(apiText("videoModelRequired"));
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
}

function geminiVideoBaseUrl(config: Pick<AiConfig, "baseUrl">) {
    const normalizedBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    return lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/v1beta") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1beta`;
}

function geminiVideoUrl(config: Pick<AiConfig, "baseUrl">, model: string, action: string) {
    return withLocalProxy(`${geminiVideoBaseUrl(config)}/models/${encodeURIComponent(modelOptionName(model).replace(/^models\//, ""))}:${action}`);
}

function geminiOperationUrl(config: Pick<AiConfig, "baseUrl">, name: string) {
    return withLocalProxy(`${geminiVideoBaseUrl(config)}/${name.replace(/^\//, "")}`);
}

function geminiVideoHeaders(config: Pick<AiConfig, "apiKey">) {
    return { "x-goog-api-key": config.apiKey, "Content-Type": "application/json" };
}

function videoAspectRatio(size: string) {
    const ratio = inferVideoRatio(size);
    return ratio === "auto" ? "16:9" : ratio;
}

function parseDataUrlInline(dataUrl: string, fallbackType = "image/png"): GeminiInlineData {
    const match = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
    return { bytesBase64Encoded: match?.[2] || "", mimeType: match?.[1] || fallbackType };
}

async function fileToGeminiInline(file: File): Promise<GeminiInlineData> {
    return parseDataUrlInline(await readFileAsDataUrl(file), file.type || "application/octet-stream");
}

async function referenceMediaToFile(item: { name: string; type?: string; url?: string; storageKey?: string }, fallbackName: string, errorKey: "invalidReferenceVideo" | "invalidReferenceAudio", options?: RequestOptions) {
    let blob = item.storageKey ? await getMediaBlob(item.storageKey) : null;
    if (!blob) {
        const url = item.storageKey ? await resolveMediaUrl(item.storageKey, item.url || "") : item.url || "";
        if (!url) throw new Error(apiText(errorKey));
        try {
            blob = await (await fetch(url, { signal: options?.signal })).blob();
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            throw new Error(apiText(errorKey));
        }
    }
    if (!blob.size) throw new Error(apiText(errorKey));
    const { name, type } = await referenceMediaFileInfo(blob, item, fallbackName, errorKey);
    return new File([blob], name, { type });
}

/** 资产标题是显示名而非磁盘文件名；只修正上传副本，不改标题、原文件或字节。 */
async function referenceMediaFileInfo(blob: Blob, item: { name: string; type?: string }, fallbackName: string, errorKey: "invalidReferenceVideo" | "invalidReferenceAudio") {
    const extensions: Record<string, string> = {
        "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/vnd.wave": "wav",
        "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a",
        "audio/flac": "flac", "audio/x-flac": "flac", "audio/ogg": "ogg", "application/ogg": "ogg", "audio/opus": "opus",
        "audio/aac": "aac", "audio/x-aac": "aac", "audio/x-ms-wma": "wma", "audio/aiff": "aiff", "audio/x-aiff": "aiff",
        "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "audio/webm": "webm",
        "video/x-matroska": "mkv", "audio/x-matroska": "mkv", "video/x-msvideo": "avi", "video/x-m4v": "m4v",
    };
    const mime = (value = "") => value.split(";", 1)[0].trim().toLowerCase();
    const blobType = mime(blob.type), itemType = mime(item.type);
    let type = extensions[blobType] ? blobType : extensions[itemType] ? itemType : blobType || itemType || "application/octet-stream";
    const name = item.name?.trim() || "";
    const supported = errorKey === "invalidReferenceAudio"
        ? /\.(wav|mp3|flac|ogg|opus|m4a|aac|wma|aiff?|mp4|mov|webm|mkv|m4v)$/i
        : /\.(mp4|mov|webm|mkv|avi|m4v)$/i;
    if (supported.test(name)) return { name, type };
    // 历史 Blob 可能没有 MIME。仅识别明确容器头，不把未知内容一律假冒 MP3。
    if (!extensions[type]) {
        const bytes = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
        const text = (start: number, length: number) => String.fromCharCode(...bytes.slice(start, start + length));
        if (text(0, 4) === "RIFF" && text(8, 4) === "WAVE") type = "audio/wav";
        else if (text(0, 4) === "fLaC") type = "audio/flac";
        else if (text(0, 4) === "OggS") type = "audio/ogg";
        else if (text(0, 3) === "ID3") type = "audio/mpeg";
        else if (text(4, 4) === "ftyp") type = errorKey === "invalidReferenceAudio" ? "audio/mp4" : "video/mp4";
    }
    const extension = extensions[type];
    // 后端继续探测真实音轨；文件名/MIME 仅用于上传命名，不代替内容校验。
    return { name: extension ? `${name || fallbackName.replace(/\.[^.]+$/, "")}.${extension}` : name || fallbackName, type };
}

function normalizeVideoSeconds(value: string) {
    return clampVideoSeconds(value);
}

function resolveVideoMode(mode: string | undefined, imageCount: number) {
    if (mode === "text" || mode === "reference" || mode === "frames") return mode;
    return imageCount > 2 ? "reference" : "frames";
}

function normalizeVideoSize(value: string, resolution?: string) {
    const selectedResolution = resolution || "720";
    if (!value || value === "auto") return computeVideoSize(selectedResolution, "16:9");
    // 自定义 W/H 直接按像素提交，不再被分辨率档覆盖；/32 对齐仍由网关工作流绑定处理。
    if (/^\d+[xX]\d+$/.test(String(value).trim())) return String(value).trim();
    // A stale pixel size must not override the selected 480/720/1080 tier.
    const ratio = inferVideoRatio(value);
    return computeVideoSize(selectedResolution, ratio === "auto" ? "16:9" : ratio);
}

function normalizeFastDraftSize(value: string, resolution?: string) {
    const tier = String(resolution || "") === "480" ? "480" : "448";
    const ratio = inferVideoRatio(value || "16:9");
    const safeRatio = ratio === "auto" ? "16:9" : ratio;
    return tier === "480" ? draftShortSideSize(safeRatio, 480) : draftLongSideSize(safeRatio, 448);
}

function normalizeVideoResolution(value: string) {
    if (value === "low") return "480p";
    if (value === "auto" || value === "high" || value === "medium") return "720p";
    const resolution = value.replace(/p$/i, "") || "720";
    return `${resolution}p`;
}

function unwrapVideoResponse(payload: ApiVideoResponse) {
    return unwrapEnvelope(payload, apiText("noVideoTask"));
}

function unwrapEnvelope<T>(payload: ApiEnvelope<T>, emptyMessage: string): T {
    if (!payload) throw new Error(emptyMessage);
    if (typeof payload === "object" && "code" in payload && payload.code !== undefined) {
        if (payload.code !== 0 && payload.code !== "0") throw new Error(readApiErrorMessage(payload) || apiText("requestFailed"));
        if (!payload.data) throw new Error(emptyMessage);
        return payload.data;
    }
    return payload as T;
}

function videoResultUrl(payload: VideoResponse) {
    return [payload.video_url, payload.result_url, payload.url, payload.content?.video_url, payload.content?.url].find((url) => typeof url === "string" && (isPublicMediaUrl(url) || /\.mp4(\?|#|$)/i.test(url)));
}

function readApiErrorMessage(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            const inner = readApiErrorMessage(parsed) || value;
            if (inner === value && typeof parsed === "object" && Object.keys(parsed).length === 0) return "";
            return inner;
        } catch {
            if (/^\s*<(!doctype\s+html|html[\s>])/i.test(value)) return apiText("htmlError", { preview: `${value.slice(0, 80)}...` });
            return value;
        }
    }
    if (typeof value !== "object") return "";
    const payload = value as { msg?: unknown; message?: unknown; error?: unknown; detail?: unknown };
    // error may be a string or an object containing a message.
    const errorMsg =
        typeof payload.error === "string"
            ? payload.error
            : (payload.error as { message?: unknown })?.message;
    return (
        readApiErrorMessage(payload.msg) ||
        readApiErrorMessage(payload.message) ||
        readApiErrorMessage(errorMsg) ||
        readApiErrorMessage(payload.detail) ||
        ""
    );
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return apiText("requestCanceled");
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; message?: string; code?: number | string }>(error)) {
        if (!error.response && error.code === "ERR_NETWORK") return apiText("requestFailed");
        const responseData = error.response?.data;
        return readApiErrorMessage(responseData) || statusMessage(error.response?.status, fallback);
    }
    if (error instanceof DOMException && error.name === "AbortError") return apiText("requestCanceled");
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

function statusMessage(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return apiText("authenticationFailed");
    if (status === 429) return apiText("rateLimited");
    return status ? `${fallback}（${status}）` : fallback;
}

async function assertVideoBlob(blob: Blob) {
    await rejectStillImageBlob(blob, apiText("noPlayableVideo"));
    if (!blob.type.includes("json")) return;
    let payload: { code?: number; msg?: string; error?: { message?: string } };
    try {
        payload = JSON.parse(await blob.text()) as { code?: number; msg?: string; error?: { message?: string } };
    } catch {
        return;
    }
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(readApiErrorMessage(payload) || apiText("videoDownloadFailed"));
    if (payload.error?.message) throw new Error(readApiErrorMessage(payload.error.message) || payload.error.message);
}

function isPublicMediaUrl(value: string) {
    return /^https?:\/\//i.test(value || "");
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
            "abort",
            () => {
                clearTimeout(timer);
                reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
        );
    });
}
