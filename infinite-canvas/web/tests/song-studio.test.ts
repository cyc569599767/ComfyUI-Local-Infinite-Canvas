import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

function compile(path: string) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    return ts.transpileModule(ast.statements.filter((node) => !ts.isImportDeclaration(node)).map((node) => node.getText(ast)).join("\n"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
}
const libCode = compile("../src/lib/song-studio.ts");
const apiCode = compile("../src/services/api/song-studio.ts");
const controllerCode = compile("../src/lib/generation-log.ts");
const deletionCode = compile("../src/services/media-deletion-state.ts");
const storageCode = compile("../src/services/file-storage.ts");
function execute(code: string, bindings: Record<string, any>) {
    const exports: Record<string, any> = {};
    new Function("exports", ...Object.keys(bindings), code)(exports, ...Object.values(bindings));
    return exports;
}
function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}
const origin = "http://127.0.0.1:8190";
const oldOrigin = "http://127.0.0.1:8191";
const defaults = { max_duration: 60, cfg_scale: 1.7, top_k: 50, steps: 30, cfg: 1.7, sampler_name: "euler", scheduler: "simple", denoise: 1, tiled: true, tile_size: 1536, overlap: 64, format: "mp3", quality: "V0" };
const capabilities = () => ({ supported: true, available: true, problems: [], weights: { unet: "music.safetensors", clip: "text.safetensors", vae: "vae.safetensors" }, defaults, limits: { maxTextLength: 20000 }, options: { samplers: ["euler", "heun"], schedulers: ["simple"], formats: { mp3: ["V0", "320k"], flac: [], opus: ["128k"] } } });
const qualityReport = () => ({ version: 1, durationSeconds: 60, sampleRate: 44100, channels: 2, samplePeakDbfs: -0.2, rmsDbfs: -12, tailRmsDbfs: -45, nearDurationLimit: true, possibleTruncation: false, warnings: ["近满幅采样峰值"] });
function fixture(overrides: Record<string, any> = {}, sharedStores?: Map<string, Map<string, any>>) {
    const stores = sharedStores || new Map<string, Map<string, any>>();
    const blobs = new Map<string, Blob>();
    const archives = new Map<string, any>();
    const events: string[] = [];
    const bodies: any[] = [];
    const taskRefs: any[] = [];
    let ids = 0, polls = 0, downloads = 0, cancels = 0;
    const localforage = {
        createInstance({ storeName }: { storeName: string }) {
            const map = stores.get(storeName) || new Map<string, any>();
            stores.set(storeName, map);
            return {
                getItem: async (key: string) => map.get(key) ?? null,
                setItem: async (key: string, value: any) => {
                    if (overrides.writeError?.(storeName, value)) throw new Error("磁盘写入失败");
                    events.push(`save:${storeName}`);
                    map.set(key, structuredClone(value));
                    return value;
                },
                removeItem: async (key: string) => { map.delete(key); },
                iterate: async (visit: (value: any, key: string) => void) => { map.forEach((value, key) => visit(value, key)); },
            };
        },
    };
    const deletion = execute(deletionCode, { localforage });
    const controllers = execute(controllerCode, deletion);
    const api = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => { throw new Error("禁止真实网络请求"); } });
    const bindings = {
        localforage, nanoid: () => `id_${++ids}`, ...controllers, ...api, ...deletion,
        getSongCapabilities: async (baseUrl: string) => { taskRefs.push({ capabilities: baseUrl }); return capabilities(); },
        submitSongTask: async (task: any, body: any) => {
            const persisted = [...stores.get("song_studio_generation_logs")!.values()].find((log) => log.task.id === task.id);
            expect(persisted.submissionAttempted).toBe(true);
            expect(persisted.task).toEqual(task);
            expect(persisted.request).toEqual(body);
            expect(persisted.outputStorageKey).toBeTruthy();
            expect(stores.get("song_studio_drafts")!.get("current")).toEqual(persisted.draft);
            expect(JSON.stringify(persisted)).not.toContain("blob:");
            bodies.push(structuredClone(body));
            taskRefs.push(task);
            events.push("POST");
            return { id: task.id, object: "audio", kind: "song_studio", status: "queued" };
        },
        waitForSongTask: async (task: any, options: any) => {
            polls++;
            taskRefs.push(task);
            events.push("GET");
            await options.onProgress?.({ id: task.id, progress: 0.5, phase: "sampling", steps: { step: 15, total: 30 }, promptId: "prompt-1" });
            return { id: task.id, status: "completed", url: `${task.baseUrl}/files/song.mp3`, mimeType: "audio/mpeg" };
        },
        cancelSongTask: async (task: any) => { cancels++; taskRefs.push(task); return { id: task.id, status: "cancelled" }; },
        downloadSongOutput: async (_task: any, baseUrl: string) => { downloads++; taskRefs.push({ download: baseUrl }); return new Blob(["audio"], { type: "audio/mpeg" }); },
        getMediaBlob: async (key: string) => blobs.get(key) ?? null,
        resolveMediaUrl: async (key: string) => blobs.has(key) && !(await deletion.isMediaDeleted(key)) ? `blob:${key}` : "",
        setMediaBlob: async (key: string, blob: Blob) => { blobs.set(key, blob); return `blob:${key}`; },
        deleteStoredMedia: async (keys: string[]) => { keys.forEach((key) => blobs.delete(key)); },
        readAudioMeta: async () => ({ durationMs: 60000 }),
        analyzeSongAudioBlob: async (_blob: Blob, _maxDuration: number, signal?: AbortSignal) => { signal?.throwIfAborted(); return qualityReport(); },
        createSongHeadroomWav: async (_blob: Blob, _maxDuration: number, signal?: AbortSignal) => { signal?.throwIfAborted(); return { blob: new Blob(["安全余量副本"], { type: "audio/wav" }), report: qualityReport(), gainDb: -0.8 }; },
        archiveGenerationOutput: async (id: string, key: string, asset: any) => {
            expect(stores.get("song_studio_generation_logs")!.get(id).audio.storageKey).toBe(key);
            archives.set(`${id}:${key}`, asset);
            events.push("archive");
        },
        ...overrides,
    };
    const exports = execute(libCode, bindings);
    const draft = { ...exports.newSongDraft(), title: "清晨", caption: "清新民谣，明亮吉他与温柔女声", lyrics: "[Verse]\n清晨的微光落在窗台", seed: "42" };
    return { ...exports, ...deletion, api, bindings, localforage, draft, stores, blobs, archives, events, bodies, taskRefs, counts: () => ({ posts: bodies.length, polls, downloads, cancels }) };
}

