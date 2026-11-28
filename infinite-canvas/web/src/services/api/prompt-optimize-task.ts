import { nanoid } from "nanoid";
import { LOCAL_GATEWAY_BASE_URL, isLocalGatewayUrl } from "@/constant/app-mode";
import type { AiConfig } from "@/stores/use-config-store";
import type { PromptOptimizeResult } from "./image";

export type PromptOptimizeTaskReference = { id: string };
export type PromptOptimizeTaskStatus = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
export type PromptOptimizeTask = {
    id: string;
    object: "prompt_optimization";
    kind: "prompt_optimization";
    status: PromptOptimizeTaskStatus;
    result?: PromptOptimizeResult;
    progress: number;
    steps?: { step: number; total: number };
    createdAt?: number | string;
    completedAt?: number | string;
    error?: string;
    cancelFailed?: boolean;
};
export type PromptOptimizeTaskOptions = {
    signal?: AbortSignal;
    onProgress?: (task: PromptOptimizeTask) => void;
    pollIntervalMs?: number;
    timeoutMs?: number;
    notFoundGraceMs?: number;
};
export type PromptOptimizeRequestOptions = PromptOptimizeTaskOptions & {
    // 先落盘任务 ID，再提交；回调中不传递云端凭据或请求表单。
    onTaskCreated?: (id: string) => void | Promise<void>;
};

type TaskConfig = Pick<AiConfig, "baseUrl" | "apiKey">;
type TaskResponse = Partial<Omit<PromptOptimizeTask, "error">> & {
    created_at?: number | string;
    completed_at?: number | string;
    error?: string | { message?: string };
};

export class PromptOptimizeTaskError extends Error {
    constructor(
        message: string,
        readonly taskId: string,
        readonly terminal = false,
        readonly status?: PromptOptimizeTaskStatus,
        readonly notFound = false,
    ) {
        super(message);
        this.name = "PromptOptimizeTaskError";
    }
}

export function createPromptOptimizeTaskId(): string {
    return `optimize_${nanoid()}`;
}

function gatewayConfig(config: TaskConfig): TaskConfig {
    // 与 3D 任务一致，非本地配置不能把云端 Authorization 带给网关。
    return isLocalGatewayUrl(config.baseUrl) ? config : { baseUrl: LOCAL_GATEWAY_BASE_URL, apiKey: "local" };
}

