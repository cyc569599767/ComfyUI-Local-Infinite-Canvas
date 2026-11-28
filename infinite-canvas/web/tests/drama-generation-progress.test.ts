import { afterAll, afterEach, expect, test } from "bun:test";
import type { DramaGenerationProgress } from "../src/services/api/drama";
import { dramaActivityKey, emptyDramaActivity, interruptDramaActivity, readDramaActivity, saveDramaActivity, formatGenerationElapsed, generationPhaseLabel, generationProgressKey, shouldLogGenerationProgress, type DramaActivity } from "../src/lib/drama/generation-progress";
import type { AiConfig } from "../src/stores/use-config-store";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) } });
afterAll(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});
const { generateDrama, generateDramaLoop } = await import("../src/services/api/drama");
const config = { baseUrl: "http://127.0.0.1:8190/v1" } as AiConfig;
const nativeFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = nativeFetch; });
const event: DramaGenerationProgress = { type: "progress", phase: "inferencing", message: "本地模型正在推理", model: "Qwen3.5", elapsedMs: 5000, at: new Date().toISOString(), engine: "local", step: "novel" };
const result = { project: { id: "fixture", name: "雨夜" } };
function mockResponse(response: Response) {
    let calls = 0;
    globalThis.fetch = (async (_url, options) => {
        calls++;
        const body = JSON.parse(String(options?.body));
        expect(body.engine).toBe("local");
        expect(body.cloud).toBeUndefined();
        expect(body.stream).toBe(true);
        return response;
    }) as typeof fetch;
    return () => calls;
}

test("NDJSON preserves Chinese split at every byte and accepts final line without newline", async () => {
    const bytes = new TextEncoder().encode(`${JSON.stringify(event)}\n${JSON.stringify({ type: "result", data: result })}`);
    const calls = mockResponse(new Response(new ReadableStream({ start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
    } }), { headers: { "content-type": "application/x-ndjson" } }));
    const events: DramaGenerationProgress[] = [];
    expect(await generateDrama(config, "fixture", { step: "novel", engine: "local" }, { onProgress: (value) => events.push(value) })).toEqual(result);
    expect(events).toEqual([event]);
    expect(calls()).toBe(1);
});

test("legacy JSON response works without repeating generation", async () => {
    const calls = mockResponse(Response.json(result));
    expect(await generateDrama(config, "fixture", { step: "novel", engine: "local" }, { onProgress: () => {} })).toEqual(result);
    expect(calls()).toBe(1);
});

for (const [name, response, code] of [
    ["stream error", new Response(JSON.stringify({ type: "error", error: { message: "模型不可用", code: "model_missing", details: { safe: true } } }) + "\n", { headers: { "content-type": "application/x-ndjson" } }), "model_missing"],
    ["incomplete stream", new Response(JSON.stringify(event) + "\n", { headers: { "content-type": "application/x-ndjson" } }), "generation_stream_incomplete"],
    ["malformed event", new Response("not JSON\n", { headers: { "content-type": "application/x-ndjson" } }), "generation_protocol_error"],
    ["legacy error", Response.json({ error: { message: "配置缺失", code: "not_configured" } }, { status: 400 }), "not_configured"],
] as const) {
    test(`${name} retains error code and never retries`, async () => {
        const calls = mockResponse(response);
        await expect(generateDrama(config, "fixture", { step: "novel", engine: "local" }, { onProgress: () => {} })).rejects.toMatchObject({ code });
        expect(calls()).toBe(1);
    });
}

test("pre-aborted request never submits", async () => {
    const calls = mockResponse(Response.json(result));
    const controller = new AbortController();
    controller.abort();
    await expect(generateDrama(config, "fixture", { step: "novel", engine: "local" }, { signal: controller.signal, onProgress: () => {} })).rejects.toMatchObject({ name: "AbortError" });
    expect(calls()).toBe(0);
});