test("默认参数完整，生成时预分配任务 ID、随机种子、输出键及不可变输入副本", () => {
    const f = fixture();
    expect(f.DEFAULT_SONG_DRAFT.params).toEqual(defaults);
    const log = f.createSongGenerationLog({ ...f.draft, seed: "" });
    expect(log.task).toEqual({ id: "audio_id_2", baseUrl: origin });
    expect(log.outputStorageKey).toBe("audio:song-studio-id_1");
    expect(Number.isSafeInteger(log.request.params.seed)).toBe(true);
    expect(log.draft.seed).toBe(String(log.request.params.seed));
    f.draft.params.steps = 99;
    expect(log.request.params.steps).toBe(30);
    expect(log.draft.params.steps).toBe(30);
    expect(libCode).not.toContain("useConfigStore");
});

test("提交前完整日志及草稿落盘，原始歌词不变，音频先保存再自动归档", async () => {
    const f = fixture();
    const log = f.createSongGenerationLog(f.draft);
    await f.runSongGeneration(log);
    expect(f.counts()).toEqual({ posts: 1, polls: 1, downloads: 1, cancels: 0 });
    expect(f.bodies[0]).toEqual({ task_id: log.task.id, title: f.draft.title, caption: f.draft.caption, lyrics: f.draft.lyrics, params: { ...defaults, seed: 42 } });
    expect(f.songGenerationLogs.get(log.id)).toMatchObject({ status: "success", resumeAvailable: false, progress: 1, steps: { step: 15, total: 30 }, audio: { storageKey: log.outputStorageKey } });
    expect(f.events.indexOf("POST")).toBeGreaterThan(f.events.indexOf("save:song_studio_drafts"));
    expect(f.archives.size).toBe(1);
    expect([...f.archives.values()][0].metadata).toMatchObject({ source: "song-studio", model: "minimax-music3", taskId: log.task.id, lyrics: f.draft.lyrics, params: { seed: 42 } });
});

test("日志、草稿和 submissionAttempted 写入失败均为零 POST", async () => {
    for (const writeError of [(name: string) => name === "song_studio_generation_logs", (name: string) => name === "song_studio_drafts", (name: string, log: any) => name === "song_studio_generation_logs" && log.submissionAttempted]) {
        const f = fixture({ writeError });
        await f.runSongGeneration(f.createSongGenerationLog(f.draft)).catch(() => undefined);
        expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
    }
});

test("同任务双击与重挂载共享 Promise；切页退订不取消后台，新 ID 双击也被锁", async () => {
    const entered = deferred(), gate = deferred<any>();
    let signal: AbortSignal | undefined;
    const f = fixture({ waitForSongTask: async (_task: any, options: any) => { signal = options.signal; entered.resolve(); return gate.promise; } });
    const log = f.createSongGenerationLog(f.draft);
    const another = f.createSongGenerationLog(f.draft);
    const unsubscribe = f.songGenerationLogs.subscribe(() => {});
    const first = f.runSongGeneration(log);
    expect(f.runSongGeneration(log)).toBe(first);
    await expect(f.runSongGeneration(another)).rejects.toThrow("重复提交");
    expect(() => f.createSongGenerationLog(f.draft)).toThrow("重复提交");
    await entered.promise;
    unsubscribe();
    expect(signal!.aborted).toBe(false);
    expect(f.counts().cancels).toBe(0);
    gate.resolve({ status: "completed" });
    await first;
    expect(f.counts().posts).toBe(1);
});

test("刷新读草稿和历史零 POST，缺失提交标记时默认运行仍只 GET", async () => {
    const previous = fixture();
    const log = previous.createSongGenerationLog(previous.draft);
    await previous.songGenerationLogs.save(log);
    await previous.saveSongDraft(log.draft);
    const f = fixture({}, previous.stores);
    await f.songGenerationLogs.load();
    expect(await f.loadSongDraft()).toEqual(log.draft);
    expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
    await f.runSongGeneration(f.songGenerationLogs.get(log.id));
    expect(f.counts().posts).toBe(0);
    expect(f.counts().polls).toBe(1);
});

test("显式恢复即使提交标记未知也只 GET，404 后不会重新提交", async () => {
    let queries = 0;
    const f = fixture({ waitForSongTask: async () => { queries++; throw new Error("404 暂不可查"); } });
    const log = f.createSongGenerationLog(f.draft);
    await f.runSongGeneration(log, true);
    expect(f.songGenerationLogs.get(log.id)).toMatchObject({ submissionAttempted: true, status: "interrupted", resumeAvailable: true });
    await f.runSongGeneration(f.songGenerationLogs.get(log.id));
    expect(queries).toBe(2);
    expect(f.counts().posts).toBe(0);
});

test("POST 回包丢失仅恢复原 ID；固定原网关不跟随新配置", async () => {
    let posts = 0;
    const f = fixture({ submitSongTask: async (task: any) => { expect(task.baseUrl).toBe(oldOrigin); posts++; throw new Error("回包丢失"); } });
    const log = f.createSongGenerationLog(f.draft);
    log.task.baseUrl = oldOrigin;
    await f.runSongGeneration(log);
    expect(f.songGenerationLogs.get(log.id)).toMatchObject({ status: "interrupted", resumeAvailable: true, task: log.task });
    await f.runSongGeneration(f.songGenerationLogs.get(log.id), true);
    expect(posts).toBe(1);
    expect(f.counts().polls).toBe(1);
    expect(f.taskRefs).toEqual([{ capabilities: oldOrigin }, log.task, { download: oldOrigin }]);
    expect(f.songGenerationLogs.get(log.id).status).toBe("success");
});

test("参数校验拒绝空描述、过长文本、非法种子和格式，能力缺失不提交", async () => {
    const f = fixture();
    for (const patch of [{ caption: " " }, { lyrics: "a".repeat(20001) }, { title: "\0" }, { seed: "-1" }, { seed: "1.2" }, { seed: "9007199254740992" }]) expect(() => f.createSongGenerationLog({ ...f.draft, ...patch })).toThrow();
    for (const patch of [{ max_duration: 0 }, { top_k: 0 }, { steps: 1.2 }, { cfg: NaN }, { cfg_scale: -1 }, { denoise: 1.1 }, { tile_size: 0 }, { overlap: 1536 }, { format: "wav" }, { tiled: "true" }]) expect(() => f.createSongGenerationLog({ ...f.draft, params: { ...f.draft.params, ...patch } })).toThrow();
    for (const patch of [{ available: false, problems: ["缺少音乐模型"] }, { options: { ...capabilities().options, samplers: ["heun"] } }]) {
        const unavailable = fixture({ getSongCapabilities: async () => ({ ...capabilities(), ...patch }) });
        await unavailable.runSongGeneration(unavailable.createSongGenerationLog(unavailable.draft));
        expect(unavailable.counts().posts).toBe(0);
        expect(unavailable.songGenerationLogs.getSnapshot().logs[0].status).toBe("failed");
    }
});

