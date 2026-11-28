import { LOCAL_GATEWAY_ORIGIN } from "@/constant/app-mode";

export type SongParams = {
    max_duration: number;
    cfg_scale: number;
    top_k: number;
    steps: number;
    cfg: number;
    sampler_name: string;
    scheduler: string;
    denoise: number;
    tiled: boolean;
    tile_size: number;
    overlap: number;
    format: "mp3" | "flac" | "opus";
    quality: string;
};
export type SongCapabilities = {
    supported: true;
    available: boolean;
    problems: string[];
    weights: { unet: string | null; clip: string | null; vae: string | null };
    defaults: SongParams;
    limits: { maxTextLength: number };
    numericLimits?: Partial<Record<keyof SongParams | "seed", { min: number; max: number; step?: number; nodeMax?: number }>>;
    options: { samplers: string[]; schedulers: string[]; formats: Record<SongParams["format"], string[]> };
};
export type SongTaskRef = { id: string; baseUrl: string };
export type SongTaskRequest = { task_id: string; title: string; caption: string; lyrics: string; params: SongParams & { seed: number } };
export type SongTask = {
    id: string;
    object?: "audio";
    kind?: "song_studio";
    model?: "minimax-music3";
    status: "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
    progress?: number;
    phase?: string;
    steps?: { step: number; total: number };
    promptId?: string;
    url?: string;
    mimeType?: string;
    bytes?: number;
    file?: string | null;
    outputFiles?: string[];
    partialOutput?: unknown;
    artifactDeleted?: boolean;
    request?: SongTaskRequest;
    result?: { url?: string; mimeType?: string; bytes?: number; artifactDeleted?: boolean };
    error?: string | { message?: string };
};
export class SongTaskError extends Error {
    constructor(message: string, readonly terminal = false, readonly status?: string, readonly httpStatus?: number) {
        super(message);
        this.name = "SongTaskError";
    }
}
const upgradeMessage = "当前网关不支持歌曲后台任务，请更新并重启本地网关；不会回退到同步生成或重新提交。";
export function songTaskBaseUrl(baseUrl = LOCAL_GATEWAY_ORIGIN) {
    try {
        const url = new URL(baseUrl);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || !["/", "/v1", "/v1/"].includes(url.pathname)) throw new Error();
        return url.origin;
    } catch {
        throw new SongTaskError("歌曲任务的原网关地址无效，已停止请求。", true);
    }
}
async function request(baseUrl: string, path: string, init: RequestInit = {}, submitting = false) {
    const response = await fetch(`${songTaskBaseUrl(baseUrl)}${path}`, {
        ...init,
        redirect: "error",
        signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        const message = typeof payload?.error === "string" ? payload.error : payload?.error?.message;
        const missing = [404, 405, 501].includes(response.status);
        throw new SongTaskError(
            missing ? `${upgradeMessage}${submitting ? "" : "已保留原任务 ID，可稍后继续查询。"}` : message || `歌曲任务请求失败（${response.status}）`,
            submitting && response.status < 500 && ![408, 429].includes(response.status),
            undefined,
            response.status,
        );
    }
    return payload;
}
function validateTask(value: SongTask, id: string) {
    if (!value || value.id !== id || (value.object !== undefined && value.object !== "audio") || (value.kind !== undefined && value.kind !== "song_studio") || (value.model !== undefined && value.model !== "minimax-music3") || !["queued", "running", "cancelling", "completed", "failed", "cancelled"].includes(value.status)) {
        throw new SongTaskError("网关返回的歌曲任务 ID、模型或状态无效，已保留原 ID，仅允许继续查询。");
    }
    return value;
}
export async function getSongCapabilities(baseUrl = LOCAL_GATEWAY_ORIGIN): Promise<SongCapabilities> {
    const value = await request(baseUrl, "/api/song-studio/capabilities");
    const strings = (items: unknown): items is string[] => Array.isArray(items) && items.every((item) => typeof item === "string");
    const defaults = value?.defaults;
    if (value?.supported !== true || typeof value.available !== "boolean" || !strings(value.problems) || !value.weights || !["unet", "clip", "vae"].every((key) => value.weights[key] === null || typeof value.weights[key] === "string") || !Number.isFinite(value.limits?.maxTextLength) || value.limits.maxTextLength <= 0 || !strings(value.options?.samplers) || !strings(value.options?.schedulers) || !["mp3", "flac", "opus"].every((format) => strings(value.options?.formats?.[format])) || !defaults || !["max_duration", "cfg_scale", "top_k", "steps", "cfg", "denoise", "tile_size", "overlap"].every((key) => Number.isFinite(defaults[key])) || typeof defaults.tiled !== "boolean" || typeof defaults.quality !== "string" || (value.available && (!value.options.samplers.includes(defaults.sampler_name) || !value.options.schedulers.includes(defaults.scheduler) || (defaults.format === "flac" ? defaults.quality !== "" : !value.options.formats[defaults.format]?.includes(defaults.quality))))) {
        throw new SongTaskError(upgradeMessage, true);
    }
    return value;
}
export async function submitSongTask(task: SongTaskRef, body: SongTaskRequest): Promise<SongTask> {
    return validateTask(await request(task.baseUrl, "/v1/audio/music/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, task_id: task.id }) }, true), task.id);
}
export async function readSongTask(task: SongTaskRef, signal?: AbortSignal): Promise<SongTask> {
    return validateTask(await request(task.baseUrl, `/v1/audio/music/tasks/${encodeURIComponent(task.id)}`, { signal }), task.id);
}
export async function cancelSongTask(task: SongTaskRef): Promise<SongTask> {
    return validateTask(await request(task.baseUrl, `/v1/audio/music/tasks/${encodeURIComponent(task.id)}/cancel`, { method: "POST" }), task.id);
}
function pause(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const finish = () => { signal?.removeEventListener("abort", abort); resolve(); };
        const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(signal?.reason || new Error("查询已停止")); };
        const timer = setTimeout(finish, ms);
        signal?.addEventListener("abort", abort, { once: true });
    });
}
export async function waitForSongTask(task: SongTaskRef, options: { signal?: AbortSignal; onProgress?: (task: SongTask) => void | Promise<void>; pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<SongTask> {
    const deadline = Date.now() + (options.timeoutMs ?? 40 * 60_000);
    for (;;) {
        options.signal?.throwIfAborted();
        if (Date.now() >= deadline) throw new SongTaskError("歌曲任务仍未结束，已保留原 ID，请继续查询。");
        const value = await readSongTask(task, options.signal);
        await options.onProgress?.(value);
        if (value.artifactDeleted || value.result?.artifactDeleted) throw new SongTaskError("生成音频已删除，不会重新下载或生成。", true, "deleted");
        if (value.status === "failed" || value.status === "cancelled") {
            const message = typeof value.error === "string" ? value.error : value.error?.message;
            throw new SongTaskError(message || (value.status === "cancelled" ? "任务已取消" : "歌曲生成失败"), true, value.status);
        }
        if (value.status === "completed") return value;
        await pause(options.pollIntervalMs ?? 1500, options.signal);
    }
}
export async function downloadSongOutput(task: SongTask, baseUrl = LOCAL_GATEWAY_ORIGIN, signal?: AbortSignal): Promise<Blob> {
    const output = task.result || task;
    if (task.artifactDeleted || output.artifactDeleted) throw new SongTaskError("生成音频已删除，不会重新下载或生成。", true, "deleted");
    const raw = output.url || task.url;
    if (!raw) throw new SongTaskError("任务已完成但缺少音频地址，请继续查询原任务。");
    const origin = songTaskBaseUrl(baseUrl);
    let url: URL;
    try {
        url = new URL(raw, `${origin}/`);
        const path = decodeURIComponent(url.pathname);
        if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin || url.username || url.password || !path.startsWith("/files/") || /[\\\u0000]/.test(path) || path.split("/").some((part) => part === "." || part === "..")) throw new Error();
    } catch {
        throw new SongTaskError("音频产物地址不属于原网关的可信 /files 路径，已拒绝下载。", true);
    }
    const response = await fetch(url.href, { redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000) });
    if (!response.ok) throw new SongTaskError(`歌曲音频下载失败（${response.status}），已保留原任务，可继续查询。`);
    const blob = await response.blob();
    const declaredType = output.mimeType || task.mimeType || "";
    const mimeType = !blob.type || blob.type === "application/octet-stream" ? declaredType : blob.type;
    if (!mimeType.startsWith("audio/") || !blob.size) throw new SongTaskError("网关未返回有效音频文件，已拒绝保存。", true);
    return blob.type === mimeType ? blob : new Blob([blob], { type: mimeType });
}
