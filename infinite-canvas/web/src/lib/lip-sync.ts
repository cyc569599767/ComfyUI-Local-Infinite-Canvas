import localforage from "localforage";
import { nanoid } from "nanoid";
import { isLocalGatewayUrl, LOCAL_GATEWAY_BASE_URL } from "@/constant/app-mode";
import { createGenerationLogController, generationIsActive, type GenerationLogBase } from "@/lib/generation-log";
import { archiveGenerationOutput } from "@/lib/generation-log-assets";
import { fetchRegisteredWorkflows, type RegisteredWorkflow } from "@/services/api/resources";
import { cancelVideoGenerationTask, createVideoGenerationTask, ensureVideoTaskSupport, isVideoTaskFailed, storeGeneratedVideo, waitForVideoGenerationTask, type VideoGenerationTask } from "@/services/api/video";
import { getMediaBlob, readAudioMeta, resolveMediaUrl, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { getImageBlob, resolveImageUrl, uploadImage } from "@/services/image-storage";
import type { AiConfig } from "@/stores/use-config-store";
import type { ReferenceAudio } from "@/types/media";

export const LIP_SYNC_WORKFLOW = "video-h3-pika-lipsync";
export const LIP_SYNC_PROMPT = "参考人物自然地跟随音频唱歌或说话，口型与声音同步，保持人物的面容、发型和服装一致，表情自然，动作克制，镜头稳定。";
export const LIP_SYNC_RATIOS = ["original", "9:16", "16:9", "1:1", "3:4", "4:3"] as const;
export type LipSyncAttention = "comfy kitchen attention" | "pytorch attention";
export type LipSyncMediaKind = "image" | "video" | "audio";
export type LipSyncReference = { kind: "image" | "video"; id: string; name: string; type: string; storageKey: string; url: string; width?: number; height?: number; durationMs?: number };
export type LipSyncDraft = {
    activeLogId: string | null;
    inputKind: "image" | "video";
    reference?: LipSyncReference;
    audio?: ReferenceAudio;
    prompt: string;
    resolution: "480" | "720" | "custom";
    ratio: (typeof LIP_SYNC_RATIOS)[number];
    width: number;
    height: number;
    steps: number;
    seed: string;
    firstSeconds: string;
    loraStrength: number;
    attention: LipSyncAttention;
};
export type LipSyncParams = { steps: number; seed?: number; firstSeconds: number; loraStrength: number; attention: LipSyncAttention };
export type LipSyncLog = GenerationLogBase & {
    input: LipSyncDraft;
    params: LipSyncParams;
    size: string;
    baseUrl: string;
    task: VideoGenerationTask;
    outputStorageKey: string;
    submissionAttempted?: boolean;
    remoteCompleted?: boolean;
    video?: UploadedFile;
    steps?: { step: number; total: number };
    completedAt?: number;
    resumeAvailable?: boolean;
    cancelRequested?: boolean;
};

export function newLipSyncDraft(): LipSyncDraft {
    return { activeLogId: null, inputKind: "image", prompt: LIP_SYNC_PROMPT, resolution: "480", ratio: "original", width: 864, height: 480, steps: 8, seed: "", firstSeconds: "", loraStrength: 0.75, attention: "comfy kitchen attention" };
}

export function lipSyncSize(draft: LipSyncDraft) {
    let width = draft.width,
        height = draft.height;
    if (draft.resolution !== "custom") {
        const ratio = draft.ratio === "original" ? (draft.reference?.width || 1) / (draft.reference?.height || 1) : Number(draft.ratio.split(":")[0]) / Number(draft.ratio.split(":")[1]);
        const short = Number(draft.resolution);
        width = ratio >= 1 ? short * ratio : short;
        height = ratio >= 1 ? short : short / ratio;
    }
    if (![width, height].every((value) => Number.isFinite(value) && value > 0)) throw new Error("请输入有效的输出宽高");
    width = Math.max(32, Math.round(width / 32) * 32);
    height = Math.max(32, Math.round(height / 32) * 32);
    if (width * height > 1920 * 1088) throw new Error("画面超过 1920 × 1088 的总像素上限，请降低清晰度或自定义宽高");
    return `${width}x${height}`;
}

export function lipSyncParams(draft: LipSyncDraft): LipSyncParams {
    const firstSeconds = draft.firstSeconds.trim() ? Number(draft.firstSeconds) : 0;
    const seed = draft.seed.trim() ? Number(draft.seed) : undefined;
    if (!Number.isInteger(draft.steps) || draft.steps < 1 || draft.steps > 50) throw new Error("步数应为 1–50 的整数");
    if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0)) throw new Error("种子应为非负安全整数，留空使用随机种子");
    if (!Number.isFinite(firstSeconds) || firstSeconds < 0 || firstSeconds > 149 || (firstSeconds > 0 && firstSeconds < 0.2)) throw new Error("截取时长应为 0.2–149 秒，0 或留空表示整段");
    if (!Number.isFinite(draft.loraStrength) || draft.loraStrength < 0 || draft.loraStrength > 1.5) throw new Error("LoRA 强度应在 0–1.5 之间");
    if (!["comfy kitchen attention", "pytorch attention"].includes(draft.attention)) throw new Error("请选择支持的 attention 实现");
    return { steps: draft.steps, ...(seed === undefined ? {} : { seed }), firstSeconds, loraStrength: draft.loraStrength, attention: draft.attention };
}

