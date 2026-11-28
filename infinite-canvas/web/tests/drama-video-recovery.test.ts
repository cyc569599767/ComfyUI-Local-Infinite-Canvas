import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import axios from "axios";
import fs from "node:fs";
import type { DramaShot, DramaVideoTask } from "../src/services/api/drama";

const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
const generation = await import("../src/lib/drama/generation");
const api = await import("../src/services/api/video");
const files = await import("../src/services/file-storage");
const images = await import("../src/services/image-storage");
const { defaultConfig } = await import("../src/stores/use-config-store");
const config = () => generation.localGatewayConfig(defaultConfig, { videoModel: "video-h3-t2v-novdn", resolution: "720p" });
const shot = (patch: Partial<DramaShot> = {}): DramaShot => ({ id: "s1", chapterId: "c1", seq: 1, title: "书店", duration: 12, shotType: "", cameraAngle: "", storyBeat: "", actionProgression: "", dialogue: "", positive: "窗边翻书", negative: "", videoMode: "text", refs: { characters: [], scene: "", props: [] }, status: "idle", ...patch });
const task = (patch: Partial<DramaVideoTask> = {}): DramaVideoTask => ({ id: "video_saved", provider: "openai", model: "local-gateway::video-h3-t2v-novdn", status: "running", config: { baseUrl: "http://127.0.0.1:23119/v1", videoSeconds: "12", videoMode: "text", size: "1280x720", vquality: "720" }, createdAt: "2026-11-27T10:00:00Z", ...patch });
const spies: Array<{ mockRestore(): void }> = [];
const keep = <T extends { mockRestore(): void }>(spy: T) => { spies.push(spy); return spy; };
let submit: ReturnType<typeof spyOn>, wait: ReturnType<typeof spyOn>, store: ReturnType<typeof spyOn>;
beforeEach(() => {
    keep(spyOn(api, "ensureVideoTaskSupport").mockResolvedValue(undefined));
    submit = keep(spyOn(api, "createVideoGenerationTask").mockImplementation(async (_config, _prompt, _images, options) => ({ id: options!.taskId!, provider: "openai", model: "local-gateway::video-h3-t2v-novdn" })));
    wait = keep(spyOn(api, "waitForVideoGenerationTask").mockResolvedValue({ blob: new Blob(["video"], { type: "video/mp4" }) }));
    store = keep(spyOn(api, "storeGeneratedVideo").mockResolvedValue({ url: "blob:saved", storageKey: "video:saved", bytes: 5, mimeType: "video/mp4" }));
});
afterEach(() => { for (const spy of spies.splice(0).reverse()) spy.mockRestore(); });
afterAll(() => { if (previous) Object.defineProperty(globalThis, "localStorage", previous); else Reflect.deleteProperty(globalThis, "localStorage"); });

test("先等任务快照保存确认再 POST，提交和轮询均保留模型、端点与镜头时长", async () => {
    let release!: () => void;
    const saved: DramaVideoTask[] = [];
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const cfg = config();
    const pending = generation.generateShotVideo(cfg, shot(), { onTask: async (value) => { saved.push(value); if (saved.length === 1) await gate; } });
    await Promise.resolve(); await Promise.resolve();
    expect(saved).toHaveLength(1);
    expect(submit).not.toHaveBeenCalled();
    expect(saved[0]).toMatchObject({ provider: "openai", model: cfg.videoModel, status: "pending", config: { baseUrl: cfg.baseUrl, videoSeconds: "12", videoMode: "text", vquality: "720" } });
    expect(JSON.stringify(saved[0])).not.toContain("apiKey");
    const endpoint = saved[0].config.baseUrl;
    cfg.channels[0].baseUrl = "http://127.0.0.1:29999/v1";
    cfg.videoSeconds = "6";
    release(); await pending;
    expect(submit.mock.calls[0][0].channels[0].baseUrl).toBe(endpoint);
    expect(submit.mock.calls[0][3].taskId).toBe(saved[0].id);
    expect(submit.mock.calls[0][0].videoSeconds).toBe("12");
    expect(saved[1].status).toBe("running");
    expect(wait.mock.calls[0][2].cancelOnAbort).toBe(false);
    expect(store.mock.calls[0][1]).toContain(saved[0].id);
});