test("FLAC 空质量与空歌词按原图提交；当前数值范围在POST前校验", async () => {
    const f = fixture();
    const log = f.createSongGenerationLog({ ...f.draft, lyrics: "", seed: "0", params: { ...f.draft.params, format: "flac", quality: "" } });
    await f.runSongGeneration(log);
    expect(f.counts().posts).toBe(1);
    expect(f.bodies[0]).toMatchObject({ lyrics: "", params: { seed: 0, format: "flac", quality: "" } });
    const restricted = fixture({ getSongCapabilities: async () => ({ ...capabilities(), numericLimits: { steps: { min: 1, max: 10, step: 1 } } }) });
    await restricted.runSongGeneration(restricted.createSongGenerationLog(restricted.draft));
    expect(restricted.counts().posts).toBe(0);
    expect(restricted.songGenerationLogs.getSnapshot().logs[0].error).toContain("steps");
});

test("取消先于任务受理返回404，刷新后保留意图并定向取消原ID而不重提", async () => {
    let cancelCalls = 0;
    const original = fixture();
    const log = { ...original.createSongGenerationLog(original.draft), submissionAttempted: true, status: "running" };
    await original.songGenerationLogs.save(log);
    const f = fixture({ cancelSongTask: async () => { cancelCalls++; if (cancelCalls === 1) throw new Error("404 not accepted yet"); return { status: "cancelled" }; } }, original.stores);
    await f.songGenerationLogs.load();
    await expect(f.cancelSongGeneration(log.id)).rejects.toThrow("404");
    expect(f.songGenerationLogs.get(log.id)).toMatchObject({ cancelIntent: true, resumeAvailable: true });
    const restored = fixture({
        cancelSongTask: async (task: any) => { cancelCalls++; expect(task.id).toBe(log.task.id); return { status: "cancelled" }; },
        waitForSongTask: async (task: any, options: any) => { await options.onProgress({ id: task.id, status: "running" }); options.signal.throwIfAborted(); return { id: task.id, status: "completed" }; },
    }, f.stores);
    await restored.songGenerationLogs.load();
    await restored.runSongGeneration(restored.songGenerationLogs.get(log.id), true);
    expect(cancelCalls).toBe(2);
    expect(restored.counts().posts).toBe(0);
    expect(restored.archives.size).toBe(0);
    expect(restored.songGenerationLogs.get(log.id)).toMatchObject({ status: "cancelled", cancelIntent: false });
});

test("取消意图写盘失败不遗留queued锁，准备期可以继续并保存真实终态", async () => {
    const entered = deferred(), gate = deferred<any>();
    const f = fixture({ getSongCapabilities: async () => { entered.resolve(); return gate.promise; }, writeError: (name: string, value: any) => name === "song_studio_generation_logs" && value.cancelIntent === true });
    const log = f.createSongGenerationLog(f.draft);
    const run = f.runSongGeneration(log);
    await entered.promise;
    await expect(f.cancelSongGeneration(log.id)).rejects.toThrow("磁盘");
    expect(f.songGenerationLogs.get(log.id)).toMatchObject({ cancelRequested: false, cancelIntent: false });
    gate.resolve(capabilities());
    await run;
    expect(f.songGenerationLogs.isRunning(log.id)).toBe(false);
    expect(f.songGenerationLogs.get(log.id).status).toBe("success");
    expect(f.counts().posts).toBe(1);
});

test("真实网关failed墓碑优先于普通失败并阻断下载", async () => {
    const api = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => Response.json({ id: "audio_deleted", object: "audio", kind: "song_studio", status: "failed", artifactDeleted: true, error: "artifact_deleted" }) });
    await expect(api.waitForSongTask({ id: "audio_deleted", baseUrl: origin })).rejects.toMatchObject({ status: "deleted", terminal: true });
});

test("后台 failed/cancelled 保留真实终态，网络故障保留可查询任务", async () => {
    for (const status of ["failed", "cancelled"]) {
        const f = fixture();
        f.bindings.waitForSongTask = async () => { throw new f.api.SongTaskError("后台终止", true, status); };
        const lib = execute(libCode, f.bindings);
        const log = lib.createSongGenerationLog(f.draft);
        await lib.runSongGeneration(log);
        expect(lib.songGenerationLogs.get(log.id)).toMatchObject({ status, resumeAvailable: false, error: "后台终止" });
        expect(f.archives.size).toBe(0);
    }
});

test("新任务依赖检查期间取消为零 POST，刷新未知标记必须请求原 task 取消", async () => {
    const entered = deferred(), gate = deferred();
    const f = fixture({ getSongCapabilities: async () => { entered.resolve(); await gate.promise; return capabilities(); } });
    const log = f.createSongGenerationLog(f.draft);
    const run = f.runSongGeneration(log);
    await entered.promise;
    await f.cancelSongGeneration(log);
    gate.resolve();
    await run;
    expect(f.counts().posts).toBe(0);
    expect(f.counts().cancels).toBe(0);
    expect(f.songGenerationLogs.get(log.id).status).toBe("cancelled");
    const refreshed = fixture();
    const saved = { ...log, status: "queued", task: { ...log.task, baseUrl: oldOrigin }, submissionAttempted: undefined };
    await refreshed.songGenerationLogs.save(saved);
    await refreshed.cancelSongGeneration(saved.id);
    expect(refreshed.counts().cancels).toBe(1);
    expect(refreshed.taskRefs).toEqual([saved.task]);
});

test("取消失败保持可续查且禁止删除，确认取消才 abort，迟到完成不入库", async () => {
    const failed = fixture({ cancelSongTask: async () => { throw new Error("网关不可达"); } });
    const saved = { ...failed.createSongGenerationLog(failed.draft), status: "interrupted", submissionAttempted: true };
    await failed.runSongGeneration(saved, true);
    await failed.songGenerationLogs.update(saved.id, { status: "interrupted", resumeAvailable: true });
    await expect(failed.cancelSongGeneration(saved.id)).rejects.toThrow("网关不可达");
    expect(failed.songGenerationLogs.get(saved.id)).toMatchObject({ status: "interrupted", resumeAvailable: true, cancelRequested: false });
    expect(() => failed.guardSongDeletion(saved)).toThrow("确认停止");
    const entered = deferred(), gate = deferred<any>();
    let signal: AbortSignal | undefined;
    const f = fixture({ waitForSongTask: async (_task: any, options: any) => { signal = options.signal; entered.resolve(); return gate.promise; } });
    const log = f.createSongGenerationLog(f.draft), running = f.runSongGeneration(log);
    await entered.promise;
    await f.cancelSongGeneration(log.id);
    expect(signal!.aborted).toBe(true);
    expect(f.songGenerationLogs.get(log.id).status).toBe("cancelled");
    gate.resolve({ status: "completed" });
    await running;
    expect(f.archives.size).toBe(0);
    expect(f.counts().downloads).toBe(0);
});