/** 显式构造配置，不继承云通道、脚本或其他工作流的参数。 */
export function lipSyncConfig(size: string, params: LipSyncParams, baseUrl = LOCAL_GATEWAY_BASE_URL): AiConfig {
    if (!isLocalGatewayUrl(baseUrl)) throw new Error("对口型任务只能使用本地网关");
    return {
        channelMode: "local",
        baseUrl,
        apiKey: "local",
        apiFormat: "openai",
        channels: [],
        models: [LIP_SYNC_WORKFLOW],
        model: LIP_SYNC_WORKFLOW,
        videoModel: LIP_SYNC_WORKFLOW,
        imageModel: "",
        textModel: "",
        audioModel: "",
        audioVoice: "",
        audioFormat: "",
        audioSpeed: "1",
        audioInstructions: "",
        videoSeconds: "0",
        vquality: "720",
        videoGenerateAudio: "true",
        videoWatermark: "false",
        videoMode: "reference",
        videoInterpolation: "off",
        systemPrompt: "",
        reasoningEffort: "auto",
        quality: "auto",
        size,
        background: "",
        count: "1",
        canvasImageCount: "1",
        proxyEnabled: false,
        proxyUrl: "",
        nodeRegenerateBehavior: "new-node",
        autoFocusOnSelect: false,
        progressRingSkin: "amber",
        referenceAcceleration: false,
        params: { ...params },
    };
}

export function lipSyncDependencyError(entries: RegisteredWorkflow[]) {
    const workflow = entries.find((item) => item.id === LIP_SYNC_WORKFLOW);
    if (!workflow) return "本地网关尚未注册对口型工作流，请更新网关并检查工作流文件。";
    if (workflow.enabled === false) return "对口型工作流已被禁用，请先启用。";
    if (workflow.availability?.available !== true)
        return (
            workflow.availability?.problems
                ?.map((item) => item.message)
                .filter(Boolean)
                .join("；") || "尚未确认模型和节点依赖可用，请检查 ComfyUI 连接与依赖后重试。"
        );
    return "";
}

export async function checkLipSyncDependencies() {
    const error = lipSyncDependencyError(await fetchRegisteredWorkflows());
    if (error) throw new Error(error);
    await ensureVideoTaskSupport(lipSyncConfig("512x512", lipSyncParams(newLipSyncDraft())));
}

export function createLipSyncLog(input: LipSyncDraft): LipSyncLog {
    if (!input.reference?.storageKey || input.reference.kind !== input.inputKind) throw new Error("请先上传或选择人物参考素材");
    if (!input.audio?.storageKey) throw new Error("请先上传或选择驱动音频");
    if (!input.prompt.trim()) throw new Error("请填写画面描述");
    const params = lipSyncParams(input);
    if (!params.firstSeconds && (input.audio.durationMs || 0) > 149000) throw new Error("整段音频超过 149 秒，请设置「只生成前几秒」或先截取音频");
    if (input.reference.kind === "video" && input.reference.durationMs !== undefined && (input.reference.durationMs < 2000 || input.reference.durationMs > 15000)) throw new Error("参考视频应为 2–15 秒，请先裁剪；不会自动截断或只取首帧");
    const id = nanoid();
    return {
        id,
        createdAt: Date.now(),
        status: "queued",
        input: { ...input, activeLogId: id },
        params,
        size: lipSyncSize(input),
        baseUrl: LOCAL_GATEWAY_BASE_URL,
        task: { id: `video_${nanoid()}`, provider: "openai", model: LIP_SYNC_WORKFLOW },
        outputStorageKey: `video:lip-sync-${id}`,
    };
}

