import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import axios from "axios";
import type { DramaProject, DramaShot } from "../src/services/api/drama";
import type { DramaJob } from "../src/services/api/drama-jobs";
const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) } });
const jobs = await import("../src/services/api/drama-jobs");
const files = await import("../src/services/file-storage");
const images = await import("../src/services/image-storage");
const configs = await import("../src/stores/use-config-store");
const config = { ...configs.defaultConfig, baseUrl: "http://127.0.0.1:23119/v1" };
const project = (): DramaProject => ({ id: "p1", version: 1, name: "后台测试", idea: "", synopsis: "", settings: { engine: "local", style: "", aspectRatio: "16:9", resolution: "720p", maxShotSeconds: 12, musicEnabled: false, imageModel: "image-qwen21", videoModel: "video-h3" }, chapters: [], shots: [], assets: { characters: [], scenes: [], props: [], audios: [], musics: [] }, films: [], pipeline: { stage: "", note: "", updatedAt: "" }, createdAt: "2026-11-27T00:00:00Z", updatedAt: "2026-11-27T00:00:00Z" });
const shot = (patch: Partial<DramaShot> = {}): DramaShot => ({ id: "s1", chapterId: "c1", seq: 1, title: "书店", duration: 12, shotType: "", cameraAngle: "", storyBeat: "", actionProgression: "", dialogue: "", positive: "书店", negative: "", videoMode: "first", refs: { characters: [], scene: "", props: [] }, status: "idle", ...patch });
const job = (id: string, patch: Partial<DramaJob> = {}): DramaJob => ({ id, projectId: "p1", kind: "text", status: "running", phase: "running", message: "后台写作", logs: [], progress: { completed: 1, total: 2 }, input: { step: "write", engine: "local" }, createdAt: "2026-11-27T00:00:00Z", updatedAt: "2026-11-27T00:00:01Z", ...patch });
const spies: Array<{ mockRestore(): void }> = [];
const keep = <T extends { mockRestore(): void }>(spy: T) => { spies.push(spy); return spy; };
beforeEach(() => storage.clear());
afterEach(() => { for (const spy of spies.splice(0).reverse()) spy.mockRestore(); });
afterAll(() => { if (previous) Object.defineProperty(globalThis, "localStorage", previous); else Reflect.deleteProperty(globalThis, "localStorage"); });

test("后台任务能力缺失必须要求升级，不启动旧页面生成", async () => {
    const get = keep(spyOn(axios, "get").mockResolvedValue({ data: { version: 1, background: true, mediaPersistence: false } }));
    const post = keep(spyOn(axios, "post"));
    await expect(jobs.ensureDramaJobSupport(config)).rejects.toThrow("升级网关");
    expect(get.mock.calls[0][0]).toBe("http://127.0.0.1:23119/api/drama-jobs/capabilities");
    expect(post).not.toHaveBeenCalled();
});

test("POST 前持久化 ID+kind+input，未知响应再次调用只 GET 原 ID", async () => {
    const receipt = jobs.prepareDramaJob(config, "p1", "text", { step: "write", engine: "cloud" });
    keep(spyOn(configs, "activePromptCloudApi").mockReturnValue({ baseUrl: "https://provider.invalid", apiKey: "test-private-key", model: "model" } as never));
    const post = keep(spyOn(axios, "post").mockImplementation(async (_url, body) => {
        expect(jobs.readDramaJobReceipt(config, "p1")?.stage).toBe("submitting");
        expect(body).toMatchObject({ id: receipt.id, kind: "text", cloud: { apiKey: "test-private-key" } });
        throw { isAxiosError: true, code: "ERR_NETWORK" };
    }));
    await expect(jobs.createDramaJob(config, "p1", receipt)).rejects.toThrow();
    expect(jobs.readDramaJobReceipt(config, "p1")?.stage).toBe("unknown");
    expect([...storage.values()].join("")).not.toContain("test-private-key");
    const get = keep(spyOn(axios, "get").mockResolvedValue({ data: { job: job(receipt.id), project: project() } }));
    await jobs.createDramaJob(config, "p1", receipt);
    expect(post).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toEndWith(`/api/dramas/p1/jobs/${receipt.id}`);
});

