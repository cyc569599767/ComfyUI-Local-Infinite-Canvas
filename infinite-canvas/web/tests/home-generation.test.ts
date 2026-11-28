import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { AiConfig } from "../src/stores/use-config-store";
import type { HomeAttachment, HomeJob, HomeSettings, HomeStep } from "../src/lib/home-generation";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const localValues = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => localValues.get(key) ?? null,
    setItem: (key: string, value: string) => localValues.set(key, value),
    removeItem: (key: string) => localValues.delete(key),
} });

const home = await import("../src/lib/home-generation");
const media = await import("../src/lib/home-agent-media");
const stepProgress = await import("../src/services/api/step-progress");
const { defaultConfig, resolveModelRequestConfig } = await import("../src/stores/use-config-store");
const imageApi = await import("../src/services/api/image");
const videoApi = await import("../src/services/api/video");
const imageStorage = await import("../src/services/image-storage");
const { localForageStorage } = await import("../src/lib/localforage-storage");
const { useAssetStore, flushAssetPersistence } = await import("../src/stores/use-asset-store");
const { useHomeGenerationStore: store, homeConversationList } = await import("../src/stores/use-home-generation-store");
const originalAssetStorage = useAssetStore.persist.getOptions().storage;
const memory = new Map<string, unknown>();
const persisted = new Map<string, string>();
const spies: Array<{ mockRestore: () => void }> = [];
let agentBodies: Record<string, any>[] = [];
let plan = { ok: true, reply: "已整理需求。", generate: true, prompt: "清晨山间小屋，柔和光线" };
const config: AiConfig = { ...defaultConfig, promptApiEngine: "local" };
const settings = (patch: Partial<HomeSettings> = {}): HomeSettings => ({ ...home.DEFAULT_HOME_SETTINGS, kind: "image", ...patch });
const attachment = (kind: HomeAttachment["kind"], index = 0): HomeAttachment => ({ id: `${kind}-${index}`, kind, name: `参考${index}`, url: `blob:fixture-${index}`, storageKey: `${kind}:fixture-${index}`, mimeType: `${kind}/${kind === "image" ? "png" : kind === "video" ? "mp4" : "mpeg"}` });
const job = (patch: Partial<HomeJob> = {}): HomeJob => ({ id: "generation-1", prompt: "小屋", settings: settings(), status: "queued", createdAt: "2026-11-26T00:00:00.000Z", assetIds: [], ...patch });
const task = { id: "remote-task-1", provider: "openai" as const, model: `local-gateway::${home.HOME_VIDEO_WORKFLOW}` };
const remember = <T extends { mockRestore: () => void }>(value: T): T => { spies.push(value); return value; };
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}

beforeEach(async () => {
    await store.persist.rehydrate();
    await flushAssetPersistence();
    memory.clear();
    persisted.clear();
    plan = { ok: true, reply: "已整理需求。", generate: true, prompt: "清晨山间小屋，柔和光线" };
    agentBodies = [];
    remember(spyOn(localForageStorage, "setItem").mockImplementation(async (key, value) => { persisted.set(key, value); }));
    remember(spyOn(localForageStorage, "getItem").mockImplementation(async (key) => persisted.get(key) || null));
    useAssetStore.persist.setOptions({ storage: {
        getItem: async (name) => memory.get(name) as any ?? null,
        setItem: async (name, value) => { memory.set(name, structuredClone(value)); },
        removeItem: async (name) => { memory.delete(name); },
    } });
    useAssetStore.setState({ hydrated: true, assets: [] });
    store.setState({ hydrated: true, busy: false, settings: settings(), messages: [], jobs: [], activeConversationId: "initial-conversation", conversations: [], draft: { prompt: "", attachments: [] }, persistenceError: null });
    remember(spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        expect(String(input)).toEndWith("/api/home/agent");
        agentBodies.push(JSON.parse(String(init?.body)));
        return Response.json(plan);
    }));
    remember(spyOn(imageApi, "requestGeneration").mockResolvedValue([{ id: "img", dataUrl: "data:image/png;base64,fixture" }]));
    remember(spyOn(imageApi, "requestEdit").mockResolvedValue([{ id: "img", dataUrl: "data:image/png;base64,fixture" }]));
    remember(spyOn(imageStorage, "uploadImage").mockResolvedValue({ url: "blob:output-image", storageKey: "image:output", width: 1024, height: 576, bytes: 128, mimeType: "image/png" }));
    remember(spyOn(videoApi, "createVideoGenerationTask").mockResolvedValue(task));
    remember(spyOn(videoApi, "waitForVideoGenerationTask").mockResolvedValue({ blob: new Blob(["video-fixture"], { type: "video/mp4" }) }));
    remember(spyOn(videoApi, "storeGeneratedVideo").mockResolvedValue({ url: "blob:output-video", storageKey: "video:output", width: 1280, height: 736, bytes: 128, mimeType: "video/mp4" }));
    remember(spyOn(videoApi, "cancelVideoGenerationTask").mockResolvedValue(undefined));
});

afterEach(async () => {
    await flushAssetPersistence();
    for (const spy of spies.splice(0).reverse()) spy.mockRestore();
    useAssetStore.persist.setOptions({ storage: originalAssetStorage });
});

