import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

function compile(path: string) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    return ts.transpileModule(
        ast.statements
            .filter((node) => !ts.isImportDeclaration(node))
            .map((node) => node.getText(ast))
            .join("\n"),
        { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
    ).outputText;
}
const libCode = compile("../src/lib/voice-studio.ts");
const apiCode = compile("../src/services/api/voice-studio.ts");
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
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}
const origin = "http://127.0.0.1:8190";
const capabilities = () => ({
    supported: true,
    localOnly: true,
    design: { available: true, model: "qwen3-tts-voice-design", problems: [] },
    clone: { available: true, model: "qwen3-tts-voice-clone", problems: [] },
    asr: { available: true, problems: [] },
    languages: ["Auto", "Chinese"],
    limits: { maxTextLength: 2000, maxReferenceSeconds: 30, maxUploadBytes: 33554432 },
});
function fixture(overrides: Record<string, any> = {}) {
    const stores = new Map<string, Map<string, any>>();
    const blobs = new Map<string, Blob>();
    const events: string[] = [];
    const archives = new Map<string, any>();
    const bodies: FormData[] = [];
    let ids = 0,
        polls = 0,
        downloads = 0,
        cancels = 0;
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
                removeItem: async (key: string) => {
                    map.delete(key);
                },
                iterate: async (fn: (value: any, key: string) => void) => {
                    map.forEach((value, key) => fn(value, key));
                },
            };
        },
    };
    const deletion = execute(deletionCode, { localforage });
    const controllers = execute(controllerCode, deletion);
    const api = execute(apiCode, {
        LOCAL_GATEWAY_ORIGIN: origin,
        fetch: async () => {
            throw new Error("测试不应发送真实网络请求");
        },
    });
    const bindings: Record<string, any> = {
        localforage,
        nanoid: () => `id_${++ids}`,
        ...controllers,
        ...api,
        ...deletion,
        isMediaExplicitlyDeleted: deletion.isMediaDeleted,
        fetchVoiceCapabilities: async () => capabilities(),
        submitVoiceTask: async (id: string, body: FormData) => {
            const persisted = [...stores.get("voice_studio_generation_logs")!.values()].find((log) => log.task.id === id);
            expect(persisted.submissionAttempted).toBe(true);
            expect(persisted.outputStorageKey).toBeTruthy();
            expect(stores.get("voice_studio_drafts")!.has("current")).toBe(true);
            expect(JSON.stringify(persisted)).not.toContain("blob:");
            bodies.push(body);
            events.push("POST");
            return { id, object: "audio", status: "queued" };
        },
        waitForVoiceTask: async (id: string, options: any) => {
            polls++;
            events.push("GET");
            await options.onProgress?.({ id, progress: 50, phase: "synthesis" });
            return { id, status: "completed", url: `${origin}/audio.wav`, mimeType: "audio/wav" };
        },
        cancelVoiceTask: async (id: string) => {
            cancels++;
            return { id, status: "cancelled" };
        },
        downloadVoiceAudio: async () => {
            downloads++;
            return new Blob(["audio"], { type: "audio/wav" });
        },
        getMediaBlob: async (key: string) => blobs.get(key) ?? null,
        resolveMediaUrl: async (key: string) => (blobs.has(key) && !(await deletion.isMediaDeleted(key)) ? `blob:${key}` : ""),
        setMediaBlob: async (key: string, blob: Blob) => {
            blobs.set(key, blob);
            return `blob:${key}`;
        },
        deleteStoredMedia: async (keys: string[]) => {
            keys.forEach((key) => blobs.delete(key));
        },
        readAudioMeta: async () => ({ durationMs: 2500 }),
        archiveGenerationOutput: async (id: string, key: string, asset: any) => {
            expect(stores.get("voice_studio_generation_logs")!.get(id).audio.storageKey).toBe(key);
            archives.set(`${id}:${key}`, asset);
            events.push("archive");
        },
        fetch: async () => {
            throw new Error("测试不应发送真实网络请求");
        },
        ...overrides,
    };
    const exports = execute(libCode, bindings);
    const audio = { id: "ref", storageKey: "audio:ref", name: "参考.wav", url: "blob:audio", type: "audio/wav", durationMs: 2500, bytes: 5 };
    blobs.set(audio.storageKey, new Blob(["audio"], { type: "audio/wav" }));
    const input = { ...exports.newVoiceDraft(), text: "欢迎使用本地音工坊", voiceDescription: "温暖、清晰的成年声音" };
    return { ...exports, ...deletion, api, bindings, localforage, input, audio, stores, blobs, events, archives, bodies, counts: () => ({ posts: bodies.length, polls, downloads, cancels }) };
}