test("已知 4xx 不假报已接收，未确认 ID 返回不能自动重提", async () => {
    const receipt = jobs.prepareDramaJob(config, "p1", "text", { step: "write" });
    const post = keep(spyOn(axios, "post").mockRejectedValue({ isAxiosError: true, response: { status: 400, data: { error: { message: "输入无效" } } } }));
    await expect(jobs.createDramaJob(config, "p1", receipt)).rejects.toThrow("输入无效");
    expect(jobs.readDramaJobReceipt(config, "p1")).toBeNull();
    const next = jobs.prepareDramaJob(config, "p1", "text", { step: "write" });
    post.mockResolvedValue({ data: { job: job("drjob_other"), project: project() } });
    await expect(jobs.createDramaJob(config, "p1", next)).rejects.toThrow("预存");
    expect(jobs.readDramaJobReceipt(config, "p1")?.stage).toBe("unknown");
});

test("保存失败或预先中止绝不 POST；准备快照不等于后台执行", async () => {
    const post = keep(spyOn(axios, "post"));
    const receipt = jobs.prepareDramaJob(config, "p1", "merge", { chapterIds: ["c1"] });
    const abort = new AbortController(); abort.abort();
    await expect(jobs.createDramaJob(config, "p1", receipt, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(jobs.readDramaJobReceipt(config, "p1")?.stage).toBe("preparing");
    storage.clear();
    await expect(jobs.createDramaJob(config, "p1", receipt)).rejects.toThrow("未成功保存");
    expect(post).not.toHaveBeenCalled();
});

test("网关/项目端点隔离，取消和恢复仅显式调用", async () => {
    const a = jobs.prepareDramaJob(config, "p1", "text", { step: "write" });
    const other = { ...config, baseUrl: "http://127.0.0.1:23120/v1" };
    expect(jobs.readDramaJobReceipt(other, "p1")).toBeNull();
    expect(jobs.readDramaJobReceipt(config, "p2")).toBeNull();
    const post = keep(spyOn(axios, "post").mockResolvedValue({ data: { job: job(a.id, { status: "cancelling" }), project: project() } }));
    const get = keep(spyOn(axios, "get").mockResolvedValue({ data: { job: job(a.id), project: project() } }));
    await jobs.getDramaJob(config, "p1", a.id);
    expect(post).not.toHaveBeenCalled();
    expect((await jobs.cancelDramaJob(config, "p1", a.id)).job.status).toBe("cancelling");
    await jobs.resumeDramaJob(config, "p1", job(a.id, { status: "interrupted" }));
    expect(post.mock.calls.map((call) => call[0])).toEqual([`http://127.0.0.1:23119/api/dramas/p1/jobs/${a.id}/cancel`, `http://127.0.0.1:23119/api/dramas/p1/jobs/${a.id}/resume`]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(jobs.canResumeDramaJob(job(a.id, { status: "interrupted" }))).toBe(true);
});

test("迁移只上传本次首帧需要的参考素材，保留原 storageKey，跳过 /files", async () => {
    const p = project();
    p.shots = [shot({ refs: { characters: ["a"], scene: "scene", props: [] } })];
    p.assets.characters = [{ id: "a", name: "人物", kind: "characters", description: "", prompt: "人物", storageKey: "image:a", url: "blob:expired" }, { id: "unused", name: "无关", kind: "characters", description: "", prompt: "", storageKey: "image:unused" }];
    p.assets.scenes = [{ id: "scene", name: "场景", kind: "scenes", description: "", prompt: "", storageKey: "image:old", url: "/files/scene.png" }];
    const readMedia = keep(spyOn(files, "getMediaBlob").mockResolvedValue(null));
    const readImage = keep(spyOn(images, "getImageBlob").mockResolvedValue(new Blob(["picture"], { type: "image/png" })));
    const remove = keep(spyOn(images, "deleteStoredImages"));
    const post = keep(spyOn(axios, "post").mockImplementation(async (_url, body) => {
        expect(body).toBeInstanceOf(FormData);
        expect((body as FormData).get("kind")).toBe("asset");
        expect((body as FormData).get("assetKind")).toBe("characters");
        expect((body as FormData).get("id")).toBe("a");
        expect((body as FormData).get("expectedStorageKey")).toBe("image:a");
        expect((body as FormData).get("file")).toBeInstanceOf(Blob);
        const saved = structuredClone(p); saved.assets.characters[0].url = "/files/a.png";
        return { data: { project: saved, url: "/files/a.png" } };
    }));
    const result = await jobs.migrateDramaJobMedia(config, p, { kind: "shot-media", input: { shotIds: ["s1"], mode: { image: true, video: false } } });
    expect(post).toHaveBeenCalledTimes(1);
    expect(readMedia.mock.calls.map((call) => call[0])).toEqual(["image:a"]);
    expect(readImage).toHaveBeenCalledTimes(1); expect(remove).not.toHaveBeenCalled();
    expect(result.assets.characters[0]).toMatchObject({ url: "/files/a.png", storageKey: "image:a" });
});

test("合成仅迁移选定章节视频，缺失 blob 不伪造媒体或提交任务", async () => {
    const p = project(); p.shots = [shot({ videoStorageKey: "video:one", videoUrl: "blob:old" }), shot({ id: "s2", chapterId: "c2", videoStorageKey: "video:two" })];
    const read = keep(spyOn(files, "getMediaBlob").mockResolvedValue(null));
    keep(spyOn(images, "getImageBlob").mockResolvedValue(null));
    const post = keep(spyOn(axios, "post"));
    await expect(jobs.migrateDramaJobMedia(config, p, { kind: "merge", input: { chapterIds: ["c1"] } })).rejects.toThrow("本地媒体已丢失");
    expect(read.mock.calls.map((call) => call[0])).toEqual(["video:one"]); expect(post).not.toHaveBeenCalled();
    expect(jobs.dramaMediaMigrationTargets(p, { kind: "text", input: { step: "write" } })).toEqual([]);
    expect(jobs.dramaMediaMigrationTargets(p, { kind: "asset-media", input: { kind: "characters", assetIds: [] } })).toEqual([]);
});

test("持久媒体相对地址按网关解析，外部同名路径不冒认已持久化", () => {
    expect(jobs.resolveDramaMediaUrl(config.baseUrl, "/files/movie.mp4")).toBe("http://127.0.0.1:23119/files/movie.mp4");
    expect(jobs.isPersistedDramaMedia("/files/movie.mp4", config.baseUrl)).toBe(true);
    expect(jobs.isPersistedDramaMedia("https://other.invalid/files/movie.mp4", config.baseUrl)).toBe(false);
});

async function mountController(disk: DramaProject, serverJob: DramaJob | null = null) {
    const React = await import("react"); const { App } = await import("antd");
    const api = await import("../src/services/api/drama");
    const { useDramaProject } = await import("../src/lib/drama/use-drama-project");
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
    keep({ mockRestore() { if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow); else Reflect.deleteProperty(globalThis, "window"); } });
    let selectedConfig = config;
    keep(spyOn(configs, "useEffectiveConfig").mockImplementation(() => selectedConfig));
    keep(spyOn(App, "useApp").mockReturnValue({ message: { warning() {}, error() {}, success() {} } } as never));
    keep(spyOn(api, "getDrama").mockImplementation(async () => structuredClone(disk)));
    const save = keep(spyOn(api, "saveDrama").mockImplementation(async (_cfg, _id, partial) => { disk = { ...disk, ...partial }; return structuredClone(disk); }));
    keep(spyOn(jobs, "ensureDramaJobSupport").mockResolvedValue(undefined));
    const list = keep(spyOn(jobs, "listDramaJobs").mockImplementation(async () => ({ jobs: serverJob ? [serverJob] : [], active: jobs.isActiveDramaJob(serverJob) ? serverJob : null, project: structuredClone(disk) })));
    const get = keep(spyOn(jobs, "getDramaJob").mockImplementation(async () => { if (!serverJob) throw new jobs.DramaJobRequestError("未找到", 404); return { job: serverJob, project: structuredClone(disk) }; }));
    const post = keep(spyOn(axios, "post").mockImplementation(async (url, body) => {
        if (String(url).endsWith("/cancel")) { serverJob = { ...serverJob!, status: "cancelling", updatedAt: "2026-11-27T00:00:03Z" }; return { data: { job: serverJob } }; }
        if (String(url).endsWith("/resume")) { serverJob = { ...serverJob!, status: "running", updatedAt: "2026-11-27T00:00:04Z" }; return { data: { job: serverJob, project: structuredClone(disk) } }; }
        serverJob = job(body.id, { kind: body.kind, input: body.input });
        return { data: { job: serverJob, project: structuredClone(disk) } };
    }));
    type Slot = { value?: unknown; deps?: readonly unknown[]; cleanup?: () => void };
    let slots: Slot[] = [], cursor = 0, dirty = true, effects: Array<() => void> = [];
    const same = (a?: readonly unknown[], b?: readonly unknown[]) => !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
    keep(spyOn(React, "useState").mockImplementation(((initial: unknown) => { const slot = slots[cursor++] ||= { value: typeof initial === "function" ? initial() : initial }; return [slot.value, (next: unknown) => { const value = typeof next === "function" ? next(slot.value) : next; if (!Object.is(slot.value, value)) { slot.value = value; dirty = true; } }]; }) as never));
    keep(spyOn(React, "useRef").mockImplementation(((value: unknown) => (slots[cursor++] ||= { value: { current: value } }).value) as never));
    keep(spyOn(React, "useCallback").mockImplementation(((fn: unknown, deps: readonly unknown[]) => { const slot = slots[cursor++] ||= {}; if (!same(slot.deps, deps)) { slot.value = fn; slot.deps = deps; } return slot.value; }) as never));
    keep(spyOn(React, "useEffect").mockImplementation(((effect: () => (() => void) | void, deps: readonly unknown[]) => { const slot = slots[cursor++] ||= {}; if (!same(slot.deps, deps)) { slot.deps = deps; effects.push(() => { slot.cleanup?.(); slot.cleanup = effect() || undefined; }); } }) as never));
    let controller!: ReturnType<typeof useDramaProject>;
    const render = () => { cursor = 0; dirty = false; controller = useDramaProject("p1"); for (const effect of effects.splice(0)) effect(); };
    const flush = async () => { for (let index = 0; index < 100; index++) { if (dirty) render(); await Promise.resolve(); } };
    const leave = () => { for (const slot of slots) slot.cleanup?.(); };
    keep({ mockRestore: leave });
    await flush();
    return { get controller() { return controller; }, post, get, list, save, flush, leave,
        setJob(value: DramaJob | null) { serverJob = value; },
        setDisk(value: DramaProject) { disk = value; },
        async remount(nextConfig = selectedConfig) { leave(); selectedConfig = nextConfig; slots = []; effects = []; dirty = true; await flush(); },
    };
}

test("实际控制器只提交一次，后台日志不裁剪，卸载不 cancel、重进只 GET", async () => {
    const h = await mountController(project());
    const api = await import("../src/services/api/drama");
    const loop = keep(spyOn(api, "generateDramaLoop"));
    await h.controller.generate({ step: "write", engine: "local" }); await h.flush();
    expect(h.post).toHaveBeenCalledTimes(1); expect(loop).not.toHaveBeenCalled();
    expect(h.controller.activeJob?.status).toBe("running");
    const original = h.controller.lastJob!;
    h.setJob({ ...original, logs: Array.from({ length: 240 }, (_, seq) => ({ seq, at: original.updatedAt, message: `日志 ${seq}`, phase: "running" })) });
    await h.controller.refreshJobs(); await h.flush(); expect(h.controller.log).toHaveLength(240);
    await expect(h.controller.patch({ shots: [] })).rejects.toThrow("后台任务"); expect(h.save).not.toHaveBeenCalled();
    await h.remount();
    expect(h.post).toHaveBeenCalledTimes(1); expect(h.controller.activeJob?.id).toBe(original.id);
    expect(h.controller.log).toHaveLength(240);
    expect(h.controller.jobHistory[0].logs).toHaveLength(240);
    expect(h.controller.unsavedPatch).toEqual({ shots: [] });
    await h.controller.stop(); await h.flush();
    expect(h.post).toHaveBeenCalledTimes(2); expect(h.controller.activeJob?.status).toBe("cancelling");
    h.setJob({ ...original, status: "cancelled", updatedAt: "2026-11-27T00:00:05Z" });
    await h.controller.refreshJobs(); await h.flush(); expect(h.controller.canResume).toBe(true);
    const count = h.post.mock.calls.length;
    await h.remount(); expect(h.post).toHaveBeenCalledTimes(count);
    await h.controller.resume(); await h.flush(); expect(h.post).toHaveBeenCalledTimes(count + 1);
});

test("未知提交重进只 GET 同一 ID，404 不重新 POST；准备中刷新不显示后台运行", async () => {
    const receipt = jobs.prepareDramaJob(config, "p1", "text", { step: "write" });
    jobs.saveDramaJobReceipt(config, "p1", { ...receipt, stage: "unknown" });
    const h = await mountController(project());
    expect(h.get.mock.calls[0][2]).toBe(receipt.id); expect(h.controller.running).toBe(false);
    expect(h.controller.error).toContain("不会重新提交");
    await h.controller.generate({ step: "write" }); await h.flush(); expect(h.post).not.toHaveBeenCalled();
    await h.remount(); expect(h.post).not.toHaveBeenCalled(); expect(h.get).toHaveBeenCalledTimes(2);
    jobs.saveDramaJobReceipt(config, "p1", { ...receipt, stage: "preparing" });
    await h.remount(); expect(h.controller.running).toBe(false); expect(h.controller.activeJob).toBeNull();
    expect(h.controller.progress).toContain("尚未提交");
});

test("后端只应用新项目时间戳，切换端点不会承接旧提交记录", async () => {
    const p = project(); const h = await mountController(p);
    h.setDisk({ ...p, name: "新版本", updatedAt: "2026-11-27T00:00:05Z" });
    await h.controller.refreshJobs(); await h.flush();
    h.setDisk({ ...p, name: "旧版本" }); await h.controller.refreshJobs(); await h.flush();
    expect(h.controller.project?.name).toBe("新版本");
    await h.controller.runAssetMedia("characters", []); await h.flush();
    expect(jobs.readDramaJobReceipt(config, "p1")).not.toBeNull();
    h.setJob(null); await h.remount({ ...config, baseUrl: "http://127.0.0.1:23120/v1" });
    expect(h.controller.submission).toBeNull(); expect(h.controller.activeJob).toBeNull();
    expect(h.list.mock.calls.at(-1)?.[0].baseUrl).toBe("http://127.0.0.1:23120/v1");
});

test("保存期间新编辑不会被旧响应清空，离开页面未提交的保存保留草稿", async () => {
    const h = await mountController(project());
    let release!: (value: DramaProject) => void;
    h.save.mockImplementationOnce(() => new Promise<DramaProject>((resolve) => { release = resolve; }));
    const first = h.controller.patch({ name: "第一版" });
    await h.flush();
    const second = h.controller.patch({ name: "第二版" });
    const secondError = second.catch((error) => error);
    await h.flush();
    expect(h.controller.unsavedPatch).toEqual({ name: "第二版" });
    h.leave();
    release({ ...project(), name: "第一版" });
    await expect(first).rejects.toThrow("项目已离开");
    expect((await secondError).message).toContain("项目已离开");
    await h.remount();
    expect(h.controller.unsavedPatch).toEqual({ name: "第二版" });
    expect(h.save).toHaveBeenCalledTimes(1);
});

test("自动流程要求新版网关能力，旧后台协议不静默执行", async () => {
    keep(spyOn(axios, "get").mockResolvedValue({ data: { version: 1, background: true, mediaPersistence: true } }));
    await expect(jobs.ensureDramaJobSupport(config, undefined, true)).rejects.toThrow("自动检测创作阶段");
    await expect(jobs.ensureDramaJobSupport(config)).resolves.toBeUndefined();
});

test("自动流水线不带阶段勾选也能迁移参考和待合成视频", () => {
    const p = project();
    p.shots = [shot({ imageStorageKey: "image:s1", videoUrl: "/files/v1.mp4" }), shot({ id: "s2", imageStorageKey: "image:s2" })];
    p.assets.characters = [{ id: "a", name: "人", kind: "characters", prompt: "人", description: "", storageKey: "image:a" }];
    const targets = jobs.dramaMediaMigrationTargets(p, { kind: "pipeline", input: { automatic: true, idea: "原文", chapterCount: 1, targetWords: 400, targetShotCount: 0, engine: "local", shotSettings: { imageModel: "qwen", videoModel: "h3" } } });
    expect(targets.map((item) => `${item.kind}:${item.id}`)).toEqual(["asset:a", "shot-video:s1", "shot-image:s2"]);
});

const automaticInput = { automatic: true, idea: "原文", chapterCount: 1, targetWords: 400, targetShotCount: 0, engine: "local" as const, shotSettings: { imageModel: "qwen", videoModel: "h3" } };
test("一键继续自动检测原中断任务，只发resume而不创建第二任务", async () => {
    const old = job("drjob_auto", { kind: "pipeline", status: "interrupted", input: automaticInput });
    const h = await mountController(project(), old);
    await h.controller.runPipeline(automaticInput); await h.flush();
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls[0][0]).toEndWith("/drjob_auto/resume");
    await h.remount();
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.controller.activeJob?.id).toBe(old.id);
});