afterAll(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

test("默认UI契约及图片长边、视频短边实际尺寸", () => {
    expect(home.DEFAULT_HOME_SETTINGS).toEqual({ kind: "chat", imageModel: "qwen21", videoMode: "text", frameMode: "both", ratio: "16:9", resolution: 1024, seconds: 5 });
    expect(home.homeOutputSize(settings())).toBe("1024x576");
    expect(home.homeOutputSize(settings({ resolution: 512 }))).toBe("512x288");
    expect(home.homeOutputSize(settings({ resolution: 2048, ratio: "9:16" }))).toBe("1152x2048");
    expect(home.homeOutputSize(settings({ kind: "video", resolution: 1080 }))).toBe("1920x1088");
    expect(home.homeOutputSize(settings({ kind: "video", resolution: 1080, ratio: "1:1" }))).toBe("1088x1088");
    for (const ratio of ["1:1", "2:3", "3:2", "16:9", "9:16", "4:3", "3:4", "21:9", "9:21", "3:1"]) {
        for (const resolution of [480, 720, 1080]) {
            const [w, h] = home.homeOutputSize(settings({ kind: "video", resolution, ratio })).split("x").map(Number);
            expect(w * h).toBeLessThanOrEqual(1920 * 1088);
            expect(w % 32).toBe(0);
            expect(h % 32).toBe(0);
        }
    }
});

test("参数非法及媒体超限明确拒绝，不截断参考", () => {
    expect(home.validateHomeRequest(settings(), [])).toBeNull();
    for (const patch of [{ ratio: "0:1" }, { ratio: "4:1" }, { resolution: 999 }, { seconds: 1 }, { seconds: 5.5 }, { seconds: 31 }, { imageModel: "unknown" }]) expect(home.validateHomeRequest(settings(patch as Partial<HomeSettings>), [])).not.toBeNull();
    expect(home.validateHomeRequest(settings({ imageModel: "krea2" }), [attachment("image")])).toContain("仅支持文本");
    expect(home.validateHomeRequest(settings(), [attachment("audio")])).toContain("仅支持图片");
    expect(home.validateHomeRequest(settings(), Array.from({ length: 4 }, (_, i) => attachment("image", i)))).toContain("3 张");
    const video = settings({ kind: "video", resolution: 720 });
    expect(home.validateHomeRequest(video, [attachment("image")])).toContain("不使用附件");
    expect(home.validateHomeRequest({ ...video, videoMode: "frames" }, [attachment("image")])).toContain("2 张");
    expect(home.validateHomeRequest({ ...video, videoMode: "frames", frameMode: "last" }, [attachment("image")])).toBeNull();
    expect(home.validateHomeRequest({ ...video, videoMode: "reference" }, [])).toContain("至少");
    expect(home.validateHomeRequest({ ...video, videoMode: "reference" }, [attachment("audio")])).toBeNull();
    expect(home.validateHomeRequest({ ...video, videoMode: "reference" }, [attachment("video"), attachment("video", 1)])).toContain("1 段视频");
});

test("本地模型与工作流锁隔离云通道、插件脚本、残留参数和LoRA", () => {
    const polluted: AiConfig = { ...config, model: "cloud::other", imageModel: "cloud::other", videoModel: "cloud::other", systemPrompt: "遗留系统词", referenceAcceleration: true, params: { loras: [{ name: "bad" }], unet: "other", steps: 99 }, channels: [{ id: "local-gateway", name: "伪本地", baseUrl: "https://fixture.invalid", apiKey: "secret", apiFormat: "gemini", models: [{ name: home.HOME_VIDEO_WORKFLOW, capability: "video", script: "throw 1" }] }] };
    const chosen = settings({ kind: "video", resolution: 1080, videoMode: "frames", frameMode: "last", seconds: 8 });
    const locked = home.homeGenerationConfig(polluted, chosen);
    const resolved = resolveModelRequestConfig(locked, locked.model);
    expect(resolved.baseUrl).not.toContain("fixture.invalid");
    expect(resolved.model).toBe(home.HOME_VIDEO_WORKFLOW);
    expect(resolved.apiKey).toBe("local");
    expect(locked.channels[0].models.some((model) => model.script)).toBe(false);
    expect(locked.params).toEqual({ unet: home.HOME_VIDEO_MODEL, loras: [] });
    expect(locked).toMatchObject({ frameMode: "last", videoMode: "frames", videoSeconds: "8", size: "1920x1088", referenceAcceleration: false, systemPrompt: "" });
    expect(home.homeGenerationConfig(polluted, settings({ imageModel: "krea2" })).model).toBe("local-gateway::image-krea2-turbo");
    const edit = home.homeGenerationConfig(polluted, settings(), [attachment("image")]);
    expect(edit).toMatchObject({ model: "local-gateway::image-qwen21", imageMode: "edit", params: { resolution: 1024, editCanvasSize: "1024x576", loras: [] } });
});

test("附件转换保留顺序与type，storageKey优先于失效blob", () => {
    const refs = home.homeReferences([{ ...attachment("image"), storageKey: "image:saved" }, attachment("video"), attachment("audio")]);
    expect(refs.images[0]).toMatchObject({ storageKey: "image:saved", dataUrl: "", type: "image/png" });
    expect(refs.videos[0].type).toBe("video/mp4");
    expect(refs.audios[0].type).toBe("audio/mpeg");
});

test("恢复仅轮询已有视频ID，图片和planning明确失败", () => {
    const video = job({ settings: settings({ kind: "video", resolution: 720 }), task });
    const recovered = home.recoverHomeJobs([job(), video, { ...video, id: "plan", status: "planning" }, { ...video, id: "wrong", task: { ...task, model: "cloud::unknown" } }]);
    expect(recovered.map((item) => item.status)).toEqual(["failed", "queued", "failed", "failed"]);
    expect(recovered[0].error).toContain("未自动重新采样");
    expect(home.recoverHomeJobs(Array.from({ length: 60 }, () => job()))).toHaveLength(60);
});

test("归档键为generationId和outputIndex，不跨来源去重", () => {
    const assets = [{ id: "old", source: "canvas", metadata: { generationId: "same", outputIndex: 0 } }, { id: "actual", source: "home-agent", metadata: { generationId: "same", outputIndex: 0 } }];
    expect(home.findHomeOutput(assets, "same", 0)?.id).toBe("actual");
    expect(home.findHomeOutput(assets, "same", 1)).toBeUndefined();
});

test("Agent不生成时只回复，不调用任何采样API", async () => {
    plan = { ...plan, generate: false, reply: "需要什么画风？", prompt: "" };
    await store.getState().submit("先讨论构图", [], config);
    expect(agentBodies[0]).toMatchObject({ prompt: "先讨论构图", engine: "local", settings: settings(), attachments: [] });
    expect(imageApi.requestGeneration).not.toHaveBeenCalled();
    expect(videoApi.createVideoGenerationTask).not.toHaveBeenCalled();
    expect(store.getState().jobs[0]).toMatchObject({ status: "completed", assetIds: [] });
    expect(store.getState().messages.at(-1)?.content).toBe("需要什么画风？");
});

test("提交同步guard防双击，设置变化不改已提交快照", async () => {
    const gate = deferred<Response>();
    remember(spyOn(globalThis, "fetch").mockImplementation(async () => gate.promise));
    const first = store.getState().submit("小屋", [], config);
    const second = store.getState().submit("重复小屋", [], config);
    store.getState().setSettings({ imageModel: "krea2", ratio: "1:1" });
    gate.resolve(Response.json(plan));
    await Promise.all([first, second]);
    expect(store.getState().jobs).toHaveLength(1);
    expect(store.getState().jobs[0].settings).toEqual(settings());
    expect(imageApi.requestGeneration).toHaveBeenCalledTimes(1);
    expect(imageApi.requestGeneration).toHaveBeenCalledWith(expect.objectContaining({ model: "local-gateway::image-qwen21", size: "1024x576" }), plan.prompt, expect.anything());
    expect(store.getState().busy).toBe(false);
});

test("成功保存资产才完成，元数据不带配置或附件URL", async () => {
    await store.getState().submit("山间小屋", [attachment("image")], config);
    const [asset] = useAssetStore.getState().assets;
    expect(imageApi.requestEdit).toHaveBeenCalledTimes(1);
    expect(store.getState().jobs[0]).toMatchObject({ status: "completed", assetIds: [asset.id] });
    expect(asset).toMatchObject({ source: "home-agent", tags: ["AI生成"], metadata: { outputIndex: 0, prompt: plan.prompt, model: "local-gateway::image-qwen21", settings: settings() } });
    expect(JSON.stringify(asset.metadata)).not.toContain("blob:");
    expect(agentBodies[0].attachments).toEqual([{ kind: "image", name: "参考0" }]);
    expect(agentBodies[0].cloudApi).toBeUndefined();
});

test("资产hydration前不上传不写目录", async () => {
    useAssetStore.setState({ hydrated: false });
    const requested = deferred<void>();
    remember(spyOn(imageApi, "requestGeneration").mockImplementation(async () => { requested.resolve(); return [{ id: "img", dataUrl: "data:image/png;base64,fixture" }]; }));
    const pending = store.getState().submit("等待资产", [], config);
    await requested.promise;
    await Promise.resolve();
    expect(imageStorage.uploadImage).not.toHaveBeenCalled();
    expect(useAssetStore.getState().assets).toHaveLength(0);
    useAssetStore.setState({ hydrated: true });
    await pending;
    expect(store.getState().jobs[0].status).toBe("completed");
});

test("多轮history包含原始主题和编译提示词，不冒充图像内容", async () => {
    await store.getState().submit("画一间山间小屋", [], config);
    await store.getState().submit("保持主题，把它改为夜景", [], config);
    const history = JSON.stringify(agentBodies[1].history);
    expect(history).toContain("山间小屋");
    expect(history).toContain(plan.prompt);
    expect(history).toContain("不代表当前已提供参考素材");
    expect(history).not.toContain("blob:");
});

test("长对话裁剪到后端预算，同时保留最近主题", async () => {
    store.setState({ messages: Array.from({ length: 80 }, (_, index) => ({ id: String(index), role: index % 2 ? "assistant" : "user", content: `${index}最近主题${"山".repeat(1000)}`, createdAt: "" })) });
    plan = { ...plan, generate: false, prompt: "" };
    await store.getState().submit("改成夜景", [], config);
    const history = agentBodies[0].history as Array<{ content: string }>;
    expect(history.length).toBeLessThanOrEqual(20);
    expect(history.at(-1)?.content).toStartWith("79最近主题");
    expect(history.reduce((sum, item) => sum + item.content.length, "改成夜景".length)).toBeLessThanOrEqual(16000);
    expect(history.every((item) => item.content.length <= 8000)).toBe(true);
});

test("云引擎缺配置明确失败，不回落本地或开始采样", async () => {
    await store.getState().submit("小屋", [], { ...config, promptApiEngine: "cloud", promptCloudApis: [] });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(imageApi.requestGeneration).not.toHaveBeenCalled();
    expect(store.getState().jobs[0].status).toBe("failed");
    expect(store.getState().jobs[0].error).toContain("不会自动切换");
});

test("云配置仅发Agent，错误保留原意但密钥从消息和持久化移除", async () => {
    const api = { id: "cloud", name: "测试", baseUrl: "https://fixture.invalid", apiKey: "secret-key-123", model: "test", apiFormat: "openai" as const };
    remember(spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        agentBodies.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: false, error: `配额不足 ${api.apiKey}` }, { status: 429 });
    }));
    await store.getState().submit("小屋", [], { ...config, promptApiEngine: "cloud", promptCloudApiId: "cloud", promptCloudApis: [api] });
    expect(agentBodies[0]).toMatchObject({ engine: "cloud", cloudApi: api });
    expect(store.getState().jobs[0].error).toBe("配额不足 [已隐藏密钥]");
    const saved = JSON.stringify(store.persist.getOptions().partialize!(store.getState()));
    expect(saved).not.toContain(api.apiKey);
    expect(saved).not.toContain("cloudApi");
    expect(saved).not.toContain("config");
});

