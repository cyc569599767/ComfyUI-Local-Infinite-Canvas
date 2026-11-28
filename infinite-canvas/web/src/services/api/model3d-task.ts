import { nanoid } from "nanoid";
import { LOCAL_GATEWAY_BASE_URL, isLocalGatewayUrl } from "@/constant/app-mode";
import type { AiConfig } from "@/stores/use-config-store";
import { resolveGatewayAssetUrl } from "./gateway-assets";
import { publishStepProgress } from "./step-progress";
import type { ImageTo3DResult, SceneTo3DResult } from "./image";

export type Model3DEngine = "idol" | "moge";
export type Model3DTaskReference = { id: string; engine: Model3DEngine };
export type Model3DTaskStatus = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
export type Model3DTaskPayload = {
    model?: { url?: string; bytes?: number; filename?: string };
    preview?: { url?: string };
    video?: { url?: string };
    depth?: { url?: string };
    seed?: number | null;
    mode?: string;
    resolution?: number;
};
export type Model3DTask = {
    id: string;
    object: "model3d";
    status: Model3DTaskStatus;
    result?: Model3DTaskPayload;
    steps?: { step: number; total: number };
    progress: number;
    createdAt?: number | string;
    completedAt?: number | string;
    error?: string;
};
export type Model3DTaskResult = (
    | ({ engine: "idol" } & ImageTo3DResult)
    | ({ engine: "moge" } & SceneTo3DResult)
) & { taskId: string; videoUrl?: string };
export type Model3DTaskOptions = {
    signal?: AbortSignal;
    onProgress?: (task: Model3DTask) => void;
    pollIntervalMs?: number;
    timeoutMs?: number;
    notFoundGraceMs?: number;
};
export type Model3DRequestOptions = Model3DTaskOptions & {
    // 在提交前通知已选定的 ID；异步回调完成后才会 POST，避免回包丢失时无从恢复。
    onTaskCreated?: (id: string) => void | Promise<void>;
};

type TaskConfig = Pick<AiConfig, "baseUrl" | "apiKey">;
type TaskResponse = Partial<Omit<Model3DTask, "error">> & {
    created_at?: number | string;
    completed_at?: number | string;
    error?: string | { message?: string };
};

export class Model3DTaskError extends Error {
    constructor(
        message: string,
        readonly taskId: string,
        readonly terminal = false,
        readonly status?: Model3DTaskStatus,
        readonly notFound = false,
    ) {
        super(message);
        this.name = "Model3DTaskError";
    }
}

export function createModel3DTaskId(): string {
    return `model3d_${nanoid()}`;
}

export function toImageTo3DResult(result: Model3DTaskResult): ImageTo3DResult {
    if (result.engine !== "idol") throw new Error("该任务不是 IDOL 人物模型任务");
    const { modelUrl, modelBytes, fileName, previewUrl, seed, mode } = result;
    return { modelUrl, modelBytes, fileName, previewUrl, seed, mode };
}

export function toSceneTo3DResult(result: Model3DTaskResult): SceneTo3DResult {
    if (result.engine !== "moge") throw new Error("该任务不是 MoGe 场景模型任务");
    const { modelUrl, modelBytes, fileName, previewUrl, depthUrl, resolution } = result;
    return { modelUrl, modelBytes, fileName, previewUrl, depthUrl, resolution };
}

function gatewayConfig(config: TaskConfig): TaskConfig {
    // 与现有 3D 提交接口一样，只访问本地网关，不把云端密钥转发给它。
    return isLocalGatewayUrl(config.baseUrl) ? config : { baseUrl: LOCAL_GATEWAY_BASE_URL, apiKey: "local" };
}

function taskUrl(config: TaskConfig, path: string) {
    return `${new URL(config.baseUrl).origin}/v1${path}`;
}

function abortError() {
    return new DOMException("已停止等待 3D 任务", "AbortError");
}

