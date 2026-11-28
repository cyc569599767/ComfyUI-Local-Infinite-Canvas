import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import axios from "axios";
import type { PromptOptimizeTask } from "../src/services/api/prompt-optimize-task";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
const { defaultConfig } = await import("../src/stores/use-config-store");
const { LOCAL_GATEWAY_BASE_URL } = await import("../src/constant/app-mode");
const { requestPromptOptimize } = await import("../src/services/api/image");
const { createPromptOptimizeTaskId, waitForPromptOptimizeTask, cancelPromptOptimizeTask, submitPromptOptimizeTask, PromptOptimizeTaskError } = await import("../src/services/api/prompt-optimize-task");

type Call = { url: URL; path: string; method: string; init?: RequestInit };
let calls: Call[] = [];
let script: (call: Call) => Response | Promise<Response>;
let fetchSpy: ReturnType<typeof spyOn>;
const task = { id: "optimize_test" };
const config = { ...defaultConfig, baseUrl: LOCAL_GATEWAY_BASE_URL, apiKey: "local" };
const params = { prompt: "镜头缓慢推进", mode: "文生视频(T2VA)" as const, duration: 8, taskId: task.id };
const result = { prompt: "固定机位，人物缓慢走近镜头。", mode: params.mode, duration: 8 };
const options = { pollIntervalMs: 1, timeoutMs: 1000, notFoundGraceMs: 100 };
const finished = () => ({ id: task.id, object: "prompt_optimization", kind: "prompt_optimization", status: "completed", progress: 1, result });
const json = (body: unknown, status = 200) => Response.json(body, { status });
const submissions = () => calls.filter(call => call.path === "/v1/prompts/optimize");
const cancellations = () => calls.filter(call => call.path.endsWith("/cancel"));