test("saveDrama 前置保存失败绝不提交视频", async () => {
    await expect(generation.generateShotVideo(config(), shot(), { onTask: async () => { throw new Error("落盘失败"); } })).rejects.toThrow("落盘失败");
    expect(submit).not.toHaveBeenCalled(); expect(wait).not.toHaveBeenCalled();
});

test("刷新只按旧 ID GET，忽略新配置、改后时长及失效首帧", async () => {
    const saved = task();
    const toData = keep(spyOn(images, "imageToDataUrl").mockRejectedValue(new Error("不应重读首帧")));
    await generation.generateShotVideo({ ...config(), model: "changed", videoModel: "changed" }, shot({ duration: 99, imageUrl: "blob:expired", videoTask: saved }));
    expect(submit).not.toHaveBeenCalled(); expect(toData).not.toHaveBeenCalled();
    expect(wait.mock.calls[0][0]).toMatchObject({ baseUrl: saved.config.baseUrl, model: saved.model, videoSeconds: "12" });
    expect(wait.mock.calls[0][0].channels[0].baseUrl).toBe(saved.config.baseUrl);
    expect(wait.mock.calls[0][1]).toEqual(saved);
});

test("旧镜头没有 taskId 不假报恢复，已取消/失败/完成任务不自动恢复", () => {
    expect(generation.pendingShotVideoTask(shot({ status: "running" }))).toBeUndefined();
    for (const status of ["completed", "failed", "cancelled"] as const) expect(generation.pendingShotVideoTask(shot({ videoTask: task({ status }) }))).toBeUndefined();
    for (const status of ["pending", "running", "cancelling"] as const) expect(generation.pendingShotVideoTask(shot({ videoTask: task({ status }) }))?.status).toBe(status);
});

test("非本地/带凭据任务快照禁止续查，绝不调用云端", async () => {
    for (const baseUrl of ["https://remote.invalid/v1", "http://secret:password@127.0.0.1:8190/v1", "http://127.0.0.1:8190/v1?token=secret"]) {
        await expect(generation.generateShotVideo(config(), shot({ videoTask: task({ config: { ...task().config, baseUrl } }) }))).rejects.toThrow();
    }
    expect(wait).not.toHaveBeenCalled(); expect(submit).not.toHaveBeenCalled();
});

test("已保存取消意图的任务只查询，即使后端完成也不再保存视频", async () => {
    await expect(generation.generateShotVideo(config(), shot({ videoTask: task({ status: "cancelling" }) }))).rejects.toMatchObject({ name: "AbortError" });
    expect(submit).not.toHaveBeenCalled(); expect(store).not.toHaveBeenCalled();
});

test("实际 POST 带预存 ID；提交回包丢失仍返回相同 ID，不重发", async () => {
    submit.mockRestore();
    const post = keep(spyOn(axios, "post").mockRejectedValue(new Error("连接中断")));
    const cfg = { ...config(), model: config().videoModel, videoMode: "text" };
    const result = await api.createVideoGenerationTask(cfg, "窗边翻书", [], { taskId: "video_lost" });
    expect(result.id).toBe("video_lost");
    expect(post).toHaveBeenCalledTimes(1);
    expect((post.mock.calls[0][1] as FormData).get("task_id")).toBe("video_lost");
});

test("旧网关忽略 taskId 时不冒认成功，4xx 明确失败不会重发", async () => {
    submit.mockRestore();
    const post = keep(spyOn(axios, "post").mockResolvedValue({ data: { id: "different" } }));
    const cfg = { ...config(), model: config().videoModel, videoMode: "text" };
    await expect(api.createVideoGenerationTask(cfg, "窗边翻书", [], { taskId: "video_saved" })).rejects.toThrow("未返回预存");
    post.mockRejectedValue({ isAxiosError: true, response: { status: 400, data: { error: { message: "参数无效" } } } });
    await expect(api.createVideoGenerationTask(cfg, "窗边翻书", [], { taskId: "video_saved" })).rejects.toMatchObject({ terminal: true });
    expect(post).toHaveBeenCalledTimes(2);
});

test("404 续查保留可重查错误，不 POST 新任务", async () => {
    wait.mockRestore();
    const get = keep(spyOn(axios, "get").mockRejectedValue({ isAxiosError: true, response: { status: 404 } }));
    const post = keep(spyOn(axios, "post").mockResolvedValue({ data: {} }));
    await expect(generation.generateShotVideo(config(), shot({ videoTask: task() }))).rejects.toThrow("已保留任务 ID");
    expect(get.mock.calls[0][0]).toBe("http://127.0.0.1:23119/v1/videos/video_saved");
    expect(post).not.toHaveBeenCalled(); expect(store).not.toHaveBeenCalled();
});