test("默认草稿与预分配任务独立于全局云配置", () => {
    const f = fixture();
    expect(f.newVoiceDraft()).toMatchObject({ activeLogId: null, mode: "design", transcriptMode: "auto", language: "Auto", maxNewTokens: 2048, temperature: 1, topP: 0.8, repetitionPenalty: 1.1, consent: false });
    const log = f.createVoiceLog(f.input);
    expect(log.task.id).toStartWith("audio_");
    expect(log.outputStorageKey).toStartWith("audio:voice-studio-");
    expect(log.input.activeLogId).toBe(log.id);
    expect(libCode).not.toContain("useConfigStore");
});

test("先持久化日志及草稿再提交，设计不发克隆字段，先保存音频再归档", async () => {
    const f = fixture();
    const log = f.createVoiceLog(f.input);
    await f.runVoiceGeneration(log);
    expect(f.counts()).toEqual({ posts: 1, polls: 1, downloads: 1, cancels: 0 });
    const body = f.bodies[0];
    for (const key of ["audios", "consent", "ref_text", "transcript_mode"]) expect(body.has(key)).toBe(false);
    expect(body.get("voice_description")).toBe(f.input.voiceDescription);
    expect(JSON.parse(body.get("params") as string)).toEqual({ max_new_tokens: 2048, temperature: 1, top_p: 0.8, repetition_penalty: 1.1 });
    expect(f.voiceGenerationLogs.get(log.id)).toMatchObject({ status: "success", resumeAvailable: false, audio: { storageKey: log.outputStorageKey } });
    expect(f.archives.size).toBe(1);
    expect(f.events.indexOf("POST")).toBeGreaterThan(f.events.indexOf("save:voice_studio_drafts"));
});

test("日志、草稿或提交标记持久化失败均为零 POST", async () => {
    for (const failure of [(name: string) => name === "voice_studio_generation_logs", (name: string) => name === "voice_studio_drafts", (name: string, log: any) => name === "voice_studio_generation_logs" && log.submissionAttempted]) {
        const f = fixture({ writeError: failure });
        await f.runVoiceGeneration(f.createVoiceLog(f.input)).catch(() => undefined);
        expect(f.counts().posts).toBe(0);
        expect(f.counts().polls).toBe(0);
    }
});

test("double-run 共用单次 POST 和轮询，退订不取消后台任务", async () => {
    const entered = deferred(),
        gate = deferred<any>();
    let queries = 0;
    let signal: AbortSignal | undefined;
    const f = fixture({
        waitForVoiceTask: async (_id: string, options: any) => {
            queries++;
            signal = options.signal;
            entered.resolve();
            return gate.promise;
        },
    });
    const log = f.createVoiceLog(f.input);
    const unsubscribe = f.voiceGenerationLogs.subscribe(() => {});
    const first = f.runVoiceGeneration(log);
    const second = f.runVoiceGeneration(log);
    expect(first).toBe(second);
    await entered.promise;
    unsubscribe();
    expect(signal!.aborted).toBe(false);
    expect(f.counts().cancels).toBe(0);
    gate.resolve({ status: "completed" });
    await first;
    expect(f.counts().posts).toBe(1);
    expect(queries).toBe(1);
});

test("刷新 resume 即使尚无提交标记也只能 GET，并持久化以后不再提交", async () => {
    let query = 0;
    const f = fixture({
        waitForVoiceTask: async () => {
            query++;
            throw new Error("404 原任务暂不可查");
        },
    });
    const log = f.createVoiceLog(f.input);
    await f.runVoiceGeneration(log, true);
    expect(f.voiceGenerationLogs.get(log.id)).toMatchObject({ status: "interrupted", resumeAvailable: true, submissionAttempted: true });
    await f.runVoiceGeneration(f.voiceGenerationLogs.get(log.id));
    expect(f.counts().posts).toBe(0);
    expect(query).toBe(2);
});

