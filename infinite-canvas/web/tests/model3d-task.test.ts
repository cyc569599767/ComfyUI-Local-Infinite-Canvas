import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Model3DTask } from "../src/services/api/model3d-task";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
const { defaultConfig } = await import("../src/stores/use-config-store");
const { LOCAL_GATEWAY_BASE_URL } = await import("../src/constant/app-mode");
const { requestImageTo3D, requestSceneTo3D } = await import("../src/services/api/image");
const { createModel3DTaskId, waitForModel3DTask, submitModel3DTask, Model3DTaskError, toImageTo3DResult, toSceneTo3DResult } = await import("../src/services/api/model3d-task");
const { bindStepProgress, unbindStepProgress } = await import("../src/services/api/step-progress");

type Call = { path: string; method: string; init?: RequestInit };
let calls: Call[] = [];
let script: (call: Call) => Response | Promise<Response>;
let fetchSpy: ReturnType<typeof spyOn>;
const task = { id: "model3d_test", engine: "idol" as const };
const config = { ...defaultConfig, baseUrl: LOCAL_GATEWAY_BASE_URL, apiKey: "local" };
const options = { pollIntervalMs: 1, timeoutMs: 1000, notFoundGraceMs: 100 };
const image = () => new File([new Uint8Array([1, 2, 3])], "input.png", { type: "image/png" });
const finished = (extra: Record<string, unknown> = {}) => ({
    id: task.id, object: "model3d", status: "completed", progress: 1,
    result: { model: { url: "/files/model.ply", bytes: 321, filename: "output.ply" }, preview: { url: "/files/preview.png" }, seed: 0, mode: "real", ...extra },
});
const json = (body: unknown, status = 200) => Response.json(body, { status });
const generationCalls = () => calls.filter(call => call.path.startsWith("/v1/3d/"));
const cancelCalls = () => calls.filter(call => call.path.endsWith("/cancel"));