function storedUrl(url = "", storageKey?: string) {
    return storageKey || url.startsWith("blob:") ? "" : url;
}
export function serializeLipSyncDraft(draft: LipSyncDraft): LipSyncDraft {
    return {
        ...draft,
        reference: draft.reference ? { ...draft.reference, url: storedUrl(draft.reference.url, draft.reference.storageKey) } : undefined,
        audio: draft.audio ? { ...draft.audio, url: storedUrl(draft.audio.url, draft.audio.storageKey) } : undefined,
    };
}
export function serializeLipSyncLog(log: LipSyncLog): LipSyncLog {
    return { ...log, input: serializeLipSyncDraft(log.input), video: log.video ? { ...log.video, url: storedUrl(log.video.url, log.video.storageKey) } : undefined };
}
export async function normalizeLipSyncDraft(draft: LipSyncDraft): Promise<LipSyncDraft> {
    const reference = draft.reference;
    return {
        ...draft,
        reference: reference ? { ...reference, url: await (reference.kind === "image" ? resolveImageUrl(reference.storageKey, "") : resolveMediaUrl(reference.storageKey, "")) } : undefined,
        audio: draft.audio ? { ...draft.audio, url: await resolveMediaUrl(draft.audio.storageKey, "") } : undefined,
    };
}
async function normalizeLipSyncLog(log: LipSyncLog): Promise<LipSyncLog> {
    return { ...log, input: await normalizeLipSyncDraft(log.input), video: log.video ? { ...log.video, url: await resolveMediaUrl(log.video.storageKey, "") } : undefined };
}

const logStore = localforage.createInstance({ name: "infinite-canvas", storeName: "lip_sync_generation_logs" });
const draftStore = localforage.createInstance({ name: "infinite-canvas", storeName: "lip_sync_drafts" });
export const lipSyncGenerationLogs = createGenerationLogController<LipSyncLog>({
    read: async () => {
        const logs: LipSyncLog[] = [];
        await logStore.iterate<LipSyncLog, void>((value) => {
            logs.push(value);
        });
        return Promise.all(logs.map(normalizeLipSyncLog));
    },
    write: (log) => logStore.setItem(log.id, serializeLipSyncLog(log)),
    remove: (id) => logStore.removeItem(id),
});

/** 保存过的新建空态优先于历史，刷新不能把新草稿替换成最近任务。 */
export function restoreLipSyncDraft(saved: LipSyncDraft | null, logs: LipSyncLog[]) {
    if (saved) return saved;
    const latest = logs.find(generationIsActive) || logs[0];
    return latest ? { ...latest.input, activeLogId: latest.id } : newLipSyncDraft();
}
export function createLipSyncDraftController(storage: { read: () => Promise<LipSyncDraft | null>; write: (draft: LipSyncDraft) => Promise<unknown> }) {
    let snapshot = { draft: newLipSyncDraft(), ready: false, error: "" };
    let loading: Promise<void> | undefined;
    let writes: Promise<unknown> = Promise.resolve();
    const listeners = new Set<() => void>();
    const publish = (patch: Partial<typeof snapshot>) => {
        snapshot = { ...snapshot, ...patch };
        listeners.forEach((listener) => listener());
    };
    return {
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        getSnapshot: () => snapshot,
        load(logs: LipSyncLog[]) {
            if (snapshot.ready) return Promise.resolve();
            if (loading) return loading;
            loading = storage
                .read()
                .then((saved) => {
                    publish({ draft: restoreLipSyncDraft(saved, logs), ready: true, error: "" });
                })
                .catch((error) => {
                    publish({ error: lipSyncError(error) });
                    throw error;
                })
                .finally(() => {
                    loading = undefined;
                });
            return loading;
        },
        save(draft: LipSyncDraft) {
            publish({ draft });
            const write = writes
                .then(() => storage.write(draft))
                .then(
                    () => {
                        publish({ error: "" });
                    },
                    (error) => {
                        publish({ error: lipSyncError(error) });
                        throw error;
                    },
                );
            writes = write.catch(() => undefined);
            return write;
        },
    };
}
export const lipSyncDrafts = createLipSyncDraftController({
    read: async () => {
        const saved = await draftStore.getItem<LipSyncDraft>("current");
        return saved ? normalizeLipSyncDraft(saved) : null;
    },
    write: (draft) => draftStore.setItem("current", serializeLipSyncDraft(draft)),
});