test("生成空结果、归档错误、Agent格式错误均明确失败", async () => {
    remember(spyOn(imageApi, "requestGeneration").mockResolvedValue([]));
    await store.getState().submit("小屋", [], config);
    expect(store.getState().jobs[0].error).toContain("没有返回有效产物");
    remember(spyOn(imageApi, "requestGeneration").mockResolvedValue([{ id: "img", dataUrl: "data:image/png;base64,fixture" }]));
    remember(spyOn(imageStorage, "uploadImage").mockRejectedValue(new Error("磁盘已满")));
    await store.getState().submit("小屋2", [], config);
    expect(store.getState().jobs[0].error).toBe("磁盘已满");
    remember(spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true, generate: true, reply: "空提示词", prompt: "" })));
    await store.getState().submit("小屋3", [], config);
    expect(store.getState().jobs[0].error).toContain("返回格式无效");
});

test("视频task ID在轮询前持久化，完整视频归档后完成", async () => {
    store.getState().setSettings({ kind: "video", resolution: 720 });
    remember(spyOn(videoApi, "waitForVideoGenerationTask").mockImplementation(async () => {
        const stored = JSON.parse(persisted.get("infinite-canvas:home_generation")!);
        expect(stored.state.jobs[0].task).toEqual(task);
        return { blob: new Blob(["video"], { type: "video/mp4" }) };
    }));
    await store.getState().submit("山间小屋视频", [], config);
    expect(store.getState().jobs[0].status).toBe("completed");
    expect(useAssetStore.getState().assets[0].kind).toBe("video");
    expect(videoApi.createVideoGenerationTask).toHaveBeenCalledTimes(1);
});

test("刷新恢复视频且已归档时去重，不重新采样或重复下载", async () => {
    const previous = job({ settings: settings({ kind: "video", resolution: 720 }), task });
    const assetId = useAssetStore.getState().addAsset({ kind: "video", title: "已保存", source: "home-agent", coverUrl: "", tags: ["AI生成"], metadata: { generationId: previous.id, outputIndex: 0 }, data: { url: "blob:saved", storageKey: "video:saved", width: 1280, height: 736, bytes: 100, mimeType: "video/mp4" } });
    await flushAssetPersistence();
    store.setState({ jobs: [previous] });
    await store.getState().resume(config);
    expect(store.getState().jobs[0]).toMatchObject({ status: "completed", assetIds: [assetId] });
    expect(videoApi.createVideoGenerationTask).not.toHaveBeenCalled();
    expect(videoApi.waitForVideoGenerationTask).not.toHaveBeenCalled();
    expect(useAssetStore.getState().assets).toHaveLength(1);
});

test("停止视频传播user-stop并显式远程取消，不假完成", async () => {
    store.getState().setSettings({ kind: "video", resolution: 720 });
    const polling = deferred<void>();
    let reason: unknown;
    remember(spyOn(videoApi, "waitForVideoGenerationTask").mockImplementation(async (_config, _task, options) => {
        polling.resolve();
        return new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => { reason = options.signal!.reason; reject(new DOMException("停止", "AbortError")); }, { once: true }));
    }));
    const pending = store.getState().submit("视频", [], config);
    await polling.promise;
    store.getState().stop();
    await pending;
    expect(reason).toBe("user-stop");
    expect(videoApi.cancelVideoGenerationTask).toHaveBeenCalledWith(expect.objectContaining({ model: task.model }), task);
    expect(store.getState().jobs[0].status).toBe("cancelled");
    expect(videoApi.storeGeneratedVideo).not.toHaveBeenCalled();
});