test("abort while waiting cancels reader and preserves stopped state", async () => {
    let cancelled = false;
    mockResponse(new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { "content-type": "application/x-ndjson" } }));
    const controller = new AbortController();
    const pending = generateDrama(config, "fixture", { step: "novel", engine: "local" }, { signal: controller.signal, onProgress: () => {} });
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled).toBe(true);
});

test("heartbeats update elapsed time without duplicate log entries", () => {
    expect(shouldLogGenerationProgress(undefined, event)).toBe(true);
    const previous = generationProgressKey(event);
    expect(shouldLogGenerationProgress(previous, { ...event, elapsedMs: 6000 })).toBe(false);
    expect(shouldLogGenerationProgress(undefined, { ...event, heartbeat: true })).toBe(false);
    expect(shouldLogGenerationProgress(previous, { ...event, queuePosition: 2 })).toBe(true);
    expect(generationPhaseLabel("saving")).toBe("保存结果");
    expect(formatGenerationElapsed(65000)).toBe("1 分 5 秒");
});

function activity(status: "running" | "succeeded" | "failed" | "stopped"): DramaActivity {
    return { ...emptyDramaActivity(), generation: { engine: "local", step: "novel", status, phase: status, label: "生成故事", message: "当前状态", startedAt: Date.now() - 5000, elapsedMs: 5000 }, log: ["[18:00:00] 开始生成", "[18:00:05] 当前状态"], error: status === "failed" ? "加载失败" : "", progress: "第一阶段", updatedAt: Date.now() };
}
for (const status of ["succeeded", "failed", "stopped"] as const) {
    test(`restore ${status} state and logs after reopening without adding interruption`, () => {
        const key = dramaActivityKey(config.baseUrl, status);
        const saved = activity(status);
        saveDramaActivity(key, saved);
        expect(readDramaActivity(key)).toEqual(saved);
        expect(readDramaActivity(key).log).toEqual(saved.log);
    });
}
test("running snapshot restores as stopped, preserves last elapsed and records interruption only once", () => {
    const key = dramaActivityKey(config.baseUrl, "running");
    saveDramaActivity(key, { ...activity("running"), active: true });
    const restored = readDramaActivity(key);
    expect(restored.generation?.status).toBe("stopped");
    expect(restored.generation?.elapsedMs).toBe(5000);
    expect(restored.log).toHaveLength(3);
    expect(restored.log.at(-1)).toContain("离开或刷新");
    expect(readDramaActivity(key)).toEqual(restored);
});
test("media pipeline interruption preserves completed generation and records stopped pipeline", () => {
    const interrupted = interruptDramaActivity({ ...activity("succeeded"), active: true });
    expect(interrupted.generation?.status).toBe("succeeded");
    expect(interrupted.active).toBe(false);
    expect(interrupted.progress).toContain("已中断");
});
test("activity keys isolate projects and gateways, stripping credentials and version suffix", () => {
    const a = dramaActivityKey("http://user:secret@127.0.0.1:8190/v1/?token=secret", "a");
    expect(a).toBe(dramaActivityKey("http://127.0.0.1:8190", "a"));
    expect(a).not.toContain("secret");
    expect(a).not.toBe(dramaActivityKey("http://127.0.0.1:8191", "a"));
    expect(a).not.toBe(dramaActivityKey("http://127.0.0.1:8190", "b"));
    saveDramaActivity(a, activity("failed"));
    expect(readDramaActivity(dramaActivityKey(config.baseUrl, "new-project"))).toEqual(emptyDramaActivity());
});
test("corrupt and unsupported snapshots safely restore empty state", () => {
    storage.set("broken", "{broken");
    expect(readDramaActivity("broken")).toEqual(emptyDramaActivity());
    storage.set("broken", JSON.stringify({ version: 2, log: ["old"] }));
    expect(readDramaActivity("broken")).toEqual(emptyDramaActivity());
});
test("H3 草案生成状态和日志可恢复，保留 planned 返回值", async () => {
    const key = dramaActivityKey(config.baseUrl, "h3plan");
    const saved = activity("succeeded");
    saved.generation = { ...saved.generation!, step: "h3plan", label: "生成 H3 草案" };
    saveDramaActivity(key, saved);
    expect(readDramaActivity(key)).toEqual(saved);
    const planned = { ...result, planned: 3, chapter: { id: "ch-1", h3Plan: [] } };
    const calls = mockResponse(Response.json(planned));
    expect(await generateDrama(config, "fixture", { step: "h3plan", engine: "local", chapterId: "ch-1" })).toEqual(planned);
    expect(calls()).toBe(1);
});