export function createLipSyncMediaGuard() {
    let epoch = 0;
    const serials = { image: 0, video: 0, audio: 0 };
    return {
        invalidate() {
            epoch++;
        },
        begin(kind: LipSyncMediaKind) {
            const version = ++serials[kind],
                currentEpoch = epoch;
            return () => epoch === currentEpoch && serials[kind] === version;
        },
    };
}

export async function prepareLipSyncMedia(kind: LipSyncMediaKind, input: File | { name: string; url: string; storageKey?: string; width?: number; height?: number; durationMs?: number }): Promise<LipSyncReference | ReferenceAudio> {
    let stored: Partial<UploadedFile> & { url: string; storageKey?: string };
    if (input instanceof File) {
        if (!input.type.startsWith(`${kind}/`)) throw new Error(`请选择${kind === "image" ? "图片" : kind === "video" ? "视频" : "音频"}文件`);
        stored = kind === "image" ? await uploadImage(input) : await uploadMediaFile(input, kind);
    } else if (input.storageKey) {
        const blob = await (kind === "image" ? getImageBlob(input.storageKey) : getMediaBlob(input.storageKey));
        if (!blob) throw new Error("素材的本地文件不可用，请重新上传");
        const url = await (kind === "image" ? resolveImageUrl(input.storageKey, "") : resolveMediaUrl(input.storageKey, ""));
        stored = { ...input, url, bytes: blob.size, mimeType: blob.type };
    } else {
        stored = kind === "image" ? await uploadImage(input.url) : await uploadMediaFile(input.url, kind);
    }
    if (!stored.storageKey || !stored.url) throw new Error("素材未能保存到本地，请检查存储空间后重试");
    if (kind === "audio" && !stored.durationMs) Object.assign(stored, await readAudioMeta(stored.url));
    if (kind !== "audio" && (!stored.width || !stored.height)) Object.assign(stored, await lipSyncVisualMeta(kind, stored.url));
    const media = { id: nanoid(), name: input.name, url: stored.url, storageKey: stored.storageKey, type: stored.mimeType || `${kind}/*`, durationMs: stored.durationMs };
    return kind === "audio" ? media : { ...media, kind, width: stored.width, height: stored.height };
}

function lipSyncVisualMeta(kind: "image" | "video", url: string) {
    return new Promise<{ width: number; height: number }>((resolve, reject) => {
        const element = kind === "image" ? new Image() : document.createElement("video");
        const finish = (ok: boolean) => {
            clearTimeout(timer);
            element.onload = null;
            element.onloadedmetadata = null;
            element.onerror = null;
            const width = element instanceof HTMLImageElement ? element.naturalWidth : element.videoWidth;
            const height = element instanceof HTMLImageElement ? element.naturalHeight : element.videoHeight;
            if (ok && width && height) resolve({ width, height });
            else reject(new Error("无法读取素材尺寸，请换一个文件"));
        };
        const timer = setTimeout(() => finish(false), 10000);
        element.onload = () => finish(true);
        element.onloadedmetadata = () => finish(true);
        element.onerror = () => finish(false);
        element.src = url;
    });
}

export function lipSyncError(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}
const pollControllers = new Map<string, AbortController>();
const cancelling = new Map<string, Promise<void>>();