test("视频取消失败报告原始原因而不谎报已停止", async () => {
    const previous = job({ settings: settings({ kind: "video", resolution: 720 }), task });
    store.setState({ jobs: [previous] });
    remember(spyOn(videoApi, "cancelVideoGenerationTask").mockRejectedValue(new Error("网关不可达")));
    const done = deferred<void>();
    const unsubscribe = store.subscribe((state) => { if (state.jobs[0]?.status === "failed" && !state.busy) done.resolve(); });
    store.getState().stop();
    await done.promise;
    unsubscribe();
    expect(store.getState().jobs[0].error).toContain("远端取消未确认：网关不可达");
});

test("资产目录未持久化时不能标完成", async () => {
    useAssetStore.persist.setOptions({ storage: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} } });
    await store.getState().submit("小屋", [], config);
    expect(useAssetStore.getState().assets).toHaveLength(1);
    expect(store.getState().jobs[0].status).toBe("failed");
    expect(store.getState().jobs[0].error).toContain("资产目录未能保存");
});

test("恢复未归档视频只轮询任务，不重新调用Agent或采样", async () => {
    const previous = job({ settings: settings({ kind: "video", resolution: 720 }), task });
    store.setState({ jobs: [previous] });
    await store.getState().resume(config);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(videoApi.createVideoGenerationTask).not.toHaveBeenCalled();
    expect(videoApi.waitForVideoGenerationTask).toHaveBeenCalledTimes(1);
    expect(store.getState().jobs[0].status).toBe("completed");
});

test("创建视频时停止，迟到ID仍保存并发送远端取消", async () => {
    store.getState().setSettings({ kind: "video", resolution: 720 });
    const creating = deferred<void>();
    const created = deferred<typeof task>();
    remember(spyOn(videoApi, "createVideoGenerationTask").mockImplementation(async (_config, _prompt, _refs, options) => {
        expect(options?.signal).toBeUndefined();
        creating.resolve();
        return created.promise;
    }));
    const pending = store.getState().submit("视频", [], config);
    await creating.promise;
    store.getState().stop();
    created.resolve(task);
    await pending;
    expect(store.getState().jobs[0]).toMatchObject({ status: "cancelled", task });
    expect(videoApi.cancelVideoGenerationTask).toHaveBeenCalledTimes(1);
    expect(videoApi.waitForVideoGenerationTask).not.toHaveBeenCalled();
});

test("停止planning阻断后续采样", async () => {
    const requesting = deferred<void>();
    remember(spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        requesting.resolve();
        return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("停止", "AbortError")), { once: true }));
    }));
    const pending = store.getState().submit("小屋", [], config);
    await requesting.promise;
    store.getState().stop();
    await pending;
    expect(imageApi.requestGeneration).not.toHaveBeenCalled();
    expect(store.getState().jobs[0].status).toBe("cancelled");
});

test("持久化不裁剪有效任务消息，且只保留白名单字段", () => {
    store.setState({ jobs: Array.from({ length: 55 }, (_, index) => job({ id: String(index) })), messages: Array.from({ length: 85 }, (_, index) => ({ id: String(index), role: "user", content: "blob:temporary", createdAt: "" })) });
    const saved = store.persist.getOptions().partialize!(store.getState()) as any;
    expect(saved.jobs).toHaveLength(55);
    expect(saved.messages).toHaveLength(85);
    expect(saved.messages[0].id).toBe("0");
    expect(JSON.stringify(saved)).not.toContain("blob:");
    expect(saved.busy).toBeUndefined();
    expect(saved.hydrated).toBeUndefined();
});

const streamedStep = (patch: Partial<HomeStep> = {}): HomeStep => ({ id: "understand", kind: "skill", title: "理解需求", status: "running", startedAt: "2026-11-26T00:00:00.000Z", ...patch });
function ndjson(events: unknown[], byteChunks = 3) {
    const bytes = new TextEncoder().encode(events.map((event) => JSON.stringify(event)).join("\r\n"));
    return new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += byteChunks) controller.enqueue(bytes.slice(i, i + byteChunks)); controller.close(); } }), { headers: { "content-type": "application/x-ndjson; charset=utf-8" } });
}

test("普通 chat 忽略恶意 generate=true，双重禁止配置和模型 fallback", async () => {
    store.getState().setSettings({ kind: "chat" });
    expect(home.homeOutputSize(store.getState().settings)).toBe("");
    expect(() => home.homeModelValue(store.getState().settings)).toThrow("禁止");
    expect(() => home.homeGenerationConfig(config, store.getState().settings)).toThrow("禁止");
    await store.getState().submit("只讨论，不生成", [], config);
    expect(store.getState().messages).toHaveLength(2);
    expect(store.getState().messages[1]).toMatchObject({ role: "assistant", prompt: plan.prompt, assetIds: [] });
    expect(store.getState().jobs[0].status).toBe("completed");
    expect(imageApi.requestGeneration).not.toHaveBeenCalled();
    expect(imageApi.requestEdit).not.toHaveBeenCalled();
    expect(videoApi.createVideoGenerationTask).not.toHaveBeenCalled();
});

test("chat 只校验素材，拒绝音频且新对话重置模式", async () => {
    expect(home.validateHomeRequest(settings({ kind: "chat", resolution: 999, ratio: "bad" }), [])).toBeNull();
    expect(home.validateHomeRequest(settings({ kind: "chat" }), [attachment("audio")])).toContain("当前不支持音频分析");
    expect(home.validateHomeRequest(settings({ kind: "chat" }), Array.from({ length: 4 }, (_, i) => attachment("video", i)))).toContain("3 个");
    store.getState().clearMessages();
    expect(store.getState().settings.kind).toBe("chat");
    await expect(store.getState().submit("听听音频", [attachment("audio")], config)).rejects.toThrow("当前不支持音频分析");
    expect(globalThis.fetch).not.toHaveBeenCalled();
});

test("反推 prompt 不生成且带入历史，不把旧 job 初始需求当编译结果", async () => {
    store.getState().setSettings({ kind: "chat" });
    store.setState({ jobs: [job({ id: "legacy", prompt: "未编译初始需求", status: "completed" })], messages: [{ id: "legacy-reply", role: "assistant", content: "先讨论", createdAt: "", jobId: "legacy" }] });
    plan = { ok: true, generate: false, reply: "完成画面反推。", prompt: "反推得到的真实提示词" };
    await store.getState().submit("帮我反推", [], config);
    expect(JSON.stringify(agentBodies[0].history)).not.toContain("未编译初始需求");
    expect(store.getState().messages.at(-1)?.prompt).toBe(plan.prompt);
    await store.getState().submit("把这个提示词改成夜景", [], config);
    expect(JSON.stringify(agentBodies[1].history)).toContain(plan.prompt);
    expect(imageApi.requestGeneration).not.toHaveBeenCalled();
});

