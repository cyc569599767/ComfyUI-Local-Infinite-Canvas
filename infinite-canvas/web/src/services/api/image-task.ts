import { nanoid } from "nanoid";

export type ImageTaskReference = { id: string; baseUrl: string };
export type ImageTask = {
    id: string; object: "image";
    status: "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
    progress?: number; steps?: { step: number; total: number };
    result?: { data: Array<{ url?: string; b64_json?: string; artifactDeleted?: boolean }> };
    error?: string;
};
export type ImageTaskOptions = { signal?: AbortSignal; onProgress?: (task: ImageTask) => void; pollIntervalMs?: number; timeoutMs?: number };
export class ImageTaskError extends Error {
    constructor(message: string, readonly terminal = false, readonly status?: string) { super(message); this.name = "ImageTaskError"; }
}
class HttpError extends Error { constructor(message: string, readonly status: number) { super(message); } }
export const createImageTaskId = () => `image_${nanoid()}`;
const endpoint = (task: ImageTaskReference, path: string) => `${new URL(task.baseUrl).origin}/v1${path}`;
async function request(task: ImageTaskReference, path: string, init: RequestInit = {}) {
    const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000);
    signal.throwIfAborted();
    const response = await fetch(endpoint(task, path), { ...init, signal });
    const payload = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (!response.ok) throw new HttpError(payload?.error?.message || `图片任务请求失败（${response.status}）`, response.status);
    return payload;
}
function validate(payload: ImageTask, task: ImageTaskReference): ImageTask {
    if (!payload || payload.id !== task.id || payload.object !== "image" || !["queued", "running", "cancelling", "completed", "failed", "cancelled"].includes(payload.status)) {
        throw new ImageTaskError("网关未返回有效图片任务；请更新并重启网关。未重新生成。");
    }
    return payload;
}
export async function ensureImageTaskSupport(baseUrl: string, signal?: AbortSignal) {
    try {
        const value = await request({ id: "", baseUrl }, "/images/tasks/capabilities", { signal });
        if (value?.async !== true) throw new Error();
    } catch {
        signal?.throwIfAborted();
        throw new ImageTaskError("当前网关尚未启用图片后台任务。请在现有任务结束后重启无限画布与网关，再开始生成。", true);
    }
}
export async function submitImageTask(task: ImageTaskReference, route: "/images/generations" | "/images/edits", data: Record<string, unknown> | FormData, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    let body: BodyInit;
    const headers: Record<string, string> = {};
    if (data instanceof FormData) { data.set("async", "true"); data.set("task_id", task.id); body = data; }
    else { headers["content-type"] = "application/json"; body = JSON.stringify({ ...data, async: true, task_id: task.id }); }
    try { validate(await request(task, route, { method: "POST", headers, body, signal }), task); }
    catch (error) {
        if (error instanceof HttpError && error.status < 500 && ![408,429].includes(error.status)) throw new ImageTaskError(error.message, true);
        if (error instanceof ImageTaskError) throw error;
        // 提交回包丢失时只查询预存 ID，绝不重发 POST。
    }
}
export async function readImageTask(task: ImageTaskReference, signal?: AbortSignal): Promise<ImageTask> {
    try { return validate(await request(task, `/tasks/${encodeURIComponent(task.id)}`, { signal }), task); }
    catch (error) {
        signal?.throwIfAborted();
        throw new ImageTaskError(error instanceof HttpError && error.status === 404 ? "暂未找到图片任务，已保留任务 ID，可继续查询；不会自动重新生成。" : error instanceof Error ? error.message : "图片任务查询失败");
    }
}
export async function cancelImageTask(task: ImageTaskReference) {
    return validate(await request(task, `/tasks/${encodeURIComponent(task.id)}/cancel`, { method: "POST" }), task);
}
function waitForNextPoll(delayMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, delayMs);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}
export async function waitForImageTask(task: ImageTaskReference, options: ImageTaskOptions = {}) {
    const deadline = Date.now() + (options.timeoutMs ?? 40 * 60_000);
    let errors = 0;
    for (;;) {
        options.signal?.throwIfAborted();
        if (Date.now() > deadline) throw new ImageTaskError("图片任务仍未结束，已保留任务 ID，请继续查询。");
        let current: ImageTask;
        try { current = await readImageTask(task, options.signal); errors = 0; }
        catch (error) {
            options.signal?.throwIfAborted();
            if (++errors >= 5) throw error;
            await waitForNextPoll(options.pollIntervalMs ?? 1500, options.signal);
            continue;
        }
        options.signal?.throwIfAborted();
        options.onProgress?.(current);
        options.signal?.throwIfAborted();
        if (current.status === "failed" || current.status === "cancelled") throw new ImageTaskError(current.error || (current.status === "cancelled" ? "已取消" : "图片生成失败"), true, current.status);
        if (current.status === "completed") {
            const data = current.result?.data || [];
            if (!data.length) throw new ImageTaskError("图片任务已完成但没有产物", true);
            const outputs = data.flatMap((image, index) => {
                if (image.artifactDeleted) return [];
                const dataUrl = image.url ? new URL(new URL(image.url, task.baseUrl).pathname + new URL(image.url, task.baseUrl).search, task.baseUrl).href : image.b64_json ? `data:image/png;base64,${image.b64_json}` : "";
                if (!dataUrl) throw new ImageTaskError("图片产物地址缺失", true);
                return [{ id: `${task.id}:${index}`, dataUrl }];
            });
            if (!outputs.length) throw new ImageTaskError("图片产物已删除", true);
            return outputs;
        }
        await waitForNextPoll(options.pollIntervalMs ?? 1500, options.signal);
    }
}