for (const status of ["cancelled", "failed"]) {
    for (const outcome of ["缺失", "已有 Blob", "读取失败"]) {
        test(`读取媒体期间确认 ${status}，${outcome}不回退终态、不续查或删除产物`, async () => {
            const entered = deferred(), gate = deferred();
            const blob = new Blob(["已有音频"], { type: "audio/mpeg" });
            let polls = 0, cancels = 0, resolutions = 0, deletions = 0;
            const f = fixture({
                getMediaBlob: async () => { entered.resolve(); await gate.promise; if (outcome === "读取失败") throw new Error("媒体读取失败"); return outcome === "已有 Blob" ? blob : null; },
                cancelSongTask: async () => { cancels++; return { status, error: "后台生成失败" }; },
                waitForSongTask: async (_task: any, options: any) => { polls++; options.signal.throwIfAborted(); return { status: "completed" }; },
                resolveMediaUrl: async () => { resolutions++; return "blob:existing"; },
                deleteStoredMedia: async () => { deletions++; },
            });
            const log = f.createSongGenerationLog(f.draft);
            if (outcome === "已有 Blob") f.blobs.set(log.outputStorageKey, blob);
            const run = f.runSongGeneration(log);
            await entered.promise;
            await f.cancelSongGeneration(log.id);
            const terminal = f.songGenerationLogs.get(log.id);
            expect(terminal).toMatchObject({ status, resumeAvailable: false, cancelIntent: false, cancelRequested: false, error: status === "failed" ? "后台生成失败" : undefined });
            const laterStatuses: string[] = [];
            const unsubscribe = f.songGenerationLogs.subscribe(() => laterStatuses.push(f.songGenerationLogs.get(log.id).status));
            gate.resolve();
            await run;
            expect(f.songGenerationLogs.get(log.id)).toEqual(terminal);
            await f.runSongGeneration(f.songGenerationLogs.get(log.id), true);
            unsubscribe();
            expect(f.songGenerationLogs.get(log.id)).toEqual(terminal);
            expect(f.stores.get("song_studio_generation_logs")!.get(log.id)).toEqual(terminal);
            expect(laterStatuses.every((value) => value === status)).toBe(true);
            expect({ polls, cancels, resolutions, deletions }).toEqual({ polls: 0, cancels: 1, resolutions: 0, deletions: 0 });
            expect(f.counts().posts).toBe(1);
            expect(f.counts().downloads).toBe(0);
            expect(f.archives.size).toBe(0);
            expect(f.blobs.get(log.outputStorageKey)).toBe(outcome === "已有 Blob" ? blob : undefined);
            expect(f.songGenerationLogs.isRunning(log.id)).toBe(false);
        });
    }
    for (const phase of ["轮询前日志写入", "下载前日志写入", "下载后删除检查", "归档前删除检查", "归档后删除检查"]) {
        test(`${phase}期间确认 ${status}，等待结束后不继续处理或覆盖终态`, async () => {
            const entered = deferred(), gate = deferred();
            let paused = false;
            const pause = async () => { if (!paused) { paused = true; entered.resolve(); await gate.promise; } };
            const f = fixture({
                cancelSongTask: async () => ({ status, error: "后台生成失败" }),
                isMediaDeleted: async (key: string) => {
                    const deleted = await f.isMediaDeleted(key);
                    if ((phase === "下载后删除检查" && f.counts().downloads > 0 && !f.blobs.has(key)) ||
                        (phase === "归档前删除检查" && f.songGenerationLogs.getSnapshot().logs[0]?.audio && f.archives.size === 0) ||
                        (phase === "归档后删除检查" && f.archives.size > 0)) await pause();
                    return deleted;
                },
            });
            const update = f.songGenerationLogs.update;
            f.songGenerationLogs.update = async (id: string, patch: any) => {
                await update(id, patch);
                if ((phase === "轮询前日志写入" && patch.status === "running") ||
                    (phase === "下载前日志写入" && patch.remoteCompleted === true && !patch.status)) await pause();
            };
            const log = f.createSongGenerationLog(f.draft), run = f.runSongGeneration(log);
            await entered.promise;
            await f.cancelSongGeneration(log.id);
            const terminal = f.songGenerationLogs.get(log.id);
            const counts = f.counts(), blob = f.blobs.get(log.outputStorageKey), archives = f.archives.size;
            gate.resolve();
            await run;
            expect(f.songGenerationLogs.get(log.id)).toEqual(terminal);
            expect(f.stores.get("song_studio_generation_logs")!.get(log.id)).toEqual(f.serializeSongLog(terminal));
            expect(f.counts()).toEqual(counts);
            expect(f.blobs.get(log.outputStorageKey)).toBe(blob);
            expect(f.archives.size).toBe(archives);
            expect(f.songGenerationLogs.isRunning(log.id)).toBe(false);
        });
    }
    test(`删除标记处理期间确认 ${status}，保留真实终态`, async () => {
        const entered = deferred(), gate = deferred();
        const f = fixture({
            waitForSongTask: async () => ({ status: "completed", artifactDeleted: true }),
            deleteStoredMedia: async () => { entered.resolve(); await gate.promise; },
            cancelSongTask: async () => ({ status, error: "后台生成失败" }),
        });
        const log = f.createSongGenerationLog(f.draft), run = f.runSongGeneration(log);
        await entered.promise;
        await f.cancelSongGeneration(log.id);
        gate.resolve();
        await run;
        expect(f.songGenerationLogs.get(log.id)).toMatchObject({ status, artifactDeleted: true, resumeAvailable: false });
        expect(f.stores.get("song_studio_generation_logs")!.get(log.id).status).toBe(status);
        expect(f.counts().posts).toBe(1);
        expect(f.counts().downloads).toBe(0);
        expect(f.archives.size).toBe(0);
    });
}

test("取消接口返回 cancelling 不伪造成功终态，重复取消共享一次请求", async () => {
    const entered = deferred(), gate = deferred<any>(), cancelGate = deferred<any>();
    let calls = 0;
    const f = fixture({ waitForSongTask: async () => { entered.resolve(); return gate.promise; }, cancelSongTask: async () => { calls++; return cancelGate.promise; } });
    const log = f.createSongGenerationLog(f.draft), running = f.runSongGeneration(log);
    await entered.promise;
    const first = f.cancelSongGeneration(log.id), second = f.cancelSongGeneration(log.id);
    expect(first).toBe(second);
    cancelGate.resolve({ status: "cancelling" });
    await first;
    expect(calls).toBe(1);
    expect(f.songGenerationLogs.get(log.id)).toMatchObject({ status: "running", cancelRequested: true, resumeAvailable: true });
    gate.resolve({ status: "completed" });
    await running;
});

test("归档失败恢复重用原 Blob 和固定 key，重复恢复不增加下载、POST 或资产", async () => {
    let fail = true;
    const archives = new Set<string>();
    const f = fixture({ archiveGenerationOutput: async (id: string, key: string) => { if (fail) throw new Error("归档失败"); archives.add(`${id}:${key}`); } });
    const log = f.createSongGenerationLog(f.draft);
    await f.runSongGeneration(log);
    const blob = f.blobs.get(log.outputStorageKey);
    expect(f.songGenerationLogs.get(log.id)).toMatchObject({ status: "interrupted", audio: { storageKey: log.outputStorageKey } });
    fail = false;
    await f.runSongGeneration(f.songGenerationLogs.get(log.id), true);
    await f.runSongGeneration(f.songGenerationLogs.get(log.id), true);
    expect(f.blobs.get(log.outputStorageKey)).toBe(blob);
    expect(f.counts()).toEqual({ posts: 1, polls: 1, downloads: 1, cancels: 0 });
    expect(archives.size).toBe(1);
});