test("一键继续遇到未知在途媒体沿用原ID拒绝重采样", async () => {
    const old = job("drjob_uncertain", { kind: "shot-media", status: "interrupted", input: { shotIds: ["s1"], mode: { image: false, video: true } }, checkpoint: { media: { started: true } } });
    const h = await mountController(project(), old);
    h.post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 409, data: { error: { message: "请核对原采样，不能重新提交" } } } });
    await h.controller.runPipeline(automaticInput); await h.flush();
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls[0][0]).toEndWith("/drjob_uncertain/resume");
    expect(h.controller.error).toContain("不能重新提交");
    expect(jobs.readDramaJobReceipt(config, "p1")).toBeNull();
});

test("自动开始单次提交后刷新只GET，不读旧阶段草稿", async () => {
    const h = await mountController(project());
    await h.controller.runPipeline(automaticInput); await h.flush();
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls[0][1].input).toEqual(automaticInput);
    expect(h.post.mock.calls[0][1].input.stages).toBeUndefined();
    await h.remount(); expect(h.post).toHaveBeenCalledTimes(1);
});

test("完整自动项目不再上传旧参考或触碰已有产物", () => {
    const p = project();
    p.chapters = [{ id: "c1", seq: 1, title: "章", outline: "故事", content: "", status: "storyboarded", shotCount: 1 }];
    p.shots = [shot({ imageUrl: "/files/frame.png", videoUrl: "/files/video.mp4", h3Prompt: { subject_definitions: "人", summary: "镜头", retention_analysis: "悬念", detailed_description: "动作", overall_soundscape: "环境音", non_diegetic_music: "无" } })];
    p.assets.characters = [{ id: "a", kind: "characters", name: "人", description: "", prompt: "人", storageKey: "image:old" }];
    p.films = [{ id: "f", title: "成片", chapterIds: ["c1"], shotCount: 1, duration: 12, url: "/files/film.mp4", createdAt: "" }];
    expect(jobs.dramaMediaMigrationTargets(p, { kind: "pipeline", input: automaticInput })).toEqual([]);
});