test("NDJSON 解析支持中文 UTF8 字节分割、CRLF 和末行无换行", async () => {
    const steps: HomeStep[] = [];
    const result = await home.readHomeAgentResponse(ndjson([{ type: "step", step: streamedStep() }, { type: "step", step: streamedStep({ status: "completed" }) }, { type: "result", ...plan }], 1), new AbortController().signal, (step) => steps.push(step));
    expect(steps.map((step) => step.status)).toEqual(["running", "completed"]);
    expect(steps[0].title).toBe("理解需求");
    expect(result).toEqual({ reply: plan.reply, generate: true, prompt: plan.prompt });
    expect(steps[1].finishedAt).toBeDefined();
});

test("NDJSON 错误、断流、无效事件不得启动生成", async () => {
    for (const events of [
        [{ type: "step", step: streamedStep() }],
        [{ type: "error", error: { message: "云端额度不足", code: "quota" } }],
        [{ type: "step", step: { ...streamedStep(), status: "invented" } }],
        [{ type: "result", ...plan }, { type: "result", ...plan }],
    ]) {
        await expect(home.readHomeAgentResponse(ndjson(events), new AbortController().signal, () => {})).rejects.toThrow();
    }
    remember(spyOn(globalThis, "fetch").mockResolvedValue(ndjson([{ type: "step", step: streamedStep() }, { type: "error", error: { message: "云端额度不足", code: "quota" } }])));
    await store.getState().submit("出错", [], config);
    expect(store.getState().jobs[0].error).toContain("云端额度不足");
    expect(store.getState().messages).toHaveLength(2);
    expect(store.getState().messages[1].steps?.every((step) => step.status !== "running")).toBe(true);
    expect(store.getState().messages[1].steps?.find((step) => step.id === "agent:understand")?.status).toBe("failed");
    expect(imageApi.requestGeneration).not.toHaveBeenCalled();
});

test("真实流式步骤在结果前可见，取消关闭 reader 且所有 active steps 收口", async () => {
    let cancelled = false;
    const observed = deferred<void>();
    remember(spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        expect(new Headers(init?.headers).get("Accept")).toBe("application/x-ndjson");
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: "step", step: streamedStep() }) + "\n")); }, cancel() { cancelled = true; } }), { headers: { "content-type": "application/x-ndjson" } });
    }));
    const unsubscribe = store.subscribe((state) => { if (state.messages.at(-1)?.steps?.some((step) => step.id === "agent:understand")) observed.resolve(); });
    const pending = store.getState().submit("开始理解", [], config);
    await observed.promise;
    expect(store.getState().messages.at(-1)?.steps?.some((step) => step.status === "running")).toBe(true);
    store.getState().stop();
    await pending;
    unsubscribe();
    expect(cancelled).toBe(true);
    expect(store.getState().jobs[0].status).toBe("cancelled");
    expect(store.getState().messages).toHaveLength(2);
    expect(store.getState().messages.at(-1)?.steps?.every((step) => step.status === "cancelled")).toBe(true);
    expect(imageApi.requestGeneration).not.toHaveBeenCalled();
});

test("回复与提示词分开保存，续聊上下文只带一份完整提示词", async () => {
    store.getState().setSettings({ kind: "chat" });
    const compiled = "A quiet wooden cabin, soft morning mist, golden sunlight.";
    plan = { ok: true, generate: false, reply: `保留晨雾与暖色光线。\n\n提示词：\n\n${compiled}`, prompt: compiled };
    await store.getState().submit("反推", [], config);
    expect(store.getState().messages[1].content).toBe("保留晨雾与暖色光线。");
    expect(store.getState().messages[1].prompt).toBe(compiled);
    await store.getState().submit("继续讨论", [], config);
    expect(JSON.stringify(agentBodies[1].history).split(compiled)).toHaveLength(2);
});

test("视频分析声明模型已经给出时不重复追加", async () => {
    store.getState().setSettings({ kind: "chat" });
    plan = { ok: true, generate: false, reply: `可见树林。\n\n${media.HOME_VIDEO_VISUAL_NOTICE}`, prompt: "" };
    await store.getState().submit("分析视频", [attachment("video")], config);
    expect(store.getState().messages[1].content.split(media.HOME_VIDEO_VISUAL_NOTICE)).toHaveLength(2);
});

test("每轮只一条 assistant，实际采样与归档步骤成功后才完成", async () => {
    const reported = deferred<void>();
    const result = deferred<Array<{ id: string; dataUrl: string }>>();
    remember(spyOn(imageApi, "requestGeneration").mockImplementation(async (_config, _prompt, options) => {
        stepProgress.publishStepProgress(options?.signal, { step: 2, total: 8 });
        reported.resolve();
        return result.promise;
    }));
    const pending = store.getState().submit("山间小屋", [], config);
    await reported.promise;
    expect(store.getState().messages).toHaveLength(2);
    expect(store.getState().messages[1].steps?.find((step) => step.id === "local:sampling")).toMatchObject({ status: "running", detail: "采样步骤 2/8" });
    expect(store.getState().messages[1].steps?.some((step) => step.id === "local:archive")).toBe(false);
    result.resolve([{ id: "img", dataUrl: "data:image/png;base64,fixture" }]);
    await pending;
    const assistant = store.getState().messages[1];
    expect(store.getState().messages).toHaveLength(2);
    expect(assistant.prompt).toBe(plan.prompt);
    expect(assistant.assetIds).toEqual(store.getState().jobs[0].assetIds);
    expect(assistant.steps?.every((step) => step.status === "completed")).toBe(true);
});

test("服务端未闭合步骤不能伪造完成，最终结果后收口为 cancelled", async () => {
    store.getState().setSettings({ kind: "chat" });
    remember(spyOn(globalThis, "fetch").mockResolvedValue(ndjson([{ type: "step", step: streamedStep() }, { type: "result", ...plan, generate: false }])));
    await store.getState().submit("讨论", [], config);
    expect(store.getState().messages[1].steps?.find((step) => step.id === "agent:understand")?.status).toBe("cancelled");
    expect(store.getState().jobs[0].status).toBe("completed");
});

test("chat 真实媒体载荷只发 visual，视频明确告知无声音", async () => {
    store.getState().setSettings({ kind: "chat" });
    const refs = [attachment("video")];
    const visual = [{ dataUrl: "data:image/jpeg;base64,fixture", time: 0.5 }];
    remember(spyOn(media, "prepareHomeAttachments").mockResolvedValue({ attachments: refs, agentAttachments: [{ kind: "video", name: refs[0].name, visual }] }));
    plan = { ...plan, generate: false, prompt: "反推视频画面" };
    await store.getState().submit("反推视频", refs, config);
    expect(agentBodies[0].attachments).toEqual([{ kind: "video", name: refs[0].name, visual }]);
    expect(JSON.stringify(agentBodies[0].attachments)).not.toContain("blob:");
    expect(store.getState().messages[0].attachments).toEqual(refs);
    expect(store.getState().messages[1].content).toContain("不分析声音或音轨");
    expect(store.getState().messages[1].prompt).toBe("反推视频画面");
});