test("媒体已写但音频元数据日志写入失败，刷新仍按固定 key 复用 Blob", async () => {
    let fail = true;
    const f = fixture({ writeError: (name: string, value: any) => fail && name === "song_studio_generation_logs" && Boolean(value.audio) });
    const log = f.createSongGenerationLog(f.draft);
    await f.runSongGeneration(log).catch(() => undefined);
    expect(f.blobs.has(log.outputStorageKey)).toBe(true);
    const persisted = f.stores.get("song_studio_generation_logs")!.get(log.id);
    expect(persisted.audio).toBeUndefined();
    fail = false;
    const next = fixture({ getMediaBlob: async (key: string) => f.blobs.get(key), resolveMediaUrl: async (key: string) => `blob:${key}` }, f.stores);
    await next.songGenerationLogs.load();
    await next.runSongGeneration(next.songGenerationLogs.get(log.id), true);
    expect(next.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
    expect(next.songGenerationLogs.get(log.id).status).toBe("success");
});

test("tombstone 阻止刷新恢复、下载中删除和归档中删除后复活", async () => {
    const f = fixture(), log = f.createSongGenerationLog(f.draft);
    await f.markMediaDeleted(log.outputStorageKey);
    await f.runSongGeneration(log, true);
    expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
    expect(f.songGenerationLogs.get(log.id)).toMatchObject({ artifactDeleted: true, resumeAvailable: false });
    for (const phase of ["download", "archive"]) {
        const entered = deferred(), gate = deferred<any>();
        const overrides = phase === "download" ? { downloadSongOutput: async () => { entered.resolve(); return gate.promise; } } : { archiveGenerationOutput: async () => { entered.resolve(); return gate.promise; } };
        const late = fixture(overrides), next = late.createSongGenerationLog(late.draft), run = late.runSongGeneration(next);
        await entered.promise;
        await late.markMediaDeleted(next.outputStorageKey);
        late.publishMediaDeletion([next.outputStorageKey]);
        gate.resolve(new Blob(["late"], { type: "audio/mpeg" }));
        await run;
        expect(late.blobs.has(next.outputStorageKey)).toBe(false);
        expect(late.songGenerationLogs.get(next.id)).toMatchObject({ artifactDeleted: true, resumeAvailable: false });
        expect(late.songGenerationLogs.get(next.id).audio?.url || "").toBe("");
    }
});

test("网关已删除产物会持久化 tombstone，历史音频 hydrate 不恢复过期 blob URL", async () => {
    const f = fixture({ waitForSongTask: async () => ({ status: "completed", result: { artifactDeleted: true } }) });
    const log = f.createSongGenerationLog(f.draft);
    await f.runSongGeneration(log);
    expect(await f.isMediaDeleted(log.outputStorageKey)).toBe(true);
    expect(f.counts().downloads).toBe(0);
    const hydrated = await f.hydrateSongGenerationOutputs({ ...log, audio: { storageKey: log.outputStorageKey, url: "blob:expired" } });
    expect(hydrated.audio).toMatchObject({ url: "", artifactDeleted: true });
    expect(f.archives.size).toBe(0);
});

test("草稿串行保存、空草稿优先，延迟 load 不覆盖用户输入，失败显式暴露", async () => {
    const f = fixture(), gate = deferred<any>();
    let saved: any;
    const controller = f.createSongDraftController({ read: () => gate.promise, write: async (draft: any) => { saved = draft; } });
    const loading = controller.load();
    await controller.save(f.newSongDraft());
    gate.resolve(f.draft);
    await loading;
    expect(controller.getSnapshot().draft.caption).toBe("");
    expect(saved.caption).toBe("");
    const running = f.runSongGeneration(f.createSongGenerationLog(f.draft));
    await f.saveSongDraft(f.newSongDraft());
    await running;
    expect((await f.loadSongDraft()).caption).toBe("");
    expect(f.stores.get("song_studio_drafts")!.get("current").caption).toBe("");
    const failure = f.createSongDraftController({ read: async () => { throw new Error("读取失败"); }, write: async () => { throw new Error("写入失败"); } });
    await expect(failure.load()).rejects.toThrow("读取失败");
    expect(failure.getSnapshot().ready).toBe(false);
    await expect(failure.save(f.draft)).rejects.toThrow("写入失败");
});

test("删除保护最新运行状态，记录删除不删除资产共享 Blob", async () => {
    const f = fixture(), log = f.createSongGenerationLog(f.draft);
    await f.songGenerationLogs.save(log);
    expect(() => f.guardSongDeletion(log.id)).toThrow();
    await expect(f.deleteSongGenerationLog(log)).rejects.toThrow();
    await f.runSongGeneration(log);
    await f.deleteSongGenerationLog(log);
    expect(f.songGenerationLogs.get(log.id)).toBeUndefined();
    expect(f.blobs.has(log.outputStorageKey)).toBe(true);
    expect(f.archives.size).toBe(1);
    expect((await f.loadSongDraft()).activeLogId).toBeNull();
});

async function completedSong(f: ReturnType<typeof fixture>, patch: Record<string, any> = {}) {
    const log = { ...f.createSongGenerationLog(f.draft), status: "success", resumeAvailable: false, cancelIntent: false, cancelRequested: false, ...patch };
    await f.songGenerationLogs.save(log);
    const blob = new Blob(["本地原始歌曲"], { type: "audio/mpeg" });
    f.blobs.set(log.outputStorageKey, blob);
    return { log, blob };
}

test("旧歌曲日志缺少 quality 正常读取；hydrate 和媒体删除通知清理过期报告", async () => {
    const previous = fixture();
    const { log } = await completedSong(previous);
    const f = fixture({}, previous.stores);
    await f.songGenerationLogs.load();
    expect(f.songGenerationLogs.get(log.id).quality).toBeUndefined();
    expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
    for (const patch of [{ artifactDeleted: true }, { audio: { storageKey: log.outputStorageKey, url: "blob:old", artifactDeleted: true } }, {}]) {
        if (Object.keys(patch).length === 0) await f.markMediaDeleted(log.outputStorageKey);
        const hydrated = await f.hydrateSongGenerationOutputs({ ...log, quality: qualityReport(), ...patch });
        expect(hydrated.quality).toBeUndefined();
        expect(hydrated.artifactDeleted).toBe(true);
    }
    await f.songGenerationLogs.update(log.id, { quality: qualityReport() });
    f.publishMediaDeletion([log.outputStorageKey]);
    expect(f.songGenerationLogs.get(log.id).quality).toBeUndefined();
});

for (const method of ["inspectSongQuality", "exportSongHeadroom"]) {
    test(`${method} 只读取本地原 Blob，仅检查报告落盘且不改草稿、请求、业务状态或资产`, async () => {
        const calls: any[] = [], report = qualityReport();
        const output = new Blob(["WAV 副本"], { type: "audio/wav" });
        const f = fixture({
            analyzeSongAudioBlob: async (...args: any[]) => { calls.push(args); return report; },
            createSongHeadroomWav: async (...args: any[]) => { calls.push(args); return { blob: output, report, gainDb: -0.8 }; },
            setMediaBlob: async () => { throw new Error("不能写入媒体"); },
            archiveGenerationOutput: async () => { throw new Error("不能创建资产"); },
        });
        const { log, blob } = await completedSong(f, { resumeAvailable: true, cancelIntent: true, cancelRequested: true, error: "已有提示", progress: 1, phase: "completed" });
        log.draft.params.max_duration = 120;
        await f.songGenerationLogs.save(log);
        await f.saveSongDraft(f.draft);
        const before = structuredClone(f.songGenerationLogs.get(log.id)), draft = structuredClone(await f.loadSongDraft());
        const abort = new AbortController();
        const result = await f[method](log.id, abort.signal);
        expect(calls).toEqual([[blob, 60, abort.signal]]);
        const expected = method === "inspectSongQuality" ? { ...before, quality: report } : before;
        expect(f.songGenerationLogs.get(log.id)).toEqual(expected);
        expect(f.stores.get("song_studio_generation_logs")!.get(log.id)).toEqual(f.serializeSongLog(expected));
        expect(await f.loadSongDraft()).toEqual(draft);
        expect(f.blobs.get(log.outputStorageKey)).toBe(blob);
        expect(f.blobs.size).toBe(1);
        expect(f.archives.size).toBe(0);
        expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
        expect(f.taskRefs).toEqual([]);
        if (method === "inspectSongQuality") expect(result).toBe(report);
        else {
            expect(result).toEqual({ blob: output, report, gainDb: -0.8 });
            expect(result.blob).not.toBe(blob);
        }
    });

    test(`${method} 拒绝非成功、已删除、执行中、删除中、缺失记录和本地媒体`, async () => {
        let decoded = 0;
        const f = fixture({ analyzeSongAudioBlob: async () => { decoded++; return qualityReport(); }, createSongHeadroomWav: async () => { decoded++; throw new Error("不应解码"); } });
        const { log } = await completedSong(f);
        for (const status of ["pending", "queued", "running", "interrupted", "failed", "cancelled"]) {
            await f.songGenerationLogs.update(log.id, { status });
            await expect(f[method](log.id)).rejects.toThrow("等待");
        }
        await f.songGenerationLogs.update(log.id, { status: "success", artifactDeleted: true });
        await expect(f[method](log.id)).rejects.toThrow("已删除");
        await f.songGenerationLogs.update(log.id, { artifactDeleted: false, audio: { storageKey: log.outputStorageKey, artifactDeleted: true } });
        await expect(f[method](log.id)).rejects.toThrow("已删除");
        await f.songGenerationLogs.update(log.id, { audio: undefined });
        const runGate = deferred();
        const running = f.songGenerationLogs.run(log.id, () => runGate.promise);
        await expect(f[method](log.id)).rejects.toThrow("等待");
        runGate.resolve();
        await running;
        f.blobs.delete(log.outputStorageKey);
        await expect(f[method](log.id)).rejects.toThrow("不会自动下载");
        await expect(f[method]("missing")).rejects.toThrow("不存在");
        const deleteGate = deferred(), entered = deferred();
        const remove = f.songGenerationLogs.remove;
        f.songGenerationLogs.remove = async (ids: string[]) => { entered.resolve(); await deleteGate.promise; return remove(ids); };
        const deleting = f.deleteSongGenerationLog(log.id);
        await entered.promise;
        await expect(f[method](log.id)).rejects.toThrow("等待");
        deleteGate.resolve();
        await deleting;
        expect(decoded).toBe(0);
        expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
    });

    if (method === "inspectSongQuality") test(`${method} 报告保存失败显式抛错并撤回未保存报告，不回退生成终态或停止标记`, async () => {
        let fail = false;
        const f = fixture({ writeError: (name: string) => fail && name === "song_studio_generation_logs" });
        const { log, blob } = await completedSong(f, { resumeAvailable: true, cancelRequested: true, cancelIntent: true, error: "原始提示" });
        const before = structuredClone(f.songGenerationLogs.get(log.id));
        fail = true;
        await expect(f[method](log.id)).rejects.toThrow("质量报告保存失败：磁盘写入失败");
        expect(f.songGenerationLogs.get(log.id)).toEqual({ ...before, quality: undefined });
        expect(f.stores.get("song_studio_generation_logs")!.get(log.id)).toEqual(f.serializeSongLog(before));
        expect(f.blobs.get(log.outputStorageKey)).toBe(blob);
        expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
        fail = false;
        await f[method](log.id);
        expect(f.songGenerationLogs.get(log.id).quality).toEqual(qualityReport());
    });

    for (const phase of method === "inspectSongQuality" ? ["读取", "分析", "保存"] : ["读取", "分析"]) {
        test(`${method} ${phase}期间外部媒体删除，即使仅 tombstone 也不返回或保留质量结果`, async () => {
            const entered = deferred(), gate = deferred();
            let paused = false;
            const pause = async () => { if (!paused) { paused = true; entered.resolve(); await gate.promise; } };
            const f = fixture({
                getMediaBlob: async (key: string) => { const blob = f.blobs.get(key); if (phase === "读取") await pause(); return blob; },
                analyzeSongAudioBlob: async () => { if (phase === "分析") await pause(); return qualityReport(); },
                createSongHeadroomWav: async () => { if (phase === "分析") await pause(); return { blob: new Blob(["副本"]), report: qualityReport(), gainDb: -0.8 }; },
            });
            const { log, blob } = await completedSong(f);
            const update = f.songGenerationLogs.update;
            f.songGenerationLogs.update = async (id: string, patch: any) => { await update(id, patch); if (phase === "保存" && patch.quality) await pause(); };
            const pending = f[method](log.id);
            await entered.promise;
            expect(() => f.guardSongDeletion(log.id)).toThrow("质量检查或导出");
            await expect(f.deleteSongGenerationLog(log.id)).rejects.toThrow("质量检查或导出");
            await f.markMediaDeleted(log.outputStorageKey);
            gate.resolve();
            await expect(pending).rejects.toThrow("已删除");
            expect(f.songGenerationLogs.get(log.id).quality).toBeUndefined();
            expect(f.stores.get("song_studio_generation_logs")!.get(log.id).quality).toBeUndefined();
            expect(f.songGenerationLogs.get(log.id).status).toBe("success");
            expect(f.blobs.get(log.outputStorageKey)).toBe(blob);
            expect(() => f.guardSongDeletion(log.id)).not.toThrow();
            expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
        });

        test(`${method} ${phase}期间取消只终止本地检查，迟到返回不保留报告或影响生成`, async () => {
            const entered = deferred(), gate = deferred();
            let paused = false, observedSignal: AbortSignal | undefined;
            const pause = async () => { if (!paused) { paused = true; entered.resolve(); await gate.promise; } };
            const f = fixture({
                getMediaBlob: async (key: string) => { if (phase === "读取") await pause(); return f.blobs.get(key); },
                analyzeSongAudioBlob: async (_blob: Blob, _duration: number, signal: AbortSignal) => { observedSignal = signal; if (phase === "分析") await pause(); return qualityReport(); },
                createSongHeadroomWav: async (_blob: Blob, _duration: number, signal: AbortSignal) => { observedSignal = signal; if (phase === "分析") await pause(); return { blob: new Blob(["副本"]), report: qualityReport(), gainDb: -0.8 }; },
            });
            const { log, blob } = await completedSong(f);
            const before = structuredClone(log);
            const update = f.songGenerationLogs.update;
            f.songGenerationLogs.update = async (id: string, patch: any) => { await update(id, patch); if (phase === "保存" && patch.quality) await pause(); };
            const controller = new AbortController(), pending = f[method](log.id, controller.signal);
            await entered.promise;
            controller.abort();
            if (observedSignal) expect(observedSignal.aborted).toBe(true);
            await expect(f.exportSongHeadroom(log.id)).rejects.toThrow("正在执行");
            gate.resolve();
            await expect(pending).rejects.toMatchObject({ name: "AbortError" });
            expect(f.songGenerationLogs.get(log.id)).toEqual({ ...before, ...(phase === "保存" ? { quality: undefined } : {}) });
            expect(f.blobs.get(log.outputStorageKey)).toBe(blob);
            expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
            expect(() => f.guardSongDeletion(log.id)).not.toThrow();
            await f[method](log.id);
        });
    }

    test(`${method} 预先取消不读取媒体，分析失败释放本地锁且不改业务状态`, async () => {
        let reads = 0;
        const f = fixture({
            getMediaBlob: async (key: string) => { reads++; return f.blobs.get(key); },
            analyzeSongAudioBlob: async () => { throw new Error("音频无法解码"); },
            createSongHeadroomWav: async () => { throw new Error("音频无法解码"); },
        });
        const { log } = await completedSong(f);
        const controller = new AbortController();
        controller.abort();
        await expect(f[method](log.id, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
        expect(reads).toBe(0);
        await expect(f[method](log.id)).rejects.toThrow("音频无法解码");
        await expect(f[method](log.id)).rejects.toThrow("音频无法解码");
        expect(f.songGenerationLogs.get(log.id)).toEqual(log);
        expect(() => f.guardSongDeletion(log.id)).not.toThrow();
        expect(f.counts().cancels).toBe(0);
    });
}

test("导出 WAV 的副本报告不覆盖原始检查报告，日志不可写仍可非破坏导出", async () => {
    let fail = false;
    const originalReport = qualityReport(), exportedReport = { ...qualityReport(), samplePeakDbfs: -3 };
    const f = fixture({
        writeError: (name: string) => fail && name === "song_studio_generation_logs",
        createSongHeadroomWav: async () => ({ blob: new Blob(["副本"]), report: exportedReport, gainDb: -2.8 }),
    });
    const { log, blob } = await completedSong(f, { quality: originalReport });
    fail = true;
    const output = await f.exportSongHeadroom(log.id);
    expect(output.report).toEqual(exportedReport);
    expect(f.songGenerationLogs.get(log.id)).toEqual(log);
    expect(f.stores.get("song_studio_generation_logs")!.get(log.id).quality).toEqual(originalReport);
    expect(f.blobs.get(log.outputStorageKey)).toBe(blob);
});

test("质量检查与导出双击共用全局互斥锁，不同 ID 也不能并行解码", async () => {
    const entered = deferred(), gate = deferred();
    let analyses = 0, exports = 0;
    const f = fixture({
        analyzeSongAudioBlob: async () => { analyses++; entered.resolve(); await gate.promise; return qualityReport(); },
        createSongHeadroomWav: async () => { exports++; return { blob: new Blob(["副本"]), report: qualityReport(), gainDb: -0.8 }; },
    });
    const { log } = await completedSong(f), { log: another } = await completedSong(f);
    const pending = f.inspectSongQuality(log.id);
    await expect(f.inspectSongQuality(log.id)).rejects.toThrow("正在执行");
    await expect(f.exportSongHeadroom(log.id)).rejects.toThrow("正在执行");
    await expect(f.inspectSongQuality(another.id)).rejects.toThrow("正在执行");
    await expect(f.exportSongHeadroom(another.id)).rejects.toThrow("正在执行");
    await entered.promise;
    expect({ analyses, exports }).toEqual({ analyses: 1, exports: 0 });
    expect(() => f.guardSongDeletion(log.id)).toThrow("质量检查或导出");
    expect(() => f.guardSongDeletion(another.id)).not.toThrow();
    gate.resolve();
    await pending;
    await f.exportSongHeadroom(another.id);
    expect({ analyses, exports }).toEqual({ analyses: 1, exports: 1 });
});

for (const mutation of ["换键", "删除记录", "终态变更", "媒体删除通知", "开始执行"]) {
    test(`质量分析期间${mutation}，后置校验拒绝旧结果且不恢复记录或覆盖新状态`, async () => {
        const entered = deferred(), gate = deferred(), runGate = deferred();
        let running: Promise<void> | undefined;
        const f = fixture({ analyzeSongAudioBlob: async () => { entered.resolve(); await gate.promise; return qualityReport(); } });
        const { log } = await completedSong(f);
        const pending = f.inspectSongQuality(log.id);
        await entered.promise;
        if (mutation === "换键") await f.songGenerationLogs.update(log.id, { outputStorageKey: "audio:replacement" });
        if (mutation === "删除记录") await f.songGenerationLogs.remove([log.id]);
        if (mutation === "终态变更") await f.songGenerationLogs.update(log.id, { status: "cancelled", cancelIntent: true });
        if (mutation === "媒体删除通知") f.publishMediaDeletion([log.outputStorageKey]);
        if (mutation === "开始执行") running = f.songGenerationLogs.run(log.id, () => runGate.promise);
        const latest = f.songGenerationLogs.get(log.id);
        gate.resolve();
        await expect(pending).rejects.toThrow();
        expect(f.songGenerationLogs.get(log.id)).toEqual(latest);
        expect(f.songGenerationLogs.get(log.id)?.quality).toBeUndefined();
        if (mutation === "删除记录") expect(f.stores.get("song_studio_generation_logs")!.has(log.id)).toBe(false);
        runGate.resolve();
        await running;
        expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
    });
}

test("质量 tombstone 查询等待期间再次核对最新记录，不进入解码", async () => {
    const entered = deferred(), gate = deferred();
    let decoded = 0;
    const f = fixture({
        isMediaDeleted: async () => { entered.resolve(); await gate.promise; return false; },
        analyzeSongAudioBlob: async () => { decoded++; return qualityReport(); },
    });
    const { log } = await completedSong(f), pending = f.inspectSongQuality(log.id);
    await entered.promise;
    await f.songGenerationLogs.update(log.id, { outputStorageKey: "audio:changed" });
    gate.resolve();
    await expect(pending).rejects.toThrow("已变更");
    expect(decoded).toBe(0);
});

test("GC 保护歌曲历史、草稿引用与归档中的预分配输出键", async () => {
    const f = fixture();
    const storage = execute(storageCode, { localforage: f.localforage, nanoid: () => "storage", withLocalProxy: (url: string) => url, isMediaDeleted: f.isMediaDeleted, markMediaDeleted: f.markMediaDeleted });
    const media = f.stores.get("media_files")!;
    for (const key of ["audio:output", "audio:reserved", "audio:draft", "audio:unused"]) media.set(key, new Blob(["audio"]));
    f.stores.get("song_studio_generation_logs")!.set("log", { audio: { storageKey: "audio:output" }, outputStorageKey: "audio:reserved" });
    f.stores.get("song_studio_drafts")!.set("current", { audio: { storageKey: "audio:draft" } });
    await storage.cleanupUnusedMedia([]);
    expect([...media.keys()].sort()).toEqual(["audio:draft", "audio:output", "audio:reserved"]);
});

test("歌曲日志或草稿 GC 读取失败不能删除媒体，二次扫描保留迟到记录", async () => {
    for (const failing of ["song_studio_generation_logs", "song_studio_drafts"]) {
        const f = fixture();
        const localforage = { createInstance: (options: any) => { const store = f.localforage.createInstance(options); return options.storeName === failing ? { ...store, iterate: async () => { throw new Error("读取失败"); } } : store; } };
        const storage = execute(storageCode, { localforage, nanoid: () => "storage", withLocalProxy: (url: string) => url, isMediaDeleted: f.isMediaDeleted, markMediaDeleted: f.markMediaDeleted });
        f.stores.get("media_files")!.set("audio:keep", new Blob(["audio"]));
        await expect(storage.cleanupUnusedMedia([])).rejects.toThrow("读取失败");
        expect(f.stores.get("media_files")!.has("audio:keep")).toBe(true);
    }
    const f = fixture();
    let reads = 0;
    const localforage = { createInstance: (options: any) => { const store = f.localforage.createInstance(options); return options.storeName === "song_studio_generation_logs" ? { ...store, iterate: async (visit: any) => { if (++reads > 1) visit({ outputStorageKey: "audio:late" }); } } : store; } };
    const storage = execute(storageCode, { localforage, nanoid: () => "storage", withLocalProxy: (url: string) => url, isMediaDeleted: f.isMediaDeleted, markMediaDeleted: f.markMediaDeleted });
    f.stores.get("media_files")!.set("audio:late", new Blob(["audio"]));
    await storage.cleanupUnusedMedia([]);
    expect(f.stores.get("media_files")!.has("audio:late")).toBe(true);
});

test("能力 API 拒绝旧契约，提交 409 不重试，GET 404 不当终态", async () => {
    for (const value of [{ supported: false }, { ...capabilities(), defaults: null }, { ...capabilities(), weights: null }]) {
        const api = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => Response.json(value) });
        await expect(api.getSongCapabilities()).rejects.toThrow("重启");
    }
    const calls: any[] = [];
    const api = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async (url: string, init: RequestInit) => { calls.push([url, init]); return Response.json({ error: "任务输入冲突" }, { status: init.method === "POST" ? 409 : 404 }); } });
    const task = { id: "audio_1", baseUrl: oldOrigin };
    await expect(api.submitSongTask(task, { task_id: "wrong" })).rejects.toMatchObject({ terminal: true, httpStatus: 409 });
    await expect(api.readSongTask(task)).rejects.toMatchObject({ terminal: false, httpStatus: 404 });
    expect(calls.map(([url]) => url)).toEqual([`${oldOrigin}/v1/audio/music/tasks`, `${oldOrigin}/v1/audio/music/tasks/audio_1`]);
    expect(JSON.parse(calls[0][1].body).task_id).toBe(task.id);
    expect(calls.every(([, init]) => init.redirect === "error")).toBe(true);
});