function abortError() {
    return new DOMException("已停止等待提示词优化任务", "AbortError");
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
        const response = await fetch(`${new URL(config.baseUrl).origin}/v1${path}`, {
            ...init,
            headers: { Authorization: `Bearer ${config.apiKey}`, ...init.headers },
            signal: controller.signal,
        });
        const text = await response.text();
        let payload: unknown;
        try {
            payload = text ? JSON.parse(text) : null;
        } catch {
            if (response.ok) throw new TaskHttpError(502, "提示词优化任务响应不完整，请稍后继续查询");
        }
        if (!response.ok) throw new TaskHttpError(response.status, errorMessage(payload) || `提示词优化任务请求失败（HTTP ${response.status}）`);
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

function normalizeTask(payload: TaskResponse, task: PromptOptimizeTaskReference): PromptOptimizeTask {
    const statuses: PromptOptimizeTaskStatus[] = ["queued", "running", "cancelling", "completed", "failed", "cancelled"];
    if (!payload || !statuses.includes(payload.status as PromptOptimizeTaskStatus)
        || (payload.id && payload.id !== task.id)
        || (payload.object && payload.object !== "prompt_optimization")
        || (payload.kind && payload.kind !== "prompt_optimization")) {
        throw new PromptOptimizeTaskError("提示词优化任务响应格式不正确，已保留任务引用", task.id);
    }
    const total = Math.max(0, Math.floor(Number(payload.steps?.total) || 0));
    const step = Math.min(total, Math.max(0, Math.floor(Number(payload.steps?.step) || 0)));
    return {
        id: task.id,
        object: "prompt_optimization",
        kind: "prompt_optimization",
        status: payload.status!,
        result: payload.result ? { prompt: payload.result.prompt, mode: payload.result.mode, duration: payload.result.duration } : undefined,
        progress: typeof payload.progress === "number" && Number.isFinite(payload.progress)
            ? Math.min(1, Math.max(0, payload.progress))
            : payload.status === "completed" ? 1 : total > 0 ? step / total : 0,
        ...(total > 0 ? { steps: { step, total } } : {}),
        createdAt: payload.created_at ?? payload.createdAt,
        completedAt: payload.completed_at ?? payload.completedAt,
        error: errorMessage(payload.error) || undefined,
        cancelFailed: payload.cancelFailed === true,
    };
}

function completedResult(task: PromptOptimizeTask): PromptOptimizeResult {
    const result = task.result;
    if (!result || typeof result.prompt !== "string" || !result.prompt.trim()
        || typeof result.mode !== "string" || typeof result.duration !== "number" || !Number.isFinite(result.duration)) {
        throw new PromptOptimizeTaskError("提示词优化任务已完成但没有返回有效结果", task.id, true, "completed");
    }
    return result;
}

/** 取消响应可能仍为 cancelling；调用方须保留引用，继续 GET 直到服务端终态。 */
export async function cancelPromptOptimizeTask(config: TaskConfig, id: string): Promise<PromptOptimizeTask> {
    try {
        const payload = await requestTask(gatewayConfig(config), `/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" }, 5000);
        return normalizeTask(payload, { id });
    } catch (error) {
        if (error instanceof PromptOptimizeTaskError) throw error;
        throw new PromptOptimizeTaskError(error instanceof Error ? error.message : "提示词优化任务取消失败", id, false, undefined, error instanceof TaskHttpError && error.status === 404);
    }
}

async function withCancellation<T>(config: TaskConfig, task: PromptOptimizeTaskReference, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    let cancellation: Promise<{ error?: unknown }> | undefined;
    const onAbort = () => {
        // 普通卸载只停止查询；取消请求不继承已中断的 signal，失败必须交还 UI。
        if (signal?.reason === "user-stop") {
            cancellation = cancelPromptOptimizeTask(config, task.id).then(() => ({}), error => ({ error }));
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
        const outcome = await cancellation;
        if (outcome?.error) throw outcome.error;
    }
}

async function pollTask(config: TaskConfig, task: PromptOptimizeTaskReference, options: PromptOptimizeTaskOptions, initial?: TaskResponse): Promise<PromptOptimizeResult> {
    const { signal, pollIntervalMs = 1500, timeoutMs = 40 * 60_000, notFoundGraceMs = 30_000 } = options;
    const deadline = Date.now() + timeoutMs;
    let missingSince: number | undefined;
    let next = initial;
    for (;;) {
        checkAbort(signal);
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new PromptOptimizeTaskError("等待提示词优化任务超时，已保留任务引用，可稍后恢复查询", task.id);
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
                    throw new PromptOptimizeTaskError("暂未找到提示词优化任务，已保留任务引用，请稍后恢复查询", task.id, false, undefined, true);
                }
            } else if (!retryable(error)) {
                throw new PromptOptimizeTaskError(error instanceof Error ? error.message : "提示词优化任务查询失败", task.id);
            }
            await delay(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), signal);
            continue;
        }
        checkAbort(signal);
        const current = normalizeTask(payload, task);
        if (current.cancelFailed) throw new PromptOptimizeTaskError(current.error || "未确认下游取消，请重试停止", task.id, false, "cancelling");
        options.onProgress?.(current);
        checkAbort(signal);
        if (current.status === "completed") return completedResult(current);
        if (current.status === "failed" || current.status === "cancelled") {
            throw new PromptOptimizeTaskError(current.error || (current.status === "cancelled" ? "提示词优化任务已取消" : "提示词优化任务失败"), task.id, true, current.status);
        }
        // 提交成功后立即查询，后续按轮询间隔等待。
        if (payload === initial) initial = undefined;
        else await delay(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), signal);
    }
}

/** 恢复仅 GET 已持久化的任务 ID，不重新 POST 优化请求。 */
export async function waitForPromptOptimizeTask(config: TaskConfig, task: PromptOptimizeTaskReference, options: PromptOptimizeTaskOptions = {}): Promise<PromptOptimizeResult> {
    const gateway = gatewayConfig(config);
    return withCancellation(gateway, task, options.signal, () => pollTask(gateway, task, options));
}

export async function submitPromptOptimizeTask(config: TaskConfig, task: PromptOptimizeTaskReference, formData: FormData, options: PromptOptimizeRequestOptions = {}): Promise<PromptOptimizeResult> {
    const gateway = gatewayConfig(config);
    return withCancellation(gateway, task, options.signal, async () => {
        await options.onTaskCreated?.(task.id);
        checkAbort(options.signal);
        formData.set("async", "true");
        formData.set("task_id", task.id);
        let created: TaskResponse | undefined;
        try {
            created = await requestTask(gateway, "/prompts/optimize", { method: "POST", body: formData, signal: options.signal }, 60_000);
        } catch (error) {
            checkAbort(options.signal);
            if (!retryable(error)) throw new PromptOptimizeTaskError(error instanceof Error ? error.message : "提示词优化任务提交失败", task.id);
            // 断网或 5xx 时服务端可能已接收，后续只按原 ID 查询。
        }
        return pollTask(gateway, task, options, created);
    });
}