test("POST 回包丢失保留原 ID，显式恢复仅查询并取回音频", async () => {
    let submissions = 0;
    const f = fixture({
        submitVoiceTask: async () => {
            submissions++;
            throw new Error("连接中断");
        },
    });
    const log = f.createVoiceLog(f.input);
    await f.runVoiceGeneration(log);
    expect(f.voiceGenerationLogs.get(log.id)).toMatchObject({ status: "interrupted", resumeAvailable: true, task: log.task });
    await f.runVoiceGeneration(f.voiceGenerationLogs.get(log.id), true);
    expect(submissions).toBe(1);
    expect(f.counts().polls).toBe(1);
    expect(f.voiceGenerationLogs.get(log.id).status).toBe("success");
});

test("旧网关能力缺失或缺模型 fail closed，manual/x-vector 不依赖 ASR", async () => {
    for (const mode of ["design", "clone"]) {
        const f = fixture({
            fetchVoiceCapabilities: async () => {
                const value = capabilities();
                (value as any)[mode] = { available: false, model: "missing", problems: ["缺模型"] };
                return value;
            },
        });
        await expect(f.checkVoiceDependencies(mode)).rejects.toThrow("缺模型");
    }
    const f = fixture({ fetchVoiceCapabilities: async () => ({ ...capabilities(), asr: { available: false, problems: ["ASR 缺失"] } }) });
    await expect(f.checkVoiceDependencies("clone", "auto")).rejects.toThrow("ASR 缺失");
    await expect(f.checkVoiceDependencies("clone", "manual")).resolves.toBeDefined();
    await expect(f.checkVoiceDependencies("clone", "x-vector")).resolves.toBeDefined();
    for (const result of [new Response("not found", { status: 404 }), Response.json({ supported: false }), Response.json({ ...capabilities(), localOnly: false })]) {
        const api = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => result });
        await expect(api.fetchVoiceCapabilities()).rejects.toThrow("重启");
    }
});

test("克隆三模式携带单一原音频及授权，手动原文与自动/x-vector 互斥", async () => {
    for (const transcriptMode of ["auto", "manual", "x-vector"]) {
        const f = fixture();
        await f.runVoiceGeneration(f.createVoiceLog({ ...f.input, mode: "clone", consent: true, audio: f.audio, transcriptMode, referenceText: "这是参考原文" }));
        expect(f.counts().posts).toBe(1);
        const body = f.bodies[0];
        expect(body.get("mode")).toBe("clone");
        expect(body.get("consent")).toBe("true");
        expect(body.getAll("audios")).toHaveLength(1);
        expect((body.get("audios") as File).name).toBe("参考.wav");
        expect(body.get("transcript_mode")).toBe(transcriptMode);
        expect(body.get("ref_text")).toBe(transcriptMode === "manual" ? "这是参考原文" : "");
        expect(body.has("voice_description")).toBe(false);
    }
});

test("拒绝空文本、无授权、无手动原文及非法采样参数", () => {
    const f = fixture();
    for (const patch of [{ text: " " }, { text: "a".repeat(2001) }, { voiceDescription: "" }, { seed: "1.5" }, { seed: "9007199254740992" }, { temperature: 0 }, { topP: 1.2 }, { maxNewTokens: 0 }, { repetitionPenalty: 0.5 }])
        expect(() => f.createVoiceLog({ ...f.input, ...patch })).toThrow();
    expect(() => f.createVoiceLog({ ...f.input, mode: "clone", audio: f.audio })).toThrow("授权");
    expect(() => f.createVoiceLog({ ...f.input, mode: "clone", audio: f.audio, consent: true, transcriptMode: "manual" })).toThrow("原文");
});