test("持久化附件白名单移除密钥、配置、visual、base64 和临时 URL", async () => {
    const refs = [{ ...attachment("image"), name: "ref-secret-key-123.png", url: "data:image/png;base64,sensitive", apiKey: "secret-key-123", config, visual: [{ dataUrl: "data:image/jpeg;base64,sensitive" }] }];
    await store.getState().submit("画小屋", refs, { ...config, apiKey: "secret-key-123" });
    const saved = store.persist.getOptions().partialize!(store.getState()) as any;
    expect(saved.messages[0].attachments[0]).toEqual({ id: "image-0", kind: "image", name: "ref-[已隐藏密钥].png", url: "", storageKey: "image:fixture-0", mimeType: "image/png" });
    expect(saved.messages[1].prompt).toBe(plan.prompt);
    expect(saved.messages[1].assetIds).toHaveLength(1);
    const serialized = JSON.stringify(saved);
    for (const forbidden of ["secret-key-123", "data:image", "blob:", '"config"', '"visual"', '"apiKey"']) expect(serialized).not.toContain(forbidden);
});

test("版本升级强制旧选择回 chat，不修改旧任务 settings，刷新不保留 running steps", async () => {
    const previous = job({ settings: settings({ kind: "video", resolution: 720 }), task });
    const legacy = { settings: settings({ kind: "image" }), jobs: [previous], messages: [{ id: "reply", role: "assistant", content: "处理中", createdAt: "", jobId: previous.id, steps: [streamedStep()] }] };
    const migrated = await store.persist.getOptions().migrate!(legacy, 0) as any;
    expect(migrated.settings.kind).toBe("chat");
    expect(migrated.jobs[0].settings.kind).toBe("video");
    const merged = store.persist.getOptions().merge!(migrated, store.getState());
    expect(merged.messages[0].steps?.[0]).toMatchObject({ status: "cancelled", finishedAt: expect.any(String) });
    expect(merged.jobs[0].status).toBe("queued");
    expect(store.persist.getOptions().merge!({ ...legacy, settings: settings({ kind: "video" }) }, store.getState()).settings.kind).toBe("video");
});

test("长回复后仍保留反推提示词上下文", async () => {
    store.getState().setSettings({ kind: "chat" });
    plan = { ok: true, generate: false, reply: "长回复".repeat(3500), prompt: "关键反推提示词" };
    await store.getState().submit("反推", [], config);
    await store.getState().submit("继续修改", [], config);
    expect(JSON.stringify(agentBodies[1].history)).toContain("关键反推提示词");
    expect(agentBodies[1].history.every((message: { content: string }) => message.content.length <= 8000)).toBe(true);
});

test("保存输入素材失败时停止Agent调用与采样，步骤标为失败", async () => {
    remember(spyOn(media, "prepareHomeAttachments").mockRejectedValue(new Error("输入素材未能保存")));
    await store.getState().submit("使用图片", [attachment("image")], config);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(imageApi.requestEdit).not.toHaveBeenCalled();
    expect(store.getState().messages).toHaveLength(2);
    expect(store.getState().messages[1].steps).toEqual([expect.objectContaining({ id: "local:attachments", status: "failed", finishedAt: expect.any(String) })]);
});

test("视频恢复复用既有 assistant，不重复追加资产消息", async () => {
    const previous = job({ settings: settings({ kind: "video", resolution: 720 }), task });
    store.setState({ jobs: [previous], messages: [{ id: "original-assistant", role: "assistant", content: "视频方案", prompt: "视频提示词", createdAt: "", jobId: previous.id, steps: [streamedStep()] }] });
    await store.getState().resume(config);
    await store.getState().resume(config);
    expect(store.getState().messages).toHaveLength(1);
    expect(store.getState().messages[0]).toMatchObject({ id: "original-assistant", prompt: "视频提示词", assetIds: store.getState().jobs[0].assetIds });
    expect(store.getState().messages[0].content).toBe("视频方案"); // 归档确认只出现在产物区域，不再追加正文。
    expect(store.getState().messages[0].steps?.every((step) => step.status !== "running")).toBe(true);
    expect(videoApi.createVideoGenerationTask).not.toHaveBeenCalled();
});

function refreshHome() {
    const saved = store.persist.getOptions().partialize!(store.getState());
    store.setState(store.persist.getOptions().merge!(structuredClone(saved), store.getState()));
    return saved;
}

async function flushHome() {
    await store.persist.getOptions().storage!.setItem("infinite-canvas:home_generation", {
        state: store.persist.getOptions().partialize!(store.getState()), version: 2,
    });
}

for (const version of [0, 1]) test(`旧版本 ${version} 的单会话迁移为可查看续聊的历史，保留完整内容`, async () => {
    const originalSettings = settings({ kind: "video", resolution: 720, videoMode: "frames" });
    const refs = [attachment("image"), { ...attachment("image"), id: "tail" }];
    const previous = job({ settings: originalSettings, status: "completed", assetIds: ["saved-video"], task });
    const legacy = {
        settings: originalSettings, jobs: [previous],
        messages: [
            { id: "legacy-user", role: "user", content: "请保留旧主题", createdAt: previous.createdAt, attachments: refs },
            { id: "legacy-assistant", role: "assistant", content: "旧回复", prompt: "旧提示词", createdAt: previous.createdAt, jobId: previous.id, assetIds: ["saved-video"], steps: [streamedStep({ status: "completed" })] },
        ],
    };
    const migrated = await store.persist.getOptions().migrate!(legacy, version);
    store.setState(store.persist.getOptions().merge!(migrated, store.getState()));
    const id = store.getState().activeConversationId;
    expect(store.persist.getOptions().version).toBe(2);
    expect(homeConversationList(store.getState())).toHaveLength(1);
    expect(homeConversationList(store.getState())[0].title).toBe("请保留旧主题");
    expect(store.getState().settings.kind).toBe(version === 0 ? "chat" : "video");
    expect(store.getState().jobs[0]).toEqual(previous);
    expect(store.getState().messages[0].attachments?.map((item) => item.storageKey)).toEqual([refs[0].storageKey, refs[0].storageKey]);
    expect(structuredClone(store.getState().messages[1])).toMatchObject({ prompt: "旧提示词", assetIds: ["saved-video"], steps: [expect.objectContaining({ status: "completed" })] });
    expect(store.getState().newConversation()).toBe(true);
    expect(store.getState().selectConversation(id)).toBe(true);
    store.getState().setSettings({ kind: "chat" });
    await store.getState().submit("接着讨论", [], config);
    expect(JSON.stringify(agentBodies[0].history)).toContain("旧主题");
    expect(JSON.stringify(agentBodies[0].history)).toContain("旧提示词");
    expect(videoApi.createVideoGenerationTask).not.toHaveBeenCalled();
});