beforeEach(() => {
    calls = [];
    script = () => json(finished());
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const call = { path: new URL(raw).pathname, method: init?.method || "GET", init };
        calls.push(call);
        return script(call);
    });
});
afterEach(() => fetchSpy.mockRestore());
afterAll(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

test("任务 ID 使用 model3d_ 前缀且互不重复", () => {
    const ids = Array.from({ length: 100 }, createModel3DTaskId);
    expect(new Set(ids).size).toBe(100);
    expect(ids.every(id => /^model3d_[A-Za-z0-9_-]+$/.test(id))).toBe(true);
});

test("IDOL 提交前完成持久化回调，使用原任务 ID 和异步表单并保持旧返回接口", async () => {
    let persisted = false;
    script = call => {
        if (call.method === "POST") {
            expect(persisted).toBe(true);
            expect(call.path).toBe("/v1/3d/generations");
            const form = call.init?.body as FormData;
            expect(form.get("async")).toBe("true");
            expect(form.get("task_id")).toBe(task.id);
            expect(form.get("image")).toBeInstanceOf(File);
            expect(form.get("mode")).toBe("real");
            expect(form.get("seed")).toBe("0");
            expect(JSON.parse(String(form.get("params")))).toEqual({ steps: 24, numGaussians: 32768 });
            expect(call.init?.headers).toEqual({ Authorization: "Bearer local" });
            return json({ id: task.id, object: "model3d", status: "queued" }, 202);
        }
        return json(finished());
    };
    const seen: string[] = [];
    const result = await requestImageTo3D(config, image(), { mode: "real", steps: 24, numGaussians: 32768, seed: 0, taskId: task.id }, {
        ...options,
        onTaskCreated: async id => { await Promise.resolve(); expect(id).toBe(task.id); persisted = true; },
        onProgress: state => seen.push(state.status),
    });
    expect(result).toEqual({
        modelUrl: `${new URL(LOCAL_GATEWAY_BASE_URL).origin}/files/model.ply`, modelBytes: 321, fileName: "output.ply",
        previewUrl: `${new URL(LOCAL_GATEWAY_BASE_URL).origin}/files/preview.png`, seed: 0, mode: "real",
    });
    expect(seen).toEqual(["queued", "completed"]);
    expect(generationCalls()).toHaveLength(1);
    expect(calls.map(call => call.method)).toEqual(["POST", "GET"]);
});

test("MoGe 提交参数与旧返回接口保持兼容", async () => {
    script = call => {
        if (call.method === "POST") {
            expect(call.path).toBe("/v1/3d/scenes");
            const form = call.init?.body as FormData;
            expect(form.get("task_id")).toBe(task.id);
            expect(form.get("async")).toBe("true");
            expect(JSON.parse(String(form.get("params")))).toEqual({ mogeResolution: 8, mogeDecimation: 3, mogeFov: 55 });
            return json({ id: task.id, object: "model3d", status: "running" }, 202);
        }
        return json(finished({ model: { url: "/files/scene.glb", bytes: 9 }, depth: { url: "/files/depth.png" }, resolution: 8 }));
    };
    const result = await requestSceneTo3D(config, image(), { resolution: 8, decimation: 3, fov: 55, taskId: task.id }, options);
    expect(result.fileName).toBe("scene.glb");
    expect(result.modelBytes).toBe(9);
    expect(result.resolution).toBe(8);
    expect(result.depthUrl).toBe(`${new URL(LOCAL_GATEWAY_BASE_URL).origin}/files/depth.png`);
    expect("engine" in result).toBe(false);
    expect("seed" in result).toBe(false);
});

test("未显式给 ID 时先通知调用方，并在幂等提交直接返回完成态时不再查询", async () => {
    let taskId = "";
    script = call => {
        expect((call.init?.body as FormData).get("task_id")).toBe(taskId);
        return json({ ...finished(), id: taskId }, 202);
    };
    const result = await requestImageTo3D(config, image(), { mode: "synthetic" }, { ...options, onTaskCreated: id => { taskId = id; } });
    expect(taskId.startsWith("model3d_")).toBe(true);
    expect(result.modelUrl).toContain("/files/model.ply");
    expect(calls).toHaveLength(1);
});

test("持久化回调失败不发送生成请求", async () => {
    await expect(requestImageTo3D(config, image(), { mode: "real", taskId: task.id }, { ...options, onTaskCreated: () => { throw new Error("持久化失败"); } })).rejects.toThrow("持久化失败");
    expect(calls).toHaveLength(0);
});

test("恢复只 GET 并转换 IDOL/MoGe 结果，保留视频与相对资源地址", async () => {
    script = () => json(finished({ video: { url: "/files/turntable.mp4" }, depth: { url: "/files/depth.png" }, resolution: 7 }));
    const idol = await waitForModel3DTask(config, task, options);
    expect(idol.engine).toBe("idol");
    expect(idol.taskId).toBe(task.id);
    expect(idol.videoUrl).toBe(`${new URL(LOCAL_GATEWAY_BASE_URL).origin}/files/turntable.mp4`);
    expect(toImageTo3DResult(idol).seed).toBe(0);
    expect(() => toSceneTo3DResult(idol)).toThrow();
    const scene = await waitForModel3DTask(config, { ...task, engine: "moge" }, options);
    expect(toSceneTo3DResult(scene).resolution).toBe(7);
    expect(() => toImageTo3DResult(scene)).toThrow();
    expect(calls.every(call => call.method === "GET")).toBe(true);
});

test("轮询标准化步骤、进度与两种时间字段，并广播现有步骤进度", async () => {
    let count = 0;
    script = () => json(++count === 1
        ? { status: "running", steps: { step: 4, total: 10 }, created_at: 123 }
        : { ...finished(), createdAt: "2026-11-26T00:00:00Z", completed_at: 456, steps: { step: 20, total: 10 } });
    const controller = new AbortController();
    const seen: Model3DTask[] = [];
    const steps: unknown[] = [];
    bindStepProgress(controller.signal, value => steps.push(value));
    try {
        await waitForModel3DTask(config, task, { ...options, signal: controller.signal, onProgress: value => seen.push(value) });
    } finally { unbindStepProgress(controller.signal); }
    expect(seen[0].progress).toBe(0.4);
    expect(seen[0].createdAt).toBe(123);
    expect(seen[1].createdAt).toBe("2026-11-26T00:00:00Z");
    expect(seen[1].completedAt).toBe(456);
    expect(seen[1].steps).toEqual({ step: 10, total: 10 });
    expect(steps).toEqual([{ step: 4, total: 10, requestId: task.id }, { step: 10, total: 10, requestId: task.id }]);
});

test("短暂断网、5xx 和限流均重试 GET，不重复提交", async () => {
    let count = 0;
    script = () => {
        count += 1;
        if (count === 1) throw new TypeError("网络暂不可用");
        if (count === 2) return new Response("bad gateway", { status: 502 });
        if (count === 3) return json({ error: "繁忙" }, 429);
        return json(finished());
    };
    expect((await waitForModel3DTask(config, task, options)).taskId).toBe(task.id);
    expect(calls).toHaveLength(4);
    expect(generationCalls()).toHaveLength(0);
});

for (const lostResponse of ["network", "5xx", "broken-json"] as const) {
    test(`提交回包丢失（${lostResponse}）按原 ID 查询，404 宽限后成功且只 POST 一次`, async () => {
        let polls = 0;
        script = call => {
            if (call.method === "POST") {
                if (lostResponse === "network") throw new TypeError("提交回包丢失");
                return new Response(lostResponse === "5xx" ? "unavailable" : "{", { status: lostResponse === "5xx" ? 503 : 202 });
            }
            expect(call.path).toBe(`/v1/tasks/${task.id}`);
            return ++polls <= 2 ? json({ error: "尚未入库" }, 404) : json(finished());
        };
        const result = await requestImageTo3D(config, image(), { mode: "real", taskId: task.id }, options);
        expect(result.fileName).toBe("output.ply");
        expect(generationCalls()).toHaveLength(1);
        expect(polls).toBe(3);
    });
}

test("404 宽限耗尽是可恢复错误，不自动重提、不取消", async () => {
    script = () => json({ error: "未找到任务" }, 404);
    const error = await waitForModel3DTask(config, task, { ...options, notFoundGraceMs: 5 }).catch(error => error);
    expect(error).toBeInstanceOf(Model3DTaskError);
    expect(error.terminal).toBe(false);
    expect(error.notFound).toBe(true);
    expect(error.taskId).toBe(task.id);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every(call => call.method === "GET")).toBe(true);
});