test("上传与资产走同一校验，校验通过前不落盘，已有引用不重复存储", async () => {
    const f = fixture();
    const before = f.blobs.size;
    const input = new File(["audio"], "test.mp3", { type: "audio/mpeg" });
    const uploaded = await f.prepareVoiceAudio(input);
    expect(uploaded).toMatchObject({ name: "test.mp3", type: "audio/mpeg", durationMs: 2500, bytes: 5 });
    expect(f.blobs.size).toBe(before + 1);
    const asset = await f.prepareVoiceAudio({ name: "资产", storageKey: uploaded.storageKey, url: "blob:stale" });
    expect(asset.storageKey).toBe(uploaded.storageKey);
    expect(f.blobs.size).toBe(before + 1);
    await expect(f.prepareVoiceAudio(new File(["x"], "video.mp4", { type: "video/mp4" }))).rejects.toThrow("音频");
    await expect(f.prepareVoiceAudio(new File(["x"], "missing.wav"))).rejects.toThrow("MIME");
    await expect(f.prepareVoiceAudio(new File([], "empty.wav", { type: "audio/wav" }))).rejects.toThrow("不能为空");
    const huge = new File([new Uint8Array(33554433)], "huge.wav", { type: "audio/wav" });
    await expect(f.prepareVoiceAudio(huge)).rejects.toThrow("32 MiB");
    for (const durationMs of [undefined, 0, 499, 30001, NaN]) {
        const invalid = fixture({ readAudioMeta: async () => ({ durationMs }) });
        await expect(invalid.prepareVoiceAudio(input)).rejects.toThrow("时长");
        expect(invalid.blobs.size).toBe(1);
    }
    for (const durationMs of [500, 30000]) await expect(fixture({ readAudioMeta: async () => ({ durationMs }) }).prepareVoiceAudio(input)).resolves.toBeDefined();
});

test("草稿顺序写且新建空草稿优先，load 迟到不会覆盖用户编辑", async () => {
    const f = fixture();
    const gate = deferred();
    let saved: any;
    const controller = f.createVoiceDraftController({
        read: async () => null,
        write: async (draft: any) => {
            if (draft.text) await gate.promise;
            saved = draft;
        },
    });
    const log = f.createVoiceLog(f.input);
    await controller.load([log]);
    expect(controller.getSnapshot().draft.activeLogId).toBe(log.id);
    const old = controller.save(log.input);
    const fresh = controller.save(f.newVoiceDraft());
    gate.resolve();
    await Promise.all([old, fresh]);
    expect(saved.activeLogId).toBeNull();
    const loadGate = deferred<any>();
    const late = f.createVoiceDraftController({ read: () => loadGate.promise, write: async () => {} });
    const loading = late.load([log]);
    await late.save(f.newVoiceDraft());
    loadGate.resolve(log.input);
    await loading;
    expect(late.getSnapshot().draft.activeLogId).toBeNull();
    const empty = f.createVoiceDraftController({ read: async () => f.newVoiceDraft(), write: async () => {} });
    await empty.load([log]);
    expect(empty.getSnapshot().draft.activeLogId).toBeNull();
});

test("生成启动后的新建空草稿不会被延迟日志写入覆盖", async () => {
    const f = fixture();
    const log = f.createVoiceLog(f.input);
    const running = f.runVoiceGeneration(log);
    await f.voiceDrafts.save(f.newVoiceDraft());
    await running;
    expect(f.voiceDrafts.getSnapshot().draft.activeLogId).toBeNull();
    expect(f.stores.get("voice_studio_drafts")!.get("current").activeLogId).toBeNull();
});

test("序列化丢弃 blob URL，删除事件清除日志和当前草稿音频", async () => {
    const f = fixture();
    const log = f.createVoiceLog({ ...f.input, audio: f.audio });
    await f.voiceGenerationLogs.save(log);
    await f.voiceDrafts.save(log.input);
    expect(JSON.stringify(f.stores.get("voice_studio_generation_logs")!.get(log.id))).not.toContain("blob:");
    expect(JSON.stringify(f.stores.get("voice_studio_drafts")!.get("current"))).not.toContain("blob:");
    await f.markMediaDeleted("audio:ref");
    f.publishMediaDeletion(["audio:ref"]);
    expect(f.voiceGenerationLogs.get(log.id).input.audio.url).toBe("");
    expect(f.voiceDrafts.getSnapshot().draft.audio.url).toBe("");
    const restored = await f.normalizeVoiceDraft({ ...f.input, audio: f.audio });
    expect(restored.audio).toMatchObject({ url: "", artifactDeleted: true });
    await expect(f.prepareVoiceAudio(f.audio)).rejects.toThrow("已删除");
});