test("A 新建 B 再恢复 A，续聊 history 与模式只来自所选会话", async () => {
    store.getState().setSettings({ kind: "chat", ratio: "1:1" });
    const a = store.getState().activeConversationId;
    await store.getState().submit("甲会话的独有主题", [], config);
    const aMessages = structuredClone(store.getState().messages);
    expect(store.getState().newConversation()).toBe(true);
    const b = store.getState().activeConversationId;
    expect(b).not.toBe(a);
    expect(store.getState().settings).toEqual(home.DEFAULT_HOME_SETTINGS);
    await store.getState().submit("乙会话的独有主题", [], config);
    expect(agentBodies[1].history).toEqual([]);
    const fetchCount = agentBodies.length;
    expect(store.getState().selectConversation(a)).toBe(true);
    expect(store.getState().messages).toEqual(aMessages);
    expect(store.getState().settings.ratio).toBe("1:1");
    expect(agentBodies).toHaveLength(fetchCount);
    await store.getState().submit("继续甲会话", [], config);
    expect(JSON.stringify(agentBodies[2].history)).toContain("甲会话的独有主题");
    expect(JSON.stringify(agentBodies[2].history)).not.toContain("乙会话的独有主题");
    expect(homeConversationList(store.getState()).find((item) => item.id === b)?.messages).toHaveLength(2);
    expect(imageApi.requestGeneration).not.toHaveBeenCalled();
    expect(videoApi.createVideoGenerationTask).not.toHaveBeenCalled();
});

test("切换与刷新保留首尾同图、步骤、编译提示词、产物和任务设置", async () => {
    store.getState().setSettings({ kind: "video", resolution: 720, videoMode: "frames" });
    const refs = [attachment("image"), { ...attachment("image"), id: "last-frame" }];
    const id = store.getState().activeConversationId;
    await store.getState().submit("首尾呼应的小屋视频", refs, config);
    const before = store.persist.getOptions().partialize!(store.getState());
    expect(store.getState().newConversation()).toBe(true);
    refreshHome();
    expect(store.getState().selectConversation(id)).toBe(true);
    expect(store.getState().messages).toEqual(before.messages);
    expect(store.getState().jobs).toEqual(before.jobs);
    expect(store.getState().settings).toEqual(before.settings);
    expect(store.getState().messages[0].attachments).toHaveLength(2);
    expect(store.getState().messages[0].attachments?.every((item) => item.url === "" && item.storageKey === refs[0].storageKey)).toBe(true);
    expect(store.getState().messages[1].steps?.every((step) => step.status === "completed")).toBe(true);
    expect(store.getState().messages[1].prompt).toBe(plan.prompt);
    expect(store.getState().messages[1].assetIds).toHaveLength(1);
    await store.getState().resume(config);
    expect(videoApi.createVideoGenerationTask).toHaveBeenCalledTimes(1);
    expect(videoApi.waitForVideoGenerationTask).toHaveBeenCalledTimes(1);
});

test("草稿按会话隔离，修改文字不丢附件，刷新只恢复上传引用且不改模式", () => {
    const a = store.getState().activeConversationId;
    const refs = [attachment("image")];
    store.getState().setSettings({ kind: "video", resolution: 720, videoMode: "frames" });
    store.getState().setDraft({ prompt: "甲草稿", attachments: refs });
    store.getState().setDraft({ prompt: "甲草稿修改" });
    expect(store.getState().draft.attachments).toEqual(refs);
    expect(store.getState().newConversation()).toBe(true);
    const b = store.getState().activeConversationId;
    expect(store.getState().draft).toEqual({ prompt: "", attachments: [] });
    store.getState().setDraft({ prompt: "乙草稿", attachments: [attachment("video")] });
    expect(store.getState().settings.kind).toBe("chat");
    refreshHome();
    expect(store.getState().selectConversation(a)).toBe(true);
    expect(store.getState().draft).toEqual({ prompt: "甲草稿修改", attachments: [{ ...refs[0], url: "" }] });
    expect(store.getState().settings).toMatchObject({ kind: "video", videoMode: "frames" });
    expect(store.getState().selectConversation(b)).toBe(true);
    expect(store.getState().draft).toMatchObject({ prompt: "乙草稿", attachments: [{ kind: "video", url: "", storageKey: "video:fixture-0" }] });
});

test("会话列表去重且当前工作副本优先，浏览不更新时间或排序", async () => {
    store.getState().setSettings({ kind: "chat" });
    const a = store.getState().activeConversationId;
    await store.getState().submit("甲主题".repeat(30), [], config);
    store.getState().newConversation();
    const b = store.getState().activeConversationId;
    await store.getState().submit("乙主题", [], config);
    const conversations = homeConversationList(store.getState()).map((item) => ({ ...item, updatedAt: item.id === a ? "2026-01-01T00:00:00.000Z" : "2026-02-01T00:00:00.000Z" }));
    store.setState({ conversations: [...conversations, { ...conversations.find((item) => item.id === b)!, title: "过时标题", messages: [], jobs: [] }] });
    const before = JSON.stringify(store.getState().conversations);
    const first = homeConversationList(store.getState());
    expect(first.map((item) => item.id)).toEqual([b, a]);
    expect(first[0].title).toBe("乙主题");
    expect(first[0].messages).toHaveLength(2);
    expect(first[1].title).toHaveLength(40);
    expect(homeConversationList(store.getState())).toEqual(first);
    expect(JSON.stringify(store.getState().conversations)).toBe(before);
    expect(store.getState().selectConversation(a)).toBe(true);
    await store.getState().resume(config);
    expect(homeConversationList(store.getState()).map(({ id, updatedAt }) => ({ id, updatedAt }))).toEqual(first.map(({ id, updatedAt }) => ({ id, updatedAt })));
});

test("纯空白新建不堆积会话，clearMessages 兼容归档而不是删除", async () => {
    const first = store.getState().activeConversationId;
    for (let index = 0; index < 5; index++) expect(store.getState().newConversation()).toBe(true);
    expect(store.getState().activeConversationId).toBe(first);
    expect(store.getState().settings.kind).toBe("chat");
    expect(homeConversationList(store.getState())).toHaveLength(0);
    await store.getState().submit("应当保留的消息", [], config);
    store.getState().clearMessages();
    const blank = store.getState().activeConversationId;
    for (let index = 0; index < 5; index++) store.getState().newConversation();
    expect(store.getState().activeConversationId).toBe(blank);
    expect(homeConversationList(store.getState())).toHaveLength(1);
    expect(store.getState().selectConversation(first)).toBe(true);
    expect(store.getState().messages[0].content).toBe("应当保留的消息");
});