function checkAbort(signal?: AbortSignal) {
    if (signal?.aborted) throw abortError();
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(abortError());
        const onAbort = () => {
            clearTimeout(timer);
            reject(abortError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

class TaskHttpError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

function errorMessage(payload: unknown): string {
    if (typeof payload === "string") return payload;
    if (!payload || typeof payload !== "object") return "";
    const value = payload as { error?: unknown; message?: unknown; detail?: unknown };
    return errorMessage(value.error) || errorMessage(value.message) || errorMessage(value.detail);
}

async function requestTask(config: TaskConfig, path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<TaskResponse> {
    const controller = new AbortController();
    const onAbort = () => controller.abort(init.signal?.reason);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    init.signal?.addEventListener("abort", onAbort, { once: true });
    if (init.signal?.aborted) onAbort();
    try {
        const response = await fetch(taskUrl(config, path), {
            ...init,
            headers: { Authorization: `Bearer ${config.apiKey}`, ...init.headers },
            signal: controller.signal,
        });
        const text = await response.text();
        let payload: unknown;
        try {
            payload = text ? JSON.parse(text) : null;
        } catch {
            if (response.ok) throw new TaskHttpError(502, "3D 任务响应不完整，请稍后继续查询");
        }
        if (!response.ok) throw new TaskHttpError(response.status, errorMessage(payload) || `3D 任务请求失败（HTTP ${response.status}）`);
        return payload as TaskResponse;
    } finally {
        clearTimeout(timer);
        init.signal?.removeEventListener("abort", onAbort);
    }
}

function retryable(error: unknown) {
    return error instanceof TaskHttpError
        ? error.status >= 500 || error.status === 408 || error.status === 429
        : error instanceof TypeError || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name));
}

function normalizeTask(payload: TaskResponse, task: Model3DTaskReference): Model3DTask {
    const statuses: Model3DTaskStatus[] = ["queued", "running", "cancelling", "completed", "failed", "cancelled"];
    if (!payload || !statuses.includes(payload.status as Model3DTaskStatus) || (payload.id && payload.id !== task.id) || (payload.object && payload.object !== "model3d")) {
        throw new Model3DTaskError("3D 任务响应格式不正确，已保留任务引用", task.id);
    }
    const total = Math.max(0, Math.floor(Number(payload.steps?.total) || 0));
    const step = Math.min(total, Math.max(0, Math.floor(Number(payload.steps?.step) || 0)));
    return {
        id: task.id,
        object: "model3d",
        status: payload.status!,
        result: payload.result,
        ...(total > 0 ? { steps: { step, total } } : {}),
        progress: typeof payload.progress === "number" && Number.isFinite(payload.progress)
            ? Math.min(1, Math.max(0, payload.progress))
            : payload.status === "completed" ? 1 : total > 0 ? step / total : 0,
        createdAt: payload.created_at ?? payload.createdAt,
        completedAt: payload.completed_at ?? payload.completedAt,
        error: errorMessage(payload.error) || undefined,
    };
}

function completedResult(config: TaskConfig, task: Model3DTaskReference, payload?: Model3DTaskPayload): Model3DTaskResult {
    if (!payload?.model?.url) throw new Model3DTaskError("3D 任务已完成但没有返回模型地址", task.id, true, "completed");
    const common = {
        taskId: task.id,
        modelUrl: resolveGatewayAssetUrl(payload.model.url, config.baseUrl) || payload.model.url,
        modelBytes: Number(payload.model.bytes) || 0,
        previewUrl: resolveGatewayAssetUrl(payload.preview?.url, config.baseUrl),
        videoUrl: resolveGatewayAssetUrl(payload.video?.url, config.baseUrl),
    };
    return task.engine === "idol" ? {
        ...common,
        engine: "idol",
        fileName: payload.model.filename || "model.ply",
        seed: typeof payload.seed === "number" ? payload.seed : null,
        mode: payload.mode === "real" ? "real" : "synthetic",
    } : {
        ...common,
        engine: "moge",
        fileName: payload.model.filename || "scene.glb",
        depthUrl: resolveGatewayAssetUrl(payload.depth?.url, config.baseUrl),
        resolution: typeof payload.resolution === "number" && Number.isFinite(payload.resolution) ? payload.resolution : 6,
    };
}

async function withCancellation<T>(config: TaskConfig, task: Model3DTaskReference, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    let cancellation: Promise<unknown> | undefined;
    const onAbort = () => {
        // 卸载/切换画布只停止本地等待；取消请求不能继承已中断的 signal。
        if (signal?.reason === "user-stop") {
            cancellation = requestTask(config, `/tasks/${encodeURIComponent(task.id)}/cancel`, { method: "POST" }, 5000).catch(() => undefined);
        }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
        checkAbort(signal);
        return await run();
    } catch (error) {
        checkAbort(signal);
        throw error;
    } finally {
        signal?.removeEventListener("abort", onAbort);
        await cancellation;
    }
}

async function pollTask(config: TaskConfig, task: Model3DTaskReference, options: Model3DTaskOptions, initial?: TaskResponse): Promise<Model3DTaskResult> {
    const { signal, pollIntervalMs = 1500, timeoutMs = 40 * 60_000, notFoundGraceMs = 30_000 } = options;
    const deadline = Date.now() + timeoutMs;
    let missingSince: number | undefined;
    let next = initial;
    for (;;) {
        checkAbort(signal);
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Model3DTaskError("等待 3D 任务超时，已保留任务引用，可稍后恢复查询", task.id);
        let payload: TaskResponse;
        try {
            payload = next ?? await requestTask(config, `/tasks/${encodeURIComponent(task.id)}`, { signal }, Math.min(15_000, remaining));
            next = undefined;
            missingSince = undefined;
        } catch (error) {
            checkAbort(signal);
            if (error instanceof TaskHttpError && error.status === 404) {
                missingSince ??= Date.now();
                if (Date.now() - missingSince >= notFoundGraceMs) {
                    throw new Model3DTaskError("暂未找到 3D 任务，已保留任务引用；点击重试可重新发送同一任务", task.id, false, undefined, true);
                }
            } else if (!retryable(error)) {
                throw new Model3DTaskError(error instanceof Error ? error.message : "3D 任务查询失败", task.id);
            }
            await delay(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), signal);
            continue;
        }
        checkAbort(signal);
        const current = normalizeTask(payload, task);
        options.onProgress?.(current);
        checkAbort(signal);
        if (current.steps) publishStepProgress(signal, { ...current.steps, requestId: task.id });
        checkAbort(signal);
        if (current.status === "completed") return completedResult(config, task, current.result);
        if (current.status === "failed" || current.status === "cancelled") {
            throw new Model3DTaskError(current.error || (current.status === "cancelled" ? "3D 任务已取消" : "3D 任务生成失败"), task.id, true, current.status);
        }
        // 提交回包后立即查询；后续查询按间隔进行。
        if (payload === initial) initial = undefined;
        else await delay(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), signal);
    }
}