test("刷新 load 日志及草稿不会恢复已删除音频，也不发生成请求", async () => {
    const f = fixture();
    const log = f.createVoiceLog({ ...f.input, audio: f.audio });
    f.stores.get("voice_studio_generation_logs")!.set(log.id, { ...log, status: "success", submissionAttempted: true, audio: { storageKey: log.outputStorageKey, url: "blob:stale", bytes: 5, mimeType: "audio/wav" } });
    f.stores.get("voice_studio_drafts")!.set("current", log.input);
    await f.markMediaDeleted("audio:ref");
    await f.markMediaDeleted(log.outputStorageKey);
    await f.voiceGenerationLogs.load();
    await f.voiceDrafts.load(f.voiceGenerationLogs.getSnapshot().logs);
    expect(f.voiceGenerationLogs.get(log.id).audio).toMatchObject({ url: "", artifactDeleted: true });
    expect(f.voiceDrafts.getSnapshot().draft.audio).toMatchObject({ url: "", artifactDeleted: true });
    await f.runVoiceGeneration(f.voiceGenerationLogs.get(log.id), true);
    expect(f.counts()).toEqual({ posts: 0, polls: 0, downloads: 0, cancels: 0 });
});

test("上传 guard 阻止切换历史、新建和下一次上传后的迟到回写", () => {
    const f = fixture(),
        guard = f.createVoiceAudioGuard();
    const first = guard.begin(),
        second = guard.begin();
    expect(first()).toBe(false);
    expect(second()).toBe(true);
    guard.invalidate();
    expect(second()).toBe(false);
});

test("取消失败保留可恢复任务，确认取消才停止轮询并禁止迟到归档", async () => {
    const failed = fixture({
        cancelVoiceTask: async () => {
            throw new Error("网络断开");
        },
    });
    const recoverable = { ...failed.createVoiceLog(failed.input), status: "interrupted", submissionAttempted: true };
    await failed.voiceGenerationLogs.save(recoverable);
    await expect(failed.cancelVoiceGeneration(recoverable.id)).rejects.toThrow("网络断开");
    expect(failed.voiceGenerationLogs.get(recoverable.id)).toMatchObject({ status: "interrupted", resumeAvailable: true, cancelRequested: false });
    const entered = deferred(),
        gate = deferred<any>();
    let signal: AbortSignal | undefined;
    const f = fixture({
        waitForVoiceTask: async (_id: string, options: any) => {
            signal = options.signal;
            entered.resolve();
            return gate.promise;
        },
    });
    const log = f.createVoiceLog(f.input);
    const running = f.runVoiceGeneration(log);
    await entered.promise;
    await f.cancelVoiceGeneration(log.id);
    expect(signal!.aborted).toBe(true);
    expect(f.voiceGenerationLogs.get(log.id).status).toBe("cancelled");
    gate.resolve({ status: "completed" });
    await running;
    expect(f.archives.size).toBe(0);
});

test("取消接口确认 failed 保持终态，不被轮询 Abort 改成可恢复", async () => {
    const entered = deferred();
    const f = fixture({
        waitForVoiceTask: async (_id: string, { signal }: { signal: AbortSignal }) => {
            entered.resolve();
            return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("查询终止")), { once: true }));
        },
        cancelVoiceTask: async () => ({ status: "failed", error: "模型失败" }),
    });
    const log = f.createVoiceLog(f.input),
        running = f.runVoiceGeneration(log);
    await entered.promise;
    await f.cancelVoiceGeneration(log.id);
    await running;
    expect(f.voiceGenerationLogs.get(log.id)).toMatchObject({ status: "failed", resumeAvailable: false, error: "模型失败" });
});