test("cancelling 状态继续查询直到取消终态", async () => {
    let count = 0;
    script = () => json(++count === 1 ? { status: "cancelling" } : { status: "cancelled" });
    const error = await waitForModel3DTask(config, task, options).catch(e => e);
    expect(error.terminal).toBe(true);
    expect(error.status).toBe("cancelled");
    expect(calls.length).toBe(2);
});

test("明确重试使用丢失任务的原ID，不创建新ID", async () => {
    script = () => json({ error: "missing" }, 404);
    const error = await waitForModel3DTask(config, task, { ...options, notFoundGraceMs: 1 }).catch(e => e);
    expect(error.notFound).toBe(true);
    script = call => {
        expect((call.init?.body as FormData).get("task_id")).toBe(task.id);
        return json(finished());
    };
    await requestImageTo3D(config, image(), { mode: "real", taskId: task.id }, options);
    expect(generationCalls()).toHaveLength(1);
});

for (const status of ["failed", "cancelled"] as const) {
    test(`${status} 是真正终态，错误类与原因透传，不再取消`, async () => {
        script = () => json({ status, error: { message: "后端终态原因" } });
        const error = await waitForModel3DTask(config, task, options).catch(error => error);
        expect(error).toBeInstanceOf(Model3DTaskError);
        expect(error.terminal).toBe(true);
        expect(error.status).toBe(status);
        expect(error.taskId).toBe(task.id);
        expect(error.message).toBe("后端终态原因");
        expect(calls).toHaveLength(1);
    });
}

test("请求封装不把终态错误转换为普通 Error", async () => {
    script = () => json({ id: task.id, status: "failed", error: "模型失败" }, 202);
    const error = await requestSceneTo3D(config, image(), { taskId: task.id }, options).catch(error => error);
    expect(error).toBeInstanceOf(Model3DTaskError);
    expect(error.terminal).toBe(true);
});