test("最新自动任务已完成，不恢复更早失败的自动任务", async () => {
    const old = job("drjob_old", { kind: "pipeline", status: "failed", input: automaticInput, createdAt: "2026-11-27T00:00:00Z" });
    const latest = job("drjob_latest", { kind: "pipeline", status: "completed", input: automaticInput, createdAt: "2026-11-27T00:00:05Z" });
    const h = await mountController(project(), latest);
    h.list.mockImplementation(async () => ({ jobs: [old, latest], active: null, project: project() }));
    await h.controller.runPipeline(automaticInput); await h.flush();
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls[0][0]).toEndWith("/p1/jobs");
});

test("历史 videoTask 仍只续查，不提交新后台或视频任务", async () => {
    const generation = await import("../src/lib/drama/generation");
    const p = project(); p.shots = [shot({ status: "running", videoTask: { id: "video_old", provider: "openai", model: "local-gateway::video-h3", status: "running", config: { baseUrl: config.baseUrl, videoSeconds: "12", videoMode: "text", size: "1280x720", vquality: "720" }, createdAt: p.createdAt } })];
    const recover = keep(spyOn(generation, "generateShotVideo").mockResolvedValue({ url: "blob:saved", storageKey: "video:saved" }));
    const h = await mountController(p); await h.flush();
    expect(recover).toHaveBeenCalledTimes(1); expect(h.post).not.toHaveBeenCalled();
    expect(h.controller.project?.shots[0]).toMatchObject({ status: "done", videoTask: { id: "video_old", status: "completed" } });
});
