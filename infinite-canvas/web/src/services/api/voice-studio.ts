import { LOCAL_GATEWAY_ORIGIN } from "@/constant/app-mode";

export type VoiceCapabilities = {
    supported: true;
    design: { available: boolean; model: string; problems: string[] };
    clone: { available: boolean; model: string; problems: string[] };
    asr: { available: boolean; problems: string[] };
    languages: string[];
    limits: { maxTextLength: number; maxReferenceSeconds: number; maxUploadBytes: number };
    localOnly: true;
};
export type VoiceTask = {
    id: string;
    object?: "audio";
    status: "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
    model?: string;
    progress?: number;
    phase?: string;
    url?: string;
    mimeType?: string;
    bytes?: number;
    artifactDeleted?: boolean;
    result?: { url?: string; mimeType?: string; bytes?: number; artifactDeleted?: boolean };
    error?: string | { message?: string };
};
export class VoiceTaskError extends Error {
    constructor(
        message: string,
        readonly terminal = false,
        readonly status?: string,
        readonly httpStatus?: number,
    ) {
        super(message);
        this.name = "VoiceTaskError";
    }
}
const upgradeMessage = "当前网关不支持音色后台任务，请更新并重启本地网关后再试；不会回退到同步生成或自动重新提交。";
const taskPath = (id: string) => `/v1/audio/voice/tasks/${encodeURIComponent(id)}`;

async function request(path: string, init: RequestInit = {}, submitting = false) {
    if (!LOCAL_GATEWAY_ORIGIN) throw new VoiceTaskError("本地网关地址无效", true);
    const response = await fetch(`${LOCAL_GATEWAY_ORIGIN}${path}`, {
        ...init,
        redirect: "error",
        signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        const message = typeof payload?.error === "string" ? payload.error : payload?.error?.message;
        const missing = response.status === 404 || response.status === 405 || response.status === 501;
        throw new VoiceTaskError(
            missing ? `${upgradeMessage}${submitting ? "" : "已保留原任务 ID，可稍后继续查询。"}` : message || `音色任务请求失败（${response.status}）`,
            submitting && response.status < 500 && ![408, 429].includes(response.status),
            undefined,
            response.status,
        );
    }
    return payload;
}
function validateTask(value: VoiceTask, id: string) {
    if (!value || value.id !== id || (value.object !== undefined && value.object !== "audio") || !["queued", "running", "cancelling", "completed", "failed", "cancelled"].includes(value.status)) {
        throw new VoiceTaskError("网关返回的音色任务 ID 或状态无效，请更新并重启本地网关；已保留原 ID，仅允许继续查询。");
    }
    return value;
}
export async function fetchVoiceCapabilities(): Promise<VoiceCapabilities> {
    const value = await request("/api/voice-studio/capabilities");
    const dependency = (item: VoiceCapabilities["asr"]) => item && typeof item.available === "boolean" && Array.isArray(item.problems) && item.problems.every((problem) => typeof problem === "string");
    if (
        value?.supported !== true ||
        value.localOnly !== true ||
        !dependency(value.design) ||
        !dependency(value.clone) ||
        !dependency(value.asr) ||
        typeof value.design.model !== "string" ||
        typeof value.clone.model !== "string" ||
        !Array.isArray(value.languages) ||
        !value.languages.every((language: unknown) => typeof language === "string") ||
        ![value.limits?.maxTextLength, value.limits?.maxReferenceSeconds, value.limits?.maxUploadBytes].every((limit) => Number.isFinite(limit) && limit > 0)
    ) {
        throw new VoiceTaskError(upgradeMessage, true);
    }
    return value;
}
export async function submitVoiceTask(id: string, body: FormData): Promise<VoiceTask> {
    body.set("task_id", id);
    return validateTask(await request("/v1/audio/voice/tasks", { method: "POST", body }, true), id);
}
export async function readVoiceTask(id: string, signal?: AbortSignal): Promise<VoiceTask> {
    return validateTask(await request(taskPath(id), { signal }), id);
}
export async function cancelVoiceTask(id: string): Promise<VoiceTask> {
    return validateTask(await request(`${taskPath(id)}/cancel`, { method: "POST" }), id);
}
function pause(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const finish = () => {
            signal?.removeEventListener("abort", abort);
            resolve();
        };
        const abort = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            reject(signal?.reason || new Error("查询已停止"));
        };
        const timer = setTimeout(finish, ms);
        signal?.addEventListener("abort", abort, { once: true });
    });
}
export async function waitForVoiceTask(id: string, options: { signal?: AbortSignal; onProgress?: (task: VoiceTask) => void | Promise<void>; pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<VoiceTask> {
    const deadline = Date.now() + (options.timeoutMs ?? 40 * 60_000);
    for (;;) {
        options.signal?.throwIfAborted();
        if (Date.now() >= deadline) throw new VoiceTaskError("音色任务仍未结束，已保留任务 ID，请继续查询。");
        const task = await readVoiceTask(id, options.signal);
        await options.onProgress?.(task);
        if (task.status === "failed" || task.status === "cancelled") {
            const message = typeof task.error === "string" ? task.error : task.error?.message;
            throw new VoiceTaskError(message || (task.status === "cancelled" ? "任务已取消" : "音色生成失败"), true, task.status);
        }
        if (task.status === "completed") return task;
        await pause(options.pollIntervalMs ?? 1500, options.signal);
    }
}
export async function downloadVoiceAudio(task: VoiceTask, signal?: AbortSignal): Promise<Blob> {
    const output = task.result || task;
    if (task.artifactDeleted || output.artifactDeleted) throw new VoiceTaskError("生成音频已删除，不会重新下载或生成。", true, "deleted");
    const raw = output.url || task.url;
    if (!raw) throw new VoiceTaskError("任务已完成但缺少音频地址，请继续查询原任务。");
    const url = new URL(raw, `${LOCAL_GATEWAY_ORIGIN}/`);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== LOCAL_GATEWAY_ORIGIN || url.username || url.password) throw new VoiceTaskError("音频产物地址不属于可信本地网关，已拒绝下载。", true);
    const response = await fetch(url.href, { redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000) });
    if (!response.ok) throw new VoiceTaskError(`生成音频下载失败（${response.status}），已保留原任务，可继续查询。`);
    const blob = await response.blob();
    const declaredType = output.mimeType || task.mimeType || "";
    const mimeType = !blob.type || blob.type === "application/octet-stream" ? declaredType : blob.type;
    if (!mimeType.startsWith("audio/") || !blob.size) throw new VoiceTaskError("网关未返回有效音频文件，已拒绝保存。", true);
    return blob.type === mimeType ? blob : new Blob([blob], { type: mimeType });
}