test("完成但缺少模型地址是终态错误", async () => {
    script = () => json({ status: "completed", result: {} });
    const error = await waitForModel3DTask(config, task, options).catch(error => error);
    expect(error).toBeInstanceOf(Model3DTaskError);
    expect(error.terminal).toBe(true);
    expect(error.status).toBe("completed");
});

for (const body of [{ status: "unknown" }, { ...finished(), id: "model3d_other" }, { ...finished(), object: "video" }]) {
    test(`协议异常保留任务引用：${JSON.stringify(body).slice(0, 75)}`, async () => {
        script = () => json(body);
        const error = await waitForModel3DTask(config, task, options).catch(error => error);
        expect(error).toBeInstanceOf(Model3DTaskError);
        expect(error.terminal).toBe(false);
    });
}

test("GET 认证失败保留任务引用，不能推断后端任务失败", async () => {
    script = () => json({ error: "认证失败" }, 401);
    const error = await waitForModel3DTask(config, task, options).catch(error => error);
    expect(error).toBeInstanceOf(Model3DTaskError);
    expect(error.terminal).toBe(false);
    expect(calls).toHaveLength(1);
});

test("POST 明确拒绝不自动重试、不清除恢复引用", async () => {
    script = () => json({ error: { message: "输入无效" } }, 422);
    const error = await requestImageTo3D(config, image(), { mode: "real", taskId: task.id }, options).catch(error => error);
    expect(error).toBeInstanceOf(Model3DTaskError);
    expect(error.terminal).toBe(false);
    expect(error.message).toBe("输入无效");
    expect(calls).toHaveLength(1);
});

for (const reason of [undefined, "unmount", "switch-canvas", "user-stop"]) {
    test(`轮询中断 ${String(reason)}：仅 user-stop 调用任务取消接口`, async () => {
        const controller = new AbortController();
        script = call => json(call.path.endsWith("/cancel") ? { status: "cancelled" } : { status: "running" });
        const error = await waitForModel3DTask(config, task, {
            ...options, signal: controller.signal, onProgress: () => controller.abort(reason),
        }).catch(error => error);
        expect(error.name).toBe("AbortError");
        expect(cancelCalls()).toHaveLength(reason === "user-stop" ? 1 : 0);
        if (reason === "user-stop") {
            expect(cancelCalls()[0].path).toBe(`/v1/tasks/${task.id}/cancel`);
            expect(cancelCalls()[0].init?.signal?.aborted).toBe(false);
        }
        expect(calls.every(call => !call.path.startsWith("/api/requests/"))).toBe(true);
    });
}

for (const reason of ["unmount", "user-stop"]) {
    test(`提交回包前 ${reason}：立即停止本地请求并遵守取消语义`, async () => {
        const controller = new AbortController();
        script = call => {
            if (call.path.endsWith("/cancel")) return json({ status: "cancelled" });
            controller.abort(reason);
            throw new DOMException("已中断", "AbortError");
        };
        const error = await requestImageTo3D(config, image(), { mode: "real", taskId: task.id }, { ...options, signal: controller.signal }).catch(error => error);
        expect(error.name).toBe("AbortError");
        expect(generationCalls()).toHaveLength(1);
        expect(cancelCalls()).toHaveLength(reason === "user-stop" ? 1 : 0);
        expect(calls.filter(call => call.method === "GET")).toHaveLength(0);
    });
}

test("开始前已中断不发送生成或查询请求", async () => {
    const controller = new AbortController();
    controller.abort("unmount");
    await expect(requestImageTo3D(config, image(), { mode: "real", taskId: task.id }, { signal: controller.signal })).rejects.toHaveProperty("name", "AbortError");
    await expect(waitForModel3DTask(config, task, { signal: controller.signal })).rejects.toHaveProperty("name", "AbortError");
    expect(calls).toHaveLength(0);
});

test("长轮询间隔也能立即响应卸载，中断后不再回调", async () => {
    const controller = new AbortController();
    let progressCount = 0;
    script = () => json({ status: "running" });
    const error = await waitForModel3DTask(config, task, {
        ...options, pollIntervalMs: 60_000, signal: controller.signal,
        onProgress: () => { progressCount += 1; setTimeout(() => controller.abort("unmount"), 0); },
    }).catch(error => error);
    expect(error.name).toBe("AbortError");
    expect(progressCount).toBe(1);
    expect(calls).toHaveLength(1);
});