beforeEach(() => {
    calls = [];
    script = () => json(finished());
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(raw);
        const call = { url, path: url.pathname, method: init?.method || "GET", init };
        calls.push(call);
        return script(call);
    });
});
afterEach(() => fetchSpy.mockRestore());
afterAll(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

test("下游取消失败不能被识别为终态，任务ID必须保留", async () => {
    script = () => json({ id: task.id, object: "prompt_optimization", kind: "prompt_optimization", status: "cancelling", cancelFailed: true, error: "ComfyUI暂时不可达" });
    const error = await waitForPromptOptimizeTask(config, task, options).catch(e => e);
    expect(error).toBeInstanceOf(PromptOptimizeTaskError);
    expect(error.terminal).toBe(false);
    expect(error.status).toBe("cancelling");
    expect(error.taskId).toBe(task.id);
    const state = await cancelPromptOptimizeTask(config, task.id);
    expect(state.cancelFailed).toBe(true);
});

test("任务 ID 使用 optimize_ 前缀且互不重复", () => {
    const ids = Array.from({ length: 100 }, createPromptOptimizeTaskId);
    expect(new Set(ids).size).toBe(100);
    expect(ids.every(id => /^optimize_[A-Za-z0-9_-]+$/.test(id))).toBe(true);
});

test("未传 taskId 保持同步协议和返回值，不调用任务回调或查询", async () => {
    const post = spyOn(axios, "post").mockResolvedValue({ data: result });
    let notified = false;
    try {
        expect(await requestPromptOptimize(config, { ...params, taskId: undefined }, { onTaskCreated: () => { notified = true; } })).toEqual(result);
        expect(post).toHaveBeenCalledTimes(1);
        const [url, form, init] = post.mock.calls[0];
        expect(url).toBe(`${new URL(LOCAL_GATEWAY_BASE_URL).origin}/v1/prompts/optimize`);
        expect((form as FormData).get("prompt")).toBe(params.prompt);
        expect((form as FormData).has("async")).toBe(false);
        expect((form as FormData).has("task_id")).toBe(false);
        expect(init?.timeout).toBe(240000);
        expect(init?.headers).toEqual({ Authorization: "Bearer local" });
        expect(notified).toBe(false);
        expect(calls).toHaveLength(0);
    } finally { post.mockRestore(); }
});

test("异步提交前等待 ID 落盘，按原 ID 轮询并返回旧结果结构", async () => {
    let persisted = false;
    const seen: string[] = [];
    script = call => {
        if (call.method === "POST") {
            expect(persisted).toBe(true);
            expect(call.path).toBe("/v1/prompts/optimize");
            expect(call.url.origin).toBe(new URL(LOCAL_GATEWAY_BASE_URL).origin);
            expect(call.init?.headers).toEqual({ Authorization: "Bearer local" });
            const form = call.init?.body as FormData;
            expect(form.get("task_id")).toBe(task.id);
            expect(form.get("async")).toBe("true");
            expect(form.get("prompt")).toBe(params.prompt);
            expect(form.get("mode")).toBe(params.mode);
            expect(form.get("duration")).toBe("8");
            expect(form.get("referenceNote")).toBe("参考说明");
            expect(form.get("language")).toBe("en");
            return json({ id: task.id, object: "prompt_optimization", status: "queued" }, 202);
        }
        expect(call.path).toBe(`/v1/tasks/${task.id}`);
        return json(finished());
    };
    expect(await requestPromptOptimize(config, { ...params, referenceNote: "参考说明", language: "en" }, {
        ...options,
        onTaskCreated: async id => { await Promise.resolve(); expect(id).toBe(task.id); persisted = true; },
        onProgress: value => seen.push(value.status),
    })).toEqual(result);
    expect(seen).toEqual(["queued", "completed"]);
    expect(calls.map(call => call.method)).toEqual(["POST", "GET"]);
});

test("落盘失败不发送任何网络请求", async () => {
    await expect(requestPromptOptimize(config, params, { onTaskCreated: async () => { throw new Error("持久化失败"); } })).rejects.toThrow("持久化失败");
    expect(calls).toHaveLength(0);
});

test("云模型配置不能改变网关地址或 Authorization，云凭据仅进入 multipart", async () => {
    const cloudConfig = { ...config, baseUrl: "https://cloud.example/v1", apiKey: "cloud-config-secret", model: "cloud-model", channels: [] };
    const cloud = { baseUrl: "https://cloud.example/v1", apiKey: "cloud-optimizer-secret", model: "optimizer", apiFormat: "gemini" };
    const references: unknown[] = [];
    const progress: PromptOptimizeTask[] = [];
    script = call => {
        expect(call.url.origin).toBe(new URL(LOCAL_GATEWAY_BASE_URL).origin);
        expect(call.init?.headers).toEqual({ Authorization: "Bearer local" });
        const form = call.init?.body as FormData;
        expect(form.get("engine")).toBe("cloud");
        expect(form.get("cloudBaseUrl")).toBe(cloud.baseUrl);
        expect(form.get("cloudApiKey")).toBe(cloud.apiKey);
        expect(form.get("cloudModel")).toBe(cloud.model);
        expect(form.get("cloudApiFormat")).toBe("gemini");
        return json({ ...finished(), cloud, result: { ...result, cloudApiKey: cloud.apiKey } }, 202);
    };
    expect(await requestPromptOptimize(cloudConfig, { ...params, engine: "cloud", cloud }, {
        ...options, onTaskCreated: id => { references.push(id); }, onProgress: value => progress.push(value),
    })).toEqual(result);
    expect(references).toEqual([task.id]);
    expect(JSON.stringify(progress)).not.toContain("secret");
    expect(calls).toHaveLength(1);
});

test("同步调用也固定运行时网关及 local 密钥", async () => {
    const post = spyOn(axios, "post").mockResolvedValue({ data: result });
    try {
        await requestPromptOptimize({ ...config, baseUrl: "https://cloud.example/v1", apiKey: "cloud-secret", channels: [] }, { ...params, taskId: undefined });
        const [url, , init] = post.mock.calls[0];
        expect(url).toBe(`${new URL(LOCAL_GATEWAY_BASE_URL).origin}/v1/prompts/optimize`);
        expect(init?.headers).toEqual({ Authorization: "Bearer local" });
    } finally { post.mockRestore(); }
});

test("幂等 POST 直接返回完成态时不再查询", async () => {
    expect(await requestPromptOptimize(config, params, options)).toEqual(result);
    expect(calls).toHaveLength(1);
    expect(submissions()).toHaveLength(1);
});

test("恢复仅 GET，接受 kind 字段与两类时间字段，并标准化进度", async () => {
    let count = 0;
    const seen: PromptOptimizeTask[] = [];
    script = () => json(++count === 1
        ? { id: task.id, kind: "prompt_optimization", status: "running", created_at: 12, steps: { step: 3, total: 10 } }
        : { ...finished(), createdAt: "2026-11-26", completed_at: 34, progress: 2 });
    expect(await waitForPromptOptimizeTask(config, task, { ...options, onProgress: value => seen.push(value) })).toEqual(result);
    expect(seen[0].progress).toBe(0.3);
    expect(seen[0].createdAt).toBe(12);
    expect(seen[1].progress).toBe(1);
    expect(seen[1].createdAt).toBe("2026-11-26");
    expect(seen[1].completedAt).toBe(34);
    expect(calls.every(call => call.method === "GET")).toBe(true);
});

test("断网、5xx、限流与单次超时仅重试 GET", async () => {
    let count = 0;
    script = () => {
        count += 1;
        if (count === 1) throw new TypeError("网络暂不可用");
        if (count === 2) return new Response("unavailable", { status: 503 });
        if (count === 3) return json({ error: "限流" }, 429);
        if (count === 4) throw new DOMException("请求超时", "TimeoutError");
        return json(finished());
    };
    expect(await waitForPromptOptimizeTask(config, task, options)).toEqual(result);
    expect(calls).toHaveLength(5);
    expect(calls.every(call => call.method === "GET")).toBe(true);
});

for (const lostResponse of ["network", "5xx", "broken-json"] as const) {
    test(`提交回包丢失 ${lostResponse} 后只查询原 ID，允许短暂 404`, async () => {
        let polls = 0;
        script = call => {
            if (call.method === "POST") {
                if (lostResponse === "network") throw new TypeError("提交回包丢失");
                return new Response(lostResponse === "5xx" ? "unavailable" : "{", { status: lostResponse === "5xx" ? 503 : 202 });
            }
            expect(call.path).toBe(`/v1/tasks/${task.id}`);
            return ++polls <= 2 ? json({ error: "尚未就绪" }, 404) : json(finished());
        };
        expect(await requestPromptOptimize(config, params, options)).toEqual(result);
        expect(submissions()).toHaveLength(1);
        expect(polls).toBe(3);
        expect(cancellations()).toHaveLength(0);
    });
}

test("404 宽限结束保留任务引用并标记 notFound，不自动重提", async () => {
    script = () => json({ error: "任务不存在" }, 404);
    const error = await waitForPromptOptimizeTask(config, task, { ...options, notFoundGraceMs: 5 }).catch(error => error);
    expect(error).toBeInstanceOf(PromptOptimizeTaskError);
    expect(error.taskId).toBe(task.id);
    expect(error.terminal).toBe(false);
    expect(error.notFound).toBe(true);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every(call => call.method === "GET")).toBe(true);
});