test("卸载 abort 不发取消，显式 user-stop 才取消；漫剧由控制器统一取消", async () => {
    wait.mockRestore();
    const post = keep(spyOn(axios, "post").mockResolvedValue({ data: { status: "cancelled" } }));
    for (const [reason, cancelOnAbort] of [["page-leave", undefined], ["user-stop", false], ["user-stop", undefined]] as const) {
        const controller = new AbortController(); controller.abort(reason);
        await expect(api.waitForVideoGenerationTask(generation.shotVideoTaskConfig(task()), task(), { signal: controller.signal, cancelOnAbort })).rejects.toThrow();
    }
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toEndWith("/video_saved/cancel");
});

test("完成视频按确定存储键去重，保存失败后续查不会生成新随机副本", async () => {
    store.mockRestore();
    const blob = new Blob(["video"], { type: "video/mp4" });
    const read = keep(spyOn(files, "getMediaBlob").mockResolvedValue(null));
    const set = keep(spyOn(files, "setMediaBlob").mockResolvedValue("blob:stable"));
    keep(spyOn(files, "resolveMediaUrl").mockResolvedValue("blob:stable"));
    await api.storeGeneratedVideo({ blob }, "video:drama:stable");
    read.mockResolvedValue(blob);
    await api.storeGeneratedVideo({ blob }, "video:drama:stable");
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0][0]).toBe("video:drama:stable");
});