test("incremental loop saves each result before requesting the next unit and preserves engine", async () => {
    const order: string[] = [];
    globalThis.fetch = (async (_url, options) => {
        const body = JSON.parse(String(options?.body));
        expect(body.incremental).toBe(true);
        expect(body.engine).toBe("local");
        order.push(`request:${body.step}`);
        if (body.step === "novel") {
            expect(body.restart).toBe(true);
            return Response.json({ project: { id: "p", chapters: [], textGeneration: { chapters: { targetCount: 1, done: false } } }, next: { step: "chapters", chapterCount: 1, unitCursor: "saved-1" } });
        }
        expect(body.restart).toBeUndefined();
        expect(body.unitCursor).toBe("saved-1");
        expect(order).toEqual(["request:novel", "saved:1", "request:chapters"]);
        return Response.json({ project: { id: "p", chapters: [{ id: "ch-1" }] } });
    }) as typeof fetch;
    const output = await generateDramaLoop(config, "p", { step: "novel", chapterCount: 1, engine: "local", restart: true }, { onResult: async (_saved, unit) => { await Promise.resolve(); order.push(`saved:${unit}`); } });
    expect(output.project.chapters).toHaveLength(1);
    expect(order).toEqual(["request:novel", "saved:1", "request:chapters", "saved:2"]);
});

for (const mode of ["error", "cancel", "save-error"] as const) test(`incremental ${mode} stops without replaying saved units`, async () => {
    let calls = 0;
    let saved = 0;
    const controller = new AbortController();
    globalThis.fetch = (async () => {
        calls++;
        if (calls === 2) return Response.json({ error: { message: "当前单元失败", code: "drama_ai_truncated" } }, { status: 502 });
        return Response.json({ project: { id: "p", chapters: [{ content: "已保存首段" }] }, next: { step: "write", chapterId: "ch-1" } });
    }) as typeof fetch;
    await expect(generateDramaLoop(config, "p", { step: "write", chapterId: "ch-1", engine: "local" }, { signal: controller.signal, onResult: () => {
        saved++;
        if (mode === "cancel") controller.abort();
        if (mode === "save-error") throw new Error("同步结果失败");
    } })).rejects.toThrow();
    expect(saved).toBe(1);
    expect(calls).toBe(mode === "error" ? 2 : 1);
});

test("incremental repeated checkpoint stops instead of looping indefinitely", async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return Response.json({ project: { id: "p", chapters: [{ content: "未推进" }] }, next: { step: "write" } }); }) as typeof fetch;
    await expect(generateDramaLoop(config, "p", { step: "write", engine: "local" })).rejects.toMatchObject({ code: "generation_no_progress" });
    expect(calls).toBe(2);
});

test("snapshots bound log size and do not serialize unknown fields", () => {
    const value = { ...activity("failed"), apiKey: "private", log: Array.from({ length: 250 }, (_, index) => `${index}:` + "x".repeat(2000)) };
    saveDramaActivity("bounded", value);
    const saved = readDramaActivity("bounded");
    expect(saved.log).toHaveLength(200);
    expect(saved.log[0]).toHaveLength(1200);
    expect(storage.get("bounded")).not.toContain("private");
});