test("仅显式重试才使用原 ID 重新提交", async () => {
    script = () => json({ error: "任务不存在" }, 404);
    const error = await waitForPromptOptimizeTask(config, task, { ...options, notFoundGraceMs: 0 }).catch(error => error);
    expect(error.notFound).toBe(true);
    expect(submissions()).toHaveLength(0);
    script = call => {
        expect((call.init?.body as FormData).get("task_id")).toBe(task.id);
        return json(finished());
    };
    expect(await requestPromptOptimize(config, params, options)).toEqual(result);
    expect(submissions()).toHaveLength(1);
});

for (const status of ["failed", "cancelled"] as const) {
    test(`${status} 标记真实终态且透传原因`, async () => {
        script = () => json({ status, error: { message: "后端终态原因" } });
        const error = await waitForPromptOptimizeTask(config, task, options).catch(error => error);
        expect(error).toBeInstanceOf(PromptOptimizeTaskError);
        expect(error.taskId).toBe(task.id);
        expect(error.terminal).toBe(true);
        expect(error.status).toBe(status);
        expect(error.message).toBe("后端终态原因");
        expect(calls).toHaveLength(1);
    });
}

test("requestPromptOptimize 不将任务错误包装成普通 Error", async () => {
    script = () => json({ id: task.id, status: "failed", error: "优化失败" }, 202);
    const error = await requestPromptOptimize(config, params, options).catch(error => error);
    expect(error).toBeInstanceOf(PromptOptimizeTaskError);
    expect(error.terminal).toBe(true);
    expect(error.status).toBe("failed");
});

for (const invalid of [{}, { ...result, prompt: " " }, { ...result, duration: "8" }]) {
    test(`已完成但结果无效属于终态错误 ${JSON.stringify(invalid)}`, async () => {
        script = () => json({ ...finished(), result: invalid });
        const error = await waitForPromptOptimizeTask(config, task, options).catch(error => error);
        expect(error).toBeInstanceOf(PromptOptimizeTaskError);
        expect(error.terminal).toBe(true);
        expect(error.status).toBe("completed");
    });
}

for (const body of [{ status: "unknown" }, { ...finished(), id: "optimize_other" }, { ...finished(), object: "video" }, { ...finished(), kind: "model3d" }]) {
    test(`协议异常不视为服务端任务终态 ${JSON.stringify(body).slice(0, 80)}`, async () => {
        script = () => json(body);
        const error = await waitForPromptOptimizeTask(config, task, options).catch(error => error);
        expect(error).toBeInstanceOf(PromptOptimizeTaskError);
        expect(error.terminal).toBe(false);
    });
}