test("查询超时保留任务引用并可按同一 ID 再次恢复，不取消后端", async () => {
    script = () => json({ status: "running" });
    const error = await waitForModel3DTask(config, task, { ...options, timeoutMs: 5 }).catch(error => error);
    expect(error).toBeInstanceOf(Model3DTaskError);
    expect(error.terminal).toBe(false);
    expect(error.taskId).toBe(task.id);
    script = () => json(finished());
    expect((await waitForModel3DTask(config, task, options)).taskId).toBe(task.id);
    expect(calls.every(call => call.method === "GET")).toBe(true);
});

test("完成后移除取消监听器，之后 user-stop 不会误取消已完成任务", async () => {
    const controller = new AbortController();
    await waitForModel3DTask(config, task, { ...options, signal: controller.signal });
    controller.abort("user-stop");
    expect(cancelCalls()).toHaveLength(0);
});

test("MoGe 的零级分辨率与 camelCase 完成时间不丢失", async () => {
    const seen: Model3DTask[] = [];
    script = () => json({ ...finished({ resolution: 0 }), completedAt: 789 });
    const result = await waitForModel3DTask(config, { ...task, engine: "moge" }, { ...options, onProgress: state => seen.push(state) });
    expect(toSceneTo3DResult(result).resolution).toBe(0);
    expect(seen[0].completedAt).toBe(789);
});

test("查询在途卸载会中断 HTTP，不回调进度且不取消后端", async () => {
    const controller = new AbortController();
    let progressCount = 0;
    script = call => new Promise((_resolve, reject) => {
        call.init?.signal?.addEventListener("abort", () => reject(new DOMException("已中断", "AbortError")), { once: true });
        controller.abort("unmount");
    });
    const error = await waitForModel3DTask(config, task, { ...options, signal: controller.signal, onProgress: () => { progressCount += 1; } }).catch(error => error);
    expect(error.name).toBe("AbortError");
    expect(progressCount).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.signal?.aborted).toBe(true);
});

test("单次 GET 挂起受查询期限约束，不会永久等待或取消后端", async () => {
    script = call => new Promise((_resolve, reject) => {
        call.init?.signal?.addEventListener("abort", () => reject(new DOMException("请求超时", "AbortError")), { once: true });
    });
    const error = await waitForModel3DTask(config, task, { ...options, timeoutMs: 10 }).catch(error => error);
    expect(error).toBeInstanceOf(Model3DTaskError);
    expect(error.terminal).toBe(false);
    expect(cancelCalls()).toHaveLength(0);
});

test("恢复读取已有失败任务后也移除取消监听器", async () => {
    const controller = new AbortController();
    script = () => json({ status: "failed" });
    await waitForModel3DTask(config, task, { ...options, signal: controller.signal }).catch(() => undefined);
    controller.abort("user-stop");
    expect(cancelCalls()).toHaveLength(0);
});

describe("实际 HTTP 表单与轮询", () => {
    test("使用本地 HTTP 服务确认 Authorization、multipart 边界及资源 URL", async () => {
        fetchSpy.mockRestore();
        const received: string[] = [];
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
            received.push(`${req.method} ${new URL(req.url).pathname}`);
            expect(req.headers.get("authorization")).toBe("Bearer local");
            if (req.method === "POST") {
                expect(req.headers.get("content-type")).toContain("multipart/form-data; boundary=");
                const form = await req.formData();
                expect(form.get("task_id")).toBe(task.id);
                expect(form.get("async")).toBe("true");
                expect(form.get("image")).toBeInstanceOf(File);
                return json({ id: task.id, object: "model3d", status: "queued" }, 202);
            }
            return json(finished());
        } });
        try {
            const form = new FormData();
            form.set("image", image());
            const result = await submitModel3DTask({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "local" }, task, form, options);
            expect(result.modelUrl).toBe(`http://127.0.0.1:${server.port}/files/model.ply`);
            expect(received).toEqual(["POST /v1/3d/generations", `GET /v1/tasks/${task.id}`]);
        } finally { server.stop(true); }
    });
});