export function runLipSyncGeneration(initial: LipSyncLog, resume = false) {
    return lipSyncGenerationLogs.run(initial.id, async () => {
        const existing = lipSyncGenerationLogs.get(initial.id);
        let current = existing || initial;
        const recover = resume || Boolean(existing?.submissionAttempted);
        const controller = new AbortController();
        pollControllers.set(current.id, controller);
        let attempted = recover;
        try {
            // task ID、输入引用及完整参数必须落盘成功，才允许任何生成 POST。
            await lipSyncGenerationLogs.save(current);
            const config = lipSyncConfig(current.size, current.params, current.baseUrl);
            if (!recover) {
                await checkLipSyncDependencies();
                if (lipSyncGenerationLogs.get(current.id)?.cancelRequested || lipSyncGenerationLogs.get(current.id)?.status === "cancelled") return;
                await lipSyncGenerationLogs.update(current.id, { submissionAttempted: true, error: undefined });
                if (lipSyncGenerationLogs.get(current.id)?.status === "cancelled") return;
                attempted = true;
                const ref = current.input.reference!;
                const task = await createVideoGenerationTask(config, current.input.prompt, ref.kind === "image" ? [{ ...ref, dataUrl: ref.url }] : [], {
                    taskId: current.task.id,
                    params: { ...current.params },
                    videos: ref.kind === "video" ? [ref] : [],
                    audios: [current.input.audio!],
                });
                if (task.id !== current.task.id) throw new Error("网关返回的任务 ID 不一致，已保留原 ID，仅允许继续查询");
            }
            current = lipSyncGenerationLogs.get(current.id)!;
            if (current.status === "cancelled") return;
            let video = current.video;
            if (!video?.storageKey || !(await getMediaBlob(video.storageKey))) {
                await lipSyncGenerationLogs.update(current.id, { status: current.remoteCompleted ? current.status : "running", error: undefined, resumeAvailable: true });
                const result = await waitForVideoGenerationTask(config, current.task, {
                    signal: controller.signal,
                    cancelOnAbort: false,
                    onSteps: (steps) => {
                        if (lipSyncGenerationLogs.get(current.id)?.status !== "cancelled") void lipSyncGenerationLogs.update(current.id, { steps }).catch(() => undefined);
                    },
                });
                if (lipSyncGenerationLogs.get(current.id)?.status === "cancelled") return;
                await lipSyncGenerationLogs.update(current.id, { remoteCompleted: true });
                video = await storeGeneratedVideo(result, current.outputStorageKey);
                if (!video.storageKey) throw new Error("视频已生成，但本地副本尚未保存，请继续查询以取回原产物");
                await lipSyncGenerationLogs.update(current.id, { video });
            } else {
                video = { ...video, url: await resolveMediaUrl(video.storageKey, "") };
            }
            if (lipSyncGenerationLogs.get(current.id)?.status === "cancelled") return;
            const [width, height] = current.size.split("x").map(Number);
            await archiveGenerationOutput(current.id, current.outputStorageKey, {
                kind: "video",
                title: `对口型 · ${current.input.reference?.name || "人物"}`,
                coverUrl: "",
                tags: ["对口型", "音工坊"],
                source: "音工坊",
                data: { ...video, width: video.width || width, height: video.height || height },
                metadata: { source: "lip-sync", generationId: current.id, outputId: current.outputStorageKey, model: LIP_SYNC_WORKFLOW, taskId: current.task.id, prompt: current.input.prompt, params: current.params, size: current.size, fps: 24 },
            });
            await lipSyncGenerationLogs.update(current.id, { video, status: "success", remoteCompleted: true, completedAt: Date.now(), resumeAvailable: false, cancelRequested: false, error: undefined });
        } catch (error) {
            if (lipSyncGenerationLogs.get(current.id)?.status === "cancelled") return;
            const terminal = !attempted || isVideoTaskFailed(error);
            await lipSyncGenerationLogs.update(current.id, { status: terminal ? ((error as { status?: string })?.status === "cancelled" ? "cancelled" : "failed") : "interrupted", error: lipSyncError(error), resumeAvailable: !terminal });
        } finally {
            pollControllers.delete(current.id);
        }
    });
}

export function cancelLipSyncGeneration(id: string): Promise<void> {
    const existing = cancelling.get(id);
    if (existing) return existing;
    const pending = (async () => {
        const log = lipSyncGenerationLogs.get(id);
        if (!log || ["success", "failed", "cancelled"].includes(log.status)) return;
        await lipSyncGenerationLogs.update(id, { cancelRequested: true });
        if (!log.submissionAttempted) {
            await lipSyncGenerationLogs.update(id, { status: "cancelled", resumeAvailable: false, error: undefined });
            return;
        }
        try {
            const result = await cancelVideoGenerationTask(lipSyncConfig(log.size, log.params, log.baseUrl), log.task);
            if (result.status === "cancelled") {
                await lipSyncGenerationLogs.update(id, { status: "cancelled", resumeAvailable: false, error: undefined });
                pollControllers.get(id)?.abort("confirmed-cancel");
            } else if (["completed", "cancelling", "running", "queued"].includes(result.status)) {
                await lipSyncGenerationLogs.update(id, { cancelRequested: result.status !== "completed", resumeAvailable: true, error: result.status === "completed" ? undefined : "已请求停止，等待网关确认；任务仍可继续查询。" });
                void runLipSyncGeneration(lipSyncGenerationLogs.get(id)!, true).catch(() => undefined);
            } else throw new Error("网关尚未确认取消状态");
        } catch (error) {
            const current = lipSyncGenerationLogs.get(id);
            if (current?.status !== "success" && current?.status !== "cancelled") await lipSyncGenerationLogs.update(id, { cancelRequested: false, resumeAvailable: true, error: `停止失败：${lipSyncError(error)}。已保留原任务，可继续查询。` });
            throw error;
        }
    })().finally(() => {
        cancelling.delete(id);
    });
    cancelling.set(id, pending);
    return pending;
}