test("认证失败停止查询但保留引用", async () => {
    script = () => json({ error: "认证失败" }, 401);
    const error = await waitForPromptOptimizeTask(config, task, options).catch(error => error);
    expect(error).toBeInstanceOf(PromptOptimizeTaskError);
    expect(error.terminal).toBe(false);
    expect(calls).toHaveLength(1);
});

test("明确拒绝提交不自动重试", async () => {
    script = () => json({ error: { message: "参数不合法" } }, 422);
    const error = await requestPromptOptimize(config, params, options).catch(error => error);
    expect(error).toBeInstanceOf(PromptOptimizeTaskError);
    expect(error.message).toBe("参数不合法");
    expect(error.terminal).toBe(false);
    expect(calls).toHaveLength(1);
});

for (const reason of [undefined, "unmount", "switch-canvas", "user-stop"]) {
    test(`等待中断 ${String(reason)}：仅 user-stop 调用任务取消`, async () => {
        const controller = new AbortController();
        script = call => json({ status: call.path.endsWith("/cancel") ? "cancelling" : "running" });
        const error = await waitForPromptOptimizeTask(config, task, {
            ...options, signal: controller.signal, onProgress: () => controller.abort(reason),
        }).catch(error => error);
        expect(error.name).toBe("AbortError");
        expect(cancellations()).toHaveLength(reason === "user-stop" ? 1 : 0);
        if (reason === "user-stop") {
            expect(cancellations()[0].path).toBe(`/v1/tasks/${task.id}/cancel`);
            expect(cancellations()[0].init?.signal?.aborted).toBe(false);
        }
        expect(calls.some(call => call.path.startsWith("/api/requests/"))).toBe(false);
    });
}

for (const reason of ["unmount", "user-stop"]) {
    test(`提交在途 ${reason} 不重提，不误取消`, async () => {
        const controller = new AbortController();
        script = call => {
            if (call.path.endsWith("/cancel")) return json({ status: "cancelled" });
            controller.abort(reason);
            throw new DOMException("已中断", "AbortError");
        };
        const error = await requestPromptOptimize(config, params, { ...options, signal: controller.signal }).catch(error => error);
        expect(error.name).toBe("AbortError");
        expect(submissions()).toHaveLength(1);
        expect(cancellations()).toHaveLength(reason === "user-stop" ? 1 : 0);
        expect(calls.filter(call => call.method === "GET")).toHaveLength(0);
    });
}

for (const failure of ["network", "5xx", "404"] as const) {
    test(`user-stop 的取消失败 ${failure} 不能被 AbortError 吞掉`, async () => {
        const controller = new AbortController();
        script = call => {
            if (!call.path.endsWith("/cancel")) return json({ status: "running" });
            if (failure === "network") throw new TypeError("取消时断网");
            return json({ error: "取消未确认" }, failure === "404" ? 404 : 503);
        };
        const error = await waitForPromptOptimizeTask(config, task, {
            ...options, signal: controller.signal, onProgress: () => controller.abort("user-stop"),
        }).catch(error => error);
        expect(error).toBeInstanceOf(PromptOptimizeTaskError);
        expect(error.name).not.toBe("AbortError");
        expect(error.terminal).toBe(false);
        expect(error.notFound).toBe(failure === "404");
        expect(cancellations()).toHaveLength(1);
    });
}

test("直接取消接口返回 cancelling，不虚报终态，后续查询等到 cancelled", async () => {
    let polls = 0;
    script = call => json({ id: task.id, status: call.method === "POST" || ++polls === 1 ? "cancelling" : "cancelled" });
    expect((await cancelPromptOptimizeTask(config, task.id)).status).toBe("cancelling");
    const seen: string[] = [];
    const error = await waitForPromptOptimizeTask(config, task, { ...options, onProgress: value => seen.push(value.status) }).catch(error => error);
    expect(error.terminal).toBe(true);
    expect(error.status).toBe("cancelled");
    expect(seen).toEqual(["cancelling", "cancelled"]);
    expect(calls.map(call => call.method)).toEqual(["POST", "GET", "GET"]);
});

test("直接取消失败返回可恢复错误", async () => {
    script = () => json({ error: "取消未确认" }, 503);
    const error = await cancelPromptOptimizeTask(config, task.id).catch(error => error);
    expect(error).toBeInstanceOf(PromptOptimizeTaskError);
    expect(error.taskId).toBe(task.id);
    expect(error.terminal).toBe(false);
    expect(error.message).toBe("取消未确认");
});