/** 恢复只查询持久化的任务 ID，绝不重新 POST 生成请求。 */
export async function waitForModel3DTask(config: TaskConfig, task: Model3DTaskReference, options: Model3DTaskOptions = {}): Promise<Model3DTaskResult> {
    const gateway = gatewayConfig(config);
    return withCancellation(gateway, task, options.signal, () => pollTask(gateway, task, options));
}

export async function submitModel3DTask(config: TaskConfig, task: Model3DTaskReference, formData: FormData, options: Model3DRequestOptions = {}): Promise<Model3DTaskResult> {
    const gateway = gatewayConfig(config);
    return withCancellation(gateway, task, options.signal, async () => {
        await options.onTaskCreated?.(task.id);
        checkAbort(options.signal);
        formData.set("async", "true");
        formData.set("task_id", task.id);
        let created: TaskResponse | undefined;
        try {
            created = await requestTask(gateway, task.engine === "idol" ? "/3d/generations" : "/3d/scenes", {
                method: "POST",
                body: formData,
                signal: options.signal,
            }, 60_000);
        } catch (error) {
            checkAbort(options.signal);
            if (!retryable(error)) throw new Model3DTaskError(error instanceof Error ? error.message : "3D 任务提交失败", task.id);
            // 回包丢失或 5xx 时任务可能已经创建。只能按原 ID 查询，禁止重发 POST。
        }
        return pollTask(gateway, task, options, created);
    });
}