test("API 验证任务身份与终态，轮询不创建新任务", async () => {
    const task = { id: "audio_1", baseUrl: oldOrigin };
    for (const value of [{ id: "wrong", status: "completed" }, { id: task.id, status: "completed", kind: "voice_studio" }, { id: task.id, status: "completed", model: "wrong" }]) {
        const api = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => Response.json(value) });
        await expect(api.readSongTask(task)).rejects.toThrow("ID");
    }
    for (const status of ["failed", "cancelled"]) {
        const api = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => Response.json({ id: task.id, object: "audio", kind: "song_studio", model: "minimax-music3", status }) });
        await expect(api.waitForSongTask(task)).rejects.toMatchObject({ terminal: true, status });
    }
    const statuses = ["queued", "running", "completed"];
    const api = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async (_url: string, init: RequestInit) => { expect(init.method).toBeUndefined(); return Response.json({ id: task.id, status: statuses.shift() }); } });
    await expect(api.waitForSongTask(task, { pollIntervalMs: 0 })).resolves.toMatchObject({ status: "completed" });
});

test("下载仅允许原网关 /files，阻止路径逃逸、外域、重定向与 MIME 伪装", async () => {
    let downloads = 0;
    const api = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async (url: string, init: RequestInit) => { downloads++; expect(url).toBe(`${oldOrigin}/files/song.mp3`); expect(init.redirect).toBe("error"); return new Response("audio", { headers: { "content-type": "audio/mpeg" } }); } });
    for (const url of [`${origin}/files/song.mp3`, "https://evil.invalid/files/song.mp3", "//evil.invalid/files/song.mp3", "data:audio/mpeg;base64,YQ==", "blob:bad", `${oldOrigin}/api/private`, `${oldOrigin}/files/../secret`, `${oldOrigin}/files/%2e%2e%2fsecret`, `${oldOrigin}/files/%5csecret`, "http://user:pass@127.0.0.1:8191/files/song.mp3"]) await expect(api.downloadSongOutput({ url }, oldOrigin)).rejects.toThrow("可信");
    expect(downloads).toBe(0);
    await expect(api.downloadSongOutput({ url: "/files/song.mp3" }, oldOrigin)).resolves.toBeInstanceOf(Blob);
    expect(downloads).toBe(1);
    for (const type of ["text/html", "application/json"]) {
        const invalid = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => new Response("bad", { headers: { "content-type": type } }) });
        await expect(invalid.downloadSongOutput({ url: "/files/song.mp3", mimeType: "audio/mpeg" }, oldOrigin)).rejects.toThrow("有效音频");
    }
    const binary = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => new Response("audio", { headers: { "content-type": "application/octet-stream" } }) });
    expect((await binary.downloadSongOutput({ result: { url: "/files/song.mp3", mimeType: "audio/mpeg" } }, oldOrigin)).type).toBe("audio/mpeg");
});