test("依赖检查期间取消不 POST，未确认的取消不伪造终态", async () => {
    const entered = deferred(),
        gate = deferred();
    const f = fixture({
        fetchVoiceCapabilities: async () => {
            entered.resolve();
            await gate.promise;
            return capabilities();
        },
    });
    const log = f.createVoiceLog(f.input),
        running = f.runVoiceGeneration(log);
    await entered.promise;
    await f.cancelVoiceGeneration(log.id);
    gate.resolve();
    await running;
    expect(f.counts().posts).toBe(0);
    expect(f.voiceGenerationLogs.get(log.id).status).toBe("cancelled");
    const enteredPoll = deferred(),
        pollGate = deferred<any>();
    const pending = fixture({
        waitForVoiceTask: async () => {
            enteredPoll.resolve();
            return pollGate.promise;
        },
        cancelVoiceTask: async () => ({ status: "cancelling" }),
    });
    const next = pending.createVoiceLog(pending.input),
        run = pending.runVoiceGeneration(next);
    await enteredPoll.promise;
    await pending.cancelVoiceGeneration(next.id);
    expect(pending.voiceGenerationLogs.get(next.id).status).not.toBe("cancelled");
    expect(pending.voiceGenerationLogs.get(next.id).cancelRequested).toBe(true);
    pollGate.resolve({ status: "completed" });
    await run;
});

test("归档失败恢复复用固定 key，重复恢复不重复提交、下载或资产", async () => {
    let rejectArchive = true;
    const archived = new Set<string>();
    const f = fixture({
        archiveGenerationOutput: async (id: string, key: string) => {
            if (rejectArchive) throw new Error("资产目录写入失败");
            archived.add(`${id}:${key}`);
        },
    });
    const log = f.createVoiceLog(f.input);
    await f.runVoiceGeneration(log);
    expect(f.voiceGenerationLogs.get(log.id)).toMatchObject({ status: "interrupted", audio: { storageKey: log.outputStorageKey } });
    rejectArchive = false;
    await f.runVoiceGeneration(f.voiceGenerationLogs.get(log.id), true);
    await f.runVoiceGeneration(f.voiceGenerationLogs.get(log.id), true);
    expect(f.voiceGenerationLogs.get(log.id).status).toBe("success");
    expect(f.counts()).toEqual({ posts: 1, polls: 1, downloads: 1, cancels: 0 });
    expect(archived.size).toBe(1);
});

test("tombstone 阻止恢复、下载完成竞态和归档完成竞态复活文件", async () => {
    const f = fixture();
    const log = f.createVoiceLog(f.input);
    await f.markMediaDeleted(log.outputStorageKey);
    await f.runVoiceGeneration(log, true);
    expect(f.counts().polls).toBe(0);
    expect(f.archives.size).toBe(0);
    expect(f.voiceGenerationLogs.get(log.id)).toMatchObject({ artifactDeleted: true, resumeAvailable: false });
    const entered = deferred(),
        gate = deferred<Blob>();
    const late = fixture({
        downloadVoiceAudio: async () => {
            entered.resolve();
            return gate.promise;
        },
    });
    const next = late.createVoiceLog(late.input),
        run = late.runVoiceGeneration(next);
    await entered.promise;
    await late.markMediaDeleted(next.outputStorageKey);
    late.publishMediaDeletion([next.outputStorageKey]);
    gate.resolve(new Blob(["late"], { type: "audio/wav" }));
    await run;
    expect(late.blobs.has(next.outputStorageKey)).toBe(false);
    expect(late.archives.size).toBe(0);
    const archiveEntered = deferred(),
        archiveGate = deferred();
    const archiving = fixture({
        archiveGenerationOutput: async () => {
            archiveEntered.resolve();
            await archiveGate.promise;
        },
    });
    const last = archiving.createVoiceLog(archiving.input),
        finalRun = archiving.runVoiceGeneration(last);
    await archiveEntered.promise;
    await archiving.markMediaDeleted(last.outputStorageKey);
    archiving.publishMediaDeletion([last.outputStorageKey]);
    archiveGate.resolve();
    await finalRun;
    expect(archiving.voiceGenerationLogs.get(last.id).audio.url).toBe("");
    expect(archiving.blobs.has(last.outputStorageKey)).toBe(false);
});

test("网关标记音频已删除时持久化 tombstone，不下载不归档", async () => {
    const f = fixture({ waitForVoiceTask: async () => ({ status: "completed", artifactDeleted: true }) });
    const log = f.createVoiceLog(f.input);
    await f.runVoiceGeneration(log, true);
    expect(await f.isMediaDeleted(log.outputStorageKey)).toBe(true);
    expect(f.voiceGenerationLogs.get(log.id)).toMatchObject({ artifactDeleted: true, resumeAvailable: false });
    expect(f.counts().downloads).toBe(0);
    expect(f.archives.size).toBe(0);
});