test("恢复和直接取消不会把云配置密钥当网关凭据", async () => {
    const cloudConfig = { baseUrl: "https://cloud.example/v1", apiKey: "cloud-secret" };
    await waitForPromptOptimizeTask(cloudConfig, task, options);
    await cancelPromptOptimizeTask(cloudConfig, task.id);
    expect(calls.every(call => call.url.origin === new URL(LOCAL_GATEWAY_BASE_URL).origin)).toBe(true);
    expect(calls.every(call => (call.init?.headers as Record<string, string>).Authorization === "Bearer local")).toBe(true);
});

test("开始前已卸载不发送请求，落盘期间卸载不 POST", async () => {
    const controller = new AbortController();
    controller.abort("unmount");
    await expect(waitForPromptOptimizeTask(config, task, { signal: controller.signal })).rejects.toHaveProperty("name", "AbortError");
    await expect(requestPromptOptimize(config, params, { signal: controller.signal })).rejects.toHaveProperty("name", "AbortError");
    const duringPersist = new AbortController();
    await expect(requestPromptOptimize(config, params, {
        signal: duringPersist.signal, onTaskCreated: async () => { duringPersist.abort("unmount"); },
    })).rejects.toHaveProperty("name", "AbortError");
    expect(calls).toHaveLength(0);
});

test("长轮询间隔可立即卸载且不再触发回调", async () => {
    const controller = new AbortController();
    let progressCount = 0;
    script = () => json({ status: "running" });
    const error = await waitForPromptOptimizeTask(config, task, {
        ...options, pollIntervalMs: 60_000, signal: controller.signal,
        onProgress: () => { progressCount += 1; setTimeout(() => controller.abort("unmount"), 0); },
    }).catch(error => error);
    expect(error.name).toBe("AbortError");
    expect(progressCount).toBe(1);
    expect(calls).toHaveLength(1);
});

test("查询在途中断 HTTP 后不触发进度，不取消服务端", async () => {
    const controller = new AbortController();
    let progressCount = 0;
    script = call => new Promise((_resolve, reject) => {
        call.init?.signal?.addEventListener("abort", () => reject(new DOMException("已中断", "AbortError")), { once: true });
        controller.abort("unmount");
    });
    const error = await waitForPromptOptimizeTask(config, task, {
        ...options, signal: controller.signal, onProgress: () => { progressCount += 1; },
    }).catch(error => error);
    expect(error.name).toBe("AbortError");
    expect(progressCount).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.signal?.aborted).toBe(true);
});

test("单次 GET 挂起受总期限约束，超时后可恢复原任务且不取消", async () => {
    script = call => new Promise((_resolve, reject) => {
        call.init?.signal?.addEventListener("abort", () => reject(new DOMException("请求超时", "AbortError")), { once: true });
    });
    const error = await waitForPromptOptimizeTask(config, task, { ...options, timeoutMs: 10 }).catch(error => error);
    expect(error).toBeInstanceOf(PromptOptimizeTaskError);
    expect(error.terminal).toBe(false);
    script = () => json(finished());
    expect(await waitForPromptOptimizeTask(config, task, options)).toEqual(result);
    expect(calls.every(call => call.method === "GET")).toBe(true);
});

test("结束后移除取消监听器", async () => {
    const controller = new AbortController();
    await waitForPromptOptimizeTask(config, task, { ...options, signal: controller.signal });
    controller.abort("user-stop");
    expect(cancellations()).toHaveLength(0);
});

test("实际 HTTP 验证 multipart 边界、图片、云凭据和本地认证隔离", async () => {
    fetchSpy.mockRestore();
    const received: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
        received.push(`${req.method} ${new URL(req.url).pathname}`);
        expect(req.headers.get("authorization")).toBe("Bearer gateway-key");
        if (req.method === "POST") {
            expect(req.headers.get("content-type")).toContain("multipart/form-data; boundary=");
            const form = await req.formData();
            expect(form.get("task_id")).toBe(task.id);
            expect(form.get("async")).toBe("true");
            expect(form.get("image")).toBeInstanceOf(File);
            expect(form.get("cloudApiKey")).toBe("cloud-secret");
            return json({ id: task.id, kind: "prompt_optimization", status: "queued" }, 202);
        }
        return json(finished());
    } });
    try {
        const form = new FormData();
        form.set("image", new File([new Uint8Array([1, 2, 3])], "input.png", { type: "image/png" }));
        form.set("cloudApiKey", "cloud-secret");
        expect(await submitPromptOptimizeTask({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "gateway-key" }, task, form, options)).toEqual(result);
        expect(received).toEqual(["POST /v1/prompts/optimize", `GET /v1/tasks/${task.id}`]);
    } finally { server.stop(true); }
});