test("历史单镜控制器兼容：卸载不取消，重新加载续查一次并保存完成", async () => {
    const React = await import("react");
    const { App } = await import("antd");
    const configs = await import("../src/stores/use-config-store");
    const dramaApi = await import("../src/services/api/drama");
    const { useDramaProject } = await import("../src/lib/drama/use-drama-project");
    const windowBefore = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
    keep({ mockRestore: () => { if (windowBefore) Object.defineProperty(globalThis, "window", windowBefore); else Reflect.deleteProperty(globalThis, "window"); } });
    const cfg = config();
    keep(spyOn(configs, "useEffectiveConfig").mockReturnValue(cfg));
    keep(spyOn(App, "useApp").mockReturnValue({ message: { warning() {}, error() {}, success() {} } } as never));
    let disk = { id: "p1", version: 1, name: "恢复测试", idea: "", synopsis: "", settings: { imageModel: "image-qwen21", videoModel: "video-h3-t2v-novdn", engine: "local", resolution: "720p", aspectRatio: "16:9", style: "", musicEnabled: false, maxShotSeconds: 12 }, chapters: [], shots: [shot()], assets: { characters: [], scenes: [], props: [], audios: [], musics: [] }, films: [], pipeline: { stage: "", note: "", updatedAt: "" }, createdAt: "", updatedAt: "" } as dramaApi.DramaProject;
    const jobs = await import("../src/services/api/drama-jobs");
    keep(spyOn(jobs, "ensureDramaJobSupport").mockResolvedValue(undefined));
    keep(spyOn(jobs, "listDramaJobs").mockImplementation(async () => ({ jobs: [], active: null, project: structuredClone(disk) })));
    keep(spyOn(dramaApi, "getDrama").mockImplementation(async () => structuredClone(disk)));
    const saves = keep(spyOn(dramaApi, "saveDrama").mockImplementation(async (_config, _id, patch) => { disk = structuredClone({ ...disk, ...patch }); return structuredClone(disk); }));
    const cancel = keep(spyOn(api, "cancelVideoGenerationTask").mockResolvedValue({ status: "cancelled" }));
    // 直接执行 hook 的状态/副作用槽，不需要浏览器，也不安装测试渲染器。
    type Slot = { value?: unknown; deps?: readonly unknown[]; cleanup?: () => void };
    let slots: Slot[] = [], cursor = 0, dirty = true, effects: Array<() => void> = [];
    const same = (a?: readonly unknown[], b?: readonly unknown[]) => !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
    keep(spyOn(React, "useState").mockImplementation(((initial: unknown) => { const slot = slots[cursor++] ||= { value: typeof initial === "function" ? initial() : initial }; return [slot.value, (next: unknown) => { const value = typeof next === "function" ? next(slot.value) : next; if (!Object.is(slot.value, value)) { slot.value = value; dirty = true; } }]; }) as never));
    keep(spyOn(React, "useRef").mockImplementation(((value: unknown) => (slots[cursor++] ||= { value: { current: value } }).value) as never));
    keep(spyOn(React, "useCallback").mockImplementation(((fn: unknown, deps: readonly unknown[]) => { const slot = slots[cursor++] ||= {}; if (!same(slot.deps, deps)) { slot.value = fn; slot.deps = deps; } return slot.value; }) as never));
    keep(spyOn(React, "useEffect").mockImplementation(((effect: () => (() => void) | void, deps: readonly unknown[]) => { const slot = slots[cursor++] ||= {}; if (!same(slot.deps, deps)) { slot.deps = deps; effects.push(() => { slot.cleanup?.(); slot.cleanup = effect() || undefined; }); } }) as never));
    let controller!: ReturnType<typeof useDramaProject>;
    const render = () => { cursor = 0; dirty = false; controller = useDramaProject("p1"); for (const effect of effects.splice(0)) effect(); };
    const flush = async () => { for (let index = 0; index < 60; index++) { if (dirty) render(); await Promise.resolve(); } };
    disk.shots = [shot({ videoTask: task() })];
    let polling = false;
    wait.mockImplementation(async (_cfg, _task, options) => new Promise((_resolve, reject) => { polling = true; options!.signal!.addEventListener("abort", () => reject(new DOMException("离页", "AbortError")), { once: true }); }));
    await flush(); await flush();
    expect(polling).toBe(true); expect(disk.shots[0].videoTask?.status).toBe("running");
    for (const slot of slots) slot.cleanup?.();
    await flush();
    expect(cancel).not.toHaveBeenCalled(); expect(disk.shots[0].videoTask?.status).toBe("running");
    slots = []; dirty = true; effects = [];
    wait.mockResolvedValue({ blob: new Blob(["video"], { type: "video/mp4" }) });
    await flush(); await flush();
    expect(submit).toHaveBeenCalledTimes(0);
    expect(wait).toHaveBeenCalledTimes(2);
    expect(disk.shots[0]).toMatchObject({ status: "done", videoStorageKey: "video:saved", videoTask: { status: "completed" } });
    expect(store).toHaveBeenCalledTimes(1);
    const completedSaves = saves.mock.calls.filter((call) => call[2].shots?.[0]?.videoTask?.status === "completed").length;
    expect(completedSaves).toBe(1);
    for (const slot of slots) slot.cleanup?.();
    slots = []; dirty = true; effects = [];
    await flush(); expect(wait).toHaveBeenCalledTimes(2); expect(store).toHaveBeenCalledTimes(1);
    for (const slot of slots) slot.cleanup?.();
    disk = { ...disk, shots: [shot({ videoTask: task({ id: "video_stop" }) })] };
    slots = []; dirty = true; effects = [];
    wait.mockImplementation(async (_cfg, _task, options) => new Promise((_resolve, reject) => { options!.signal!.addEventListener("abort", () => reject(new DOMException("停止", "AbortError")), { once: true }); }));
    await flush();
    await controller.stop(); await flush();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel.mock.calls[0][1].id).toBe("video_stop");
    expect(disk.shots[0]).toMatchObject({ status: "cancelled", videoTask: { status: "cancelled" } });
    expect(store).toHaveBeenCalledTimes(1);
    for (const slot of slots) slot.cleanup?.();
    slots = []; dirty = true; effects = [];
    await flush(); expect(wait).toHaveBeenCalledTimes(3); expect(submit).toHaveBeenCalledTimes(0);
    for (const slot of slots) slot.cleanup?.();
});

test("项目控制器保存确认、卸载与自动恢复入口均接入真实视频任务字段", () => {
    const source = fs.readFileSync(new URL("../src/lib/drama/use-drama-project.ts", import.meta.url), "utf8");
    expect(source).toContain('abortRef.current?.abort("page-leave")');
    expect(source).toContain('abortRef.current?.abort("user-stop")');
    expect(source).toContain("const resumeLegacyShotMedia");
    expect(source).toContain("pendingShotVideoTask(shot)");
    expect(source).toContain("void resumeLegacyShotMedia(shots.map((shot) => shot.id))");
    expect(source).toContain('videoTask: { ...task, status: "completed"');
});