test("运行、恢复等待与活跃 job 同步阻止新建切换，不改变任何会话内容", async () => {
    store.getState().setDraft({ prompt: "已归档草稿" });
    const archived = store.getState().activeConversationId;
    store.getState().newConversation();
    const current = store.getState().activeConversationId;
    const gate = deferred<Response>();
    remember(spyOn(globalThis, "fetch").mockImplementation(async () => gate.promise));
    const pending = store.getState().submit("处理中", [], config);
    const snapshot = JSON.stringify(store.persist.getOptions().partialize!(store.getState()));
    expect(store.getState().newConversation()).toBe(false);
    expect(store.getState().selectConversation(archived)).toBe(false);
    store.getState().clearMessages();
    expect(JSON.stringify(store.persist.getOptions().partialize!(store.getState()))).toBe(snapshot);
    gate.resolve(Response.json(plan));
    await pending;
    expect(store.getState().activeConversationId).toBe(current);
    store.setState({ busy: true });
    expect(store.getState().newConversation()).toBe(false);
    expect(store.getState().selectConversation(archived)).toBe(false);
    store.setState({ busy: false, jobs: [job({ settings: settings({ kind: "video", resolution: 720 }), task })] });
    expect(store.getState().newConversation()).toBe(false);
    expect(store.getState().selectConversation(archived)).toBe(false);
    const polling = deferred<void>();
    const result = deferred<{ blob: Blob }>();
    remember(spyOn(videoApi, "waitForVideoGenerationTask").mockImplementation(async () => { polling.resolve(); return result.promise; }));
    const resuming = store.getState().resume(config);
    expect(store.getState().newConversation()).toBe(false);
    expect(store.getState().selectConversation(archived)).toBe(false);
    await polling.promise;
    expect(store.getState().selectConversation(archived)).toBe(false);
    result.resolve({ blob: new Blob(["video"], { type: "video/mp4" }) });
    await resuming;
    expect(store.getState().selectConversation(archived)).toBe(true);
});

test("超过80条消息和50个任务仍可查看与刷新，模型上下文保持20条16k上限", async () => {
    const messages = Array.from({ length: 100 }, (_, index) => ({ id: `message-${index}`, role: index % 2 ? "assistant" as const : "user" as const, content: `历史主题${index}${"长".repeat(1000)}`, createdAt: "2026-11-26T00:00:00.000Z" }));
    const jobs = Array.from({ length: 60 }, (_, index) => job({ id: `job-${index}`, status: "completed" }));
    store.setState({ messages, jobs, settings: settings({ kind: "chat" }) });
    const id = store.getState().activeConversationId;
    store.getState().newConversation();
    refreshHome();
    expect(store.getState().selectConversation(id)).toBe(true);
    expect(store.getState().messages).toEqual(messages);
    expect(store.getState().jobs).toEqual(jobs);
    await store.getState().submit("继续主题", [], config);
    expect(store.getState().messages).toHaveLength(102);
    expect(store.getState().jobs).toHaveLength(61);
    expect(agentBodies[0].history.length).toBeLessThanOrEqual(20);
    expect(agentBodies[0].history.reduce((sum: number, item: { content: string }) => sum + item.content.length, "继续主题".length)).toBeLessThanOrEqual(16000);
    refreshHome();
    expect(store.getState().messages[0]).toEqual(messages[0]);
    expect(store.getState().messages).toHaveLength(102);
});

test("归档会话与草稿持久化仅白名单，不保存config、apiKey、visual或rawURL", () => {
    const polluted = { ...attachment("image"), url: "data:image/png;base64,sensitive", apiKey: "secret-do-not-save", config, visual: [{ dataUrl: "data:image/jpeg;base64,sensitive" }], rawURL: "blob:raw" };
    store.getState().setDraft({ prompt: "草稿 blob:temporary data:image/png;base64,secret", attachments: [polluted] });
    store.getState().setSettings({ ...settings(), apiKey: "secret-do-not-save", config } as HomeSettings);
    const a = store.getState().activeConversationId;
    store.getState().newConversation();
    store.getState().setDraft({ prompt: "当前草稿", attachments: [polluted] });
    const saved = store.persist.getOptions().partialize!(store.getState());
    const archived = saved.conversations.find((item) => item.id === a)!;
    expect(archived.draft.attachments[0]).toEqual({ ...attachment("image"), url: "" });
    expect(saved.draft.attachments[0]).toEqual(archived.draft.attachments[0]);
    const serialized = JSON.stringify(saved);
    for (const forbidden of ["secret-do-not-save", "data:image", "blob:", '"config"', '"apiKey"', '"visual"', '"rawURL"']) expect(serialized).not.toContain(forbidden);
    const current = saved.conversations.find((item) => item.id === saved.activeConversationId)!;
    expect(current.draft).toEqual(saved.draft);
    expect(current.jobs).toEqual(saved.jobs);
    expect(current.messages).toEqual(saved.messages);
    expect(current.settings).toEqual(saved.settings);
});

test("归档中的待恢复视频不跨会话自动轮询或阻止查看，选中后仅恢复旧ID", async () => {
    store.getState().setDraft({ prompt: "视频会话" });
    const a = store.getState().activeConversationId;
    store.getState().newConversation();
    const b = store.getState().activeConversationId;
    store.getState().setDraft({ prompt: "另一会话草稿" });
    const previous = job({ settings: settings({ kind: "video", resolution: 720 }), task });
    const saved = store.persist.getOptions().partialize!(store.getState());
    saved.conversations = saved.conversations.map((item) => item.id === a ? {
        ...item, jobs: [previous], messages: [{ id: "video-assistant", role: "assistant", content: "视频方案", prompt: previous.prompt, jobId: previous.id, createdAt: previous.createdAt, steps: [streamedStep()] }],
    } : item);
    store.setState(store.persist.getOptions().merge!(saved, store.getState()));
    await store.getState().resume(config);
    expect(videoApi.waitForVideoGenerationTask).not.toHaveBeenCalled();
    expect(store.getState().messages).toEqual([]);
    expect(store.getState().newConversation()).toBe(true);
    expect(store.getState().selectConversation(b)).toBe(true);
    expect(store.getState().selectConversation(a)).toBe(true);
    await store.getState().resume(config);
    expect(videoApi.waitForVideoGenerationTask).toHaveBeenCalledTimes(1);
    expect(videoApi.waitForVideoGenerationTask).toHaveBeenCalledWith(expect.anything(), task, expect.anything());
    expect(videoApi.createVideoGenerationTask).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(store.getState().messages[0].id).toBe("video-assistant");
    expect(store.getState().messages[0].assetIds).toHaveLength(1);
    expect(store.getState().selectConversation(b)).toBe(true);
    expect(store.getState().messages).toEqual([]);
    expect(store.getState().jobs).toEqual([]);
    expect(store.getState().draft.prompt).toBe("另一会话草稿");
    expect(homeConversationList(store.getState()).find((item) => item.id === a)?.jobs[0].status).toBe("completed");
});

test("保存失败可切换但明确暴露错误并阻止下一提交，不误报保存成功", async () => {
    store.getState().setDraft({ prompt: "需要保存的草稿" });
    await flushHome();
    remember(spyOn(localForageStorage, "setItem").mockRejectedValue(new Error("磁盘已满")));
    expect(store.getState().newConversation()).toBe(true);
    await flushHome();
    expect(store.getState().persistenceError).toContain("未能保存");
    await expect(store.getState().submit("暂不发送", [], config)).rejects.toThrow("未能保存");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    remember(spyOn(localForageStorage, "setItem").mockImplementation(async (key, value) => { persisted.set(key, value); }));
    store.getState().setDraft({ prompt: "恢复存储后重试" });
    await flushHome();
    expect(store.getState().persistenceError).toBeNull();
    await store.getState().submit("现在发送", [], config);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});