test("GC 保护音色日志、current 草稿及尚未回写的预分配输出 key", async () => {
    const f = fixture();
    const storage = execute(storageCode, { localforage: f.localforage, nanoid: () => "storage", withLocalProxy: (url: string) => url, isMediaDeleted: f.isMediaDeleted, markMediaDeleted: f.markMediaDeleted });
    const media = f.stores.get("media_files")!;
    for (const key of ["audio:output", "audio:reference", "audio:draft", "audio:reserved", "audio:unused"]) media.set(key, new Blob(["audio"]));
    f.stores.get("voice_studio_generation_logs")!.set("log", { input: { audio: { storageKey: "audio:reference" } }, audio: { storageKey: "audio:output" }, outputStorageKey: "audio:reserved" });
    f.stores.get("voice_studio_drafts")!.set("current", { audio: { storageKey: "audio:draft" } });
    await storage.cleanupUnusedMedia([]);
    expect([...media.keys()].sort()).toEqual(["audio:draft", "audio:output", "audio:reference", "audio:reserved"]);
});

test("GC 引用读取失败不删除任何媒体", async () => {
    const f = fixture();
    const localforage = {
        createInstance(options: any) {
            const store = f.localforage.createInstance(options);
            return options.storeName === "voice_studio_drafts"
                ? {
                      ...store,
                      iterate: async () => {
                          throw new Error("草稿存储读取失败");
                      },
                  }
                : store;
        },
    };
    const storage = execute(storageCode, { localforage, nanoid: () => "storage", withLocalProxy: (url: string) => url, isMediaDeleted: f.isMediaDeleted, markMediaDeleted: f.markMediaDeleted });
    const media = f.stores.get("media_files")!;
    media.set("audio:keep", new Blob(["audio"]));
    await expect(storage.cleanupUnusedMedia([])).rejects.toThrow("读取失败");
    expect(media.has("audio:keep")).toBe(true);
});

test("本地 API 仅使用固定 origin；404 不重发 POST，终态与网络错误区分", async () => {
    const calls: string[] = [];
    const api = execute(apiCode, {
        LOCAL_GATEWAY_ORIGIN: origin,
        fetch: async (url: string, init: RequestInit) => {
            calls.push(`${init.method || "GET"} ${url}`);
            return new Response("missing", { status: 404 });
        },
    });
    await expect(api.submitVoiceTask("audio_1", new FormData())).rejects.toMatchObject({ terminal: true, httpStatus: 404 });
    await expect(api.readVoiceTask("audio_1")).rejects.toMatchObject({ terminal: false, httpStatus: 404 });
    expect(calls).toEqual([`POST ${origin}/v1/audio/voice/tasks`, `GET ${origin}/v1/audio/voice/tasks/audio_1`]);
    for (const status of ["failed", "cancelled"]) {
        const terminal = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => Response.json({ id: "audio_1", object: "audio", status }) });
        await expect(terminal.waitForVoiceTask("audio_1")).rejects.toMatchObject({ terminal: true, status });
    }
});

test("音频产物只允许可信网关地址并禁止重定向，拒绝 MIME 伪装", async () => {
    let downloads = 0;
    const api = execute(apiCode, {
        LOCAL_GATEWAY_ORIGIN: origin,
        fetch: async (_url: string, init: RequestInit) => {
            downloads++;
            expect(init.redirect).toBe("error");
            return new Response("audio", { headers: { "content-type": "audio/wav" } });
        },
    });
    for (const url of ["https://evil.invalid/file.wav", "//evil.invalid/file.wav", "data:audio/wav;base64,YQ==", "blob:bad", "http://user:pass@127.0.0.1:8190/file.wav"]) await expect(api.downloadVoiceAudio({ url })).rejects.toThrow("可信");
    expect(downloads).toBe(0);
    await expect(api.downloadVoiceAudio({ url: "/audio.wav" })).resolves.toBeInstanceOf(Blob);
    expect(downloads).toBe(1);
    const bad = execute(apiCode, { LOCAL_GATEWAY_ORIGIN: origin, fetch: async () => new Response("html", { headers: { "content-type": "text/html" } }) });
    await expect(bad.downloadVoiceAudio({ url: "/audio.wav", mimeType: "audio/wav" })).rejects.toThrow("有效音频");
});
