import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createGenerationLogController } from "../src/lib/generation-log";

const source = readFileSync(new URL("../src/lib/lip-sync.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../src/pages/lip-sync/index.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("lip-sync.ts", source, ts.ScriptTarget.Latest, true);
const code = ts.transpileModule(
    ast.statements
        .filter((node) => !ts.isImportDeclaration(node))
        .map((node) => node.getText(ast))
        .join("\n"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
const deferred = <T = void>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
};

function fixture(overrides: Record<string, any> = {}) {
    const stores = new Map<string, Map<string, any>>();
    const blobs = new Map<string, Blob>();
    const events: string[] = [];
    const archives = new Map<string, any>();
    let ids = 0;
    let posts = 0,
        polls = 0,
        downloads = 0,
        supports = 0;
    const bindings: Record<string, any> = {
        localforage: {
            createInstance: ({ storeName }: { storeName: string }) => {
                const map = new Map<string, any>();
                stores.set(storeName, map);
                return {
                    getItem: async (id: string) => map.get(id) ?? null,
                    setItem: async (id: string, value: any) => {
                        if (overrides.writeError?.(storeName, value)) throw new Error("磁盘写入失败");
                        events.push(`save:${storeName}:${value.status || "draft"}`);
                        map.set(id, structuredClone(value));
                        return value;
                    },
                    removeItem: async (id: string) => {
                        map.delete(id);
                    },
                    iterate: async (fn: (item: any) => void) => {
                        map.forEach(fn);
                    },
                };
            },
        },
        nanoid: () => `id_${++ids}`,
        isLocalGatewayUrl: (url: string) => url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost"),
        LOCAL_GATEWAY_BASE_URL: "http://127.0.0.1:8190/v1",
        createGenerationLogController,
        generationIsActive: (log: any) => ["pending", "queued", "running"].includes(log.status),
        fetchRegisteredWorkflows: async () => [{ id: "video-h3-pika-lipsync", enabled: true, availability: { available: true } }],
        ensureVideoTaskSupport: async () => {
            supports++;
            events.push("capabilities");
        },
        createVideoGenerationTask: async (config: any, prompt: string, refs: any[], options: any) => {
            posts++;
            events.push("POST");
            const saved = [...stores.get("lip_sync_generation_logs")!.values()].find((log) => log.task.id === options.taskId);
            expect(saved).toBeDefined();
            expect(saved.submissionAttempted).toBe(true);
            expect(saved.input.reference.storageKey).toBe("image:ref");
            expect(saved.input.audio.storageKey).toBe("audio:ref");
            expect(saved.params).toEqual(options.params);
            expect(saved.input.reference.url).toBe("");
            expect(config.model).toBe("video-h3-pika-lipsync");
            expect(config.videoMode).toBe("reference");
            expect(prompt).toBe(saved.input.prompt);
            expect(refs).toHaveLength(1);
            return { id: options.taskId, provider: "openai", model: config.model };
        },
        waitForVideoGenerationTask: async (_config: any, _task: any, options: any) => {
            polls++;
            events.push("GET");
            expect(options.cancelOnAbort).toBe(false);
            options.onSteps?.({ step: 4, total: 8 });
            return { blob: new Blob(["video"], { type: "video/mp4" }) };
        },
        cancelVideoGenerationTask: async () => ({ status: "cancelled" }),
        isVideoTaskFailed: (error: any) => error.name === "VideoTaskFailed",
        storeGeneratedVideo: async (_result: any, key: string) => {
            downloads++;
            events.push("store-output");
            blobs.set(key, new Blob(["video"], { type: "video/mp4" }));
            return { url: `blob:${key}`, storageKey: key, bytes: 5, mimeType: "video/mp4" };
        },
        archiveGenerationOutput: async (id: string, outputId: string, asset: any) => {
            events.push("archive");
            const persisted = stores.get("lip_sync_generation_logs")!.get(id);
            expect(persisted.video.storageKey).toBe(outputId);
            archives.set(`${id}:${outputId}`, asset);
        },
        getMediaBlob: async (key: string) => blobs.get(key) || null,
        getImageBlob: async (key: string) => blobs.get(key) || null,
        resolveMediaUrl: async (key: string) => (blobs.has(key) ? `blob:resolved-${key}` : ""),
        resolveImageUrl: async (key: string) => (blobs.has(key) ? `blob:resolved-${key}` : ""),
        readAudioMeta: async () => ({ durationMs: 18000 }),
        uploadImage: async () => ({ url: "blob:uploaded", storageKey: "image:uploaded", width: 800, height: 1200, mimeType: "image/png", bytes: 5 }),
        uploadMediaFile: async (_input: any, kind: string) => ({ url: "blob:uploaded", storageKey: `${kind}:uploaded`, width: 800, height: 1200, durationMs: 16000, mimeType: `${kind}/mp4`, bytes: 5 }),
        ...overrides,
    };
    const exports: Record<string, any> = {};
    new Function("exports", ...Object.keys(bindings), code)(exports, ...Object.values(bindings));
    const input = {
        ...exports.newLipSyncDraft(),
        prompt: "人物自然说话",
        reference: { kind: "image", id: "reference", name: "人物.png", type: "image/png", storageKey: "image:ref", url: "blob:input", width: 1280, height: 720 },
        audio: { id: "audio", name: "歌曲.wav", type: "audio/wav", storageKey: "audio:ref", url: "blob:audio", durationMs: 20000 },
    };
    return { ...exports, input, stores, blobs, events, archives, counts: () => ({ posts, polls, downloads, supports }) };
}

test("默认参数及本地模型隔离，不继承旧工作流或云端脚本", () => {
    const f = fixture();
    const draft = f.newLipSyncDraft();
    expect(draft).toMatchObject({ activeLogId: null, steps: 8, loraStrength: 0.75, firstSeconds: "", seed: "", attention: "comfy kitchen attention" });
    expect(draft.prompt).not.toContain("妲己");
    const params = f.lipSyncParams(draft);
    expect(params).toEqual({ steps: 8, firstSeconds: 0, loraStrength: 0.75, attention: "comfy kitchen attention" });
    const config = f.lipSyncConfig("864x480", params);
    expect(config).toMatchObject({ model: "video-h3-pika-lipsync", videoModel: "video-h3-pika-lipsync", channels: [], apiFormat: "openai", baseUrl: "http://127.0.0.1:8190/v1", videoMode: "reference", params });
    expect(config).not.toHaveProperty("script");
    expect(config.params).not.toHaveProperty("negativePrompt");
    expect(() => f.lipSyncConfig("864x480", params, "https://cloud.invalid/v1")).toThrow("本地网关");
});

test("所有画幅对齐32，自定义不超过总像素，原图按源尺寸计算", () => {
    const f = fixture();
    expect(f.lipSyncSize(f.input)).toBe("864x480");
    for (const ratio of ["original", "9:16", "16:9", "1:1", "3:4", "4:3"]) {
        for (const resolution of ["480", "720"]) {
            const [w, h] = f
                .lipSyncSize({ ...f.input, ratio, resolution })
                .split("x")
                .map(Number);
            expect(w % 32).toBe(0);
            expect(h % 32).toBe(0);
            expect(w * h).toBeLessThanOrEqual(1920 * 1088);
        }
    }
    expect(f.lipSyncSize({ ...f.input, resolution: "custom", width: 1000, height: 700 })).toBe("992x704");
    expect(() => f.lipSyncSize({ ...f.input, resolution: "custom", width: 3840, height: 2160 })).toThrow("上限");
    expect(() => f.lipSyncSize({ ...f.input, resolution: "custom", width: 0 })).toThrow("宽高");
});

test("真实参数边界：整数种子、149秒上限、0整段、不借用通用时长clamp", () => {
    const f = fixture();
    expect(f.lipSyncParams({ ...f.input, seed: "0", firstSeconds: "27.5", attention: "pytorch attention" })).toMatchObject({ seed: 0, firstSeconds: 27.5 });
    expect(f.lipSyncParams({ ...f.input, firstSeconds: "0" }).firstSeconds).toBe(0);
    for (const patch of [{ seed: "-1" }, { firstSeconds: "0.1" }, { firstSeconds: "150" }, { seed: "1.2" }, { seed: "NaN" }, { firstSeconds: "151" }, { firstSeconds: "-1" }, { steps: 0 }, { steps: 51 }, { loraStrength: 1.6 }, { attention: "sage" }])
        expect(() => f.lipSyncParams({ ...f.input, ...patch })).toThrow();
    expect(() => f.createLipSyncLog({ ...f.input, audio: { ...f.input.audio, durationMs: 151000 } })).toThrow("超过 149 秒");
    expect(f.createLipSyncLog({ ...f.input, firstSeconds: "8", audio: { ...f.input.audio, durationMs: 151000 } }).params.firstSeconds).toBe(8);
});

test("availability缺失、禁用、缺依赖及旧协议均禁止POST", async () => {
    for (const workflow of [
        null,
        { id: "video-h3-pika-lipsync" },
        { id: "video-h3-pika-lipsync", enabled: false, availability: { available: true } },
        { id: "video-h3-pika-lipsync", availability: { available: false, problems: [{ message: "缺少模型" }] } },
    ]) {
        const f = fixture({ fetchRegisteredWorkflows: async () => (workflow ? [workflow] : []) });
        const log = f.createLipSyncLog(f.input);
        await f.runLipSyncGeneration(log);
        expect(f.counts().posts).toBe(0);
        expect(f.lipSyncGenerationLogs.get(log.id).status).toBe("failed");
    }
    const f = fixture({
        ensureVideoTaskSupport: async () => {
            throw new Error("旧网关缺少客户端任务ID");
        },
    });
    await f.runLipSyncGeneration(f.createLipSyncLog(f.input));
    expect(f.counts().posts).toBe(0);
});

test("新任务先落盘完整ID和引用再POST一次，视频先保存再归档最后success", async () => {
    const f = fixture();
    const log = f.createLipSyncLog(f.input);
    await f.runLipSyncGeneration(log);
    expect(f.counts()).toEqual({ posts: 1, polls: 1, downloads: 1, supports: 1 });
    expect(f.events.indexOf("POST")).toBeGreaterThan(f.events.indexOf("save:lip_sync_generation_logs:queued"));
    expect(f.events.indexOf("archive")).toBeGreaterThan(f.events.indexOf("store-output"));
    expect(f.events.at(-1)).toBe("save:lip_sync_generation_logs:success");
    expect(f.lipSyncGenerationLogs.get(log.id)).toMatchObject({ status: "success", remoteCompleted: true, resumeAvailable: false });
    expect([...f.archives.values()][0].metadata).toMatchObject({ source: "lip-sync", generationId: log.id, outputId: log.outputStorageKey, taskId: log.task.id });
    expect(f.stores.get("lip_sync_generation_logs").size).toBe(1);
});

test("存储失败绝不发送生成POST", async () => {
    const f = fixture({ writeError: (store: string) => store === "lip_sync_generation_logs" });
    await expect(f.runLipSyncGeneration(f.createLipSyncLog(f.input))).rejects.toThrow("磁盘写入失败");
    expect(f.counts().posts).toBe(0);
    expect(f.counts().polls).toBe(0);
});

test("刷新只查询预存任务，StrictMode和退订不会创建第二份轮询", async () => {
    const gate = deferred<any>();
    let pollCalls = 0;
    const f = fixture({
        waitForVideoGenerationTask: async () => {
            pollCalls++;
            return gate.promise;
        },
    });
    const log = { ...f.createLipSyncLog(f.input), submissionAttempted: true, status: "running" };
    await f.lipSyncGenerationLogs.save(log);
    const unsubscribe = f.lipSyncGenerationLogs.subscribe(() => {});
    const a = f.runLipSyncGeneration(log, true);
    unsubscribe();
    const b = f.runLipSyncGeneration(log, true);
    expect(a).toBe(b);
    gate.resolve({ blob: new Blob(["video"]) });
    await a;
    expect(pollCalls).toBe(1);
    expect(f.counts().posts).toBe(0);
    expect(f.counts().supports).toBe(0);
    expect(f.lipSyncGenerationLogs.get(log.id).status).toBe("success");
});

test("404或网络失联保留原ID可恢复，不重采样", async () => {
    let failed = true;
    const f = fixture({
        waitForVideoGenerationTask: async () => {
            if (failed) throw new Error("404 暂未找到任务");
            return { blob: new Blob(["video"]) };
        },
    });
    const log = f.createLipSyncLog(f.input);
    await f.runLipSyncGeneration(log);
    expect(f.lipSyncGenerationLogs.get(log.id)).toMatchObject({ status: "interrupted", resumeAvailable: true, task: log.task });
    failed = false;
    await f.runLipSyncGeneration(f.lipSyncGenerationLogs.get(log.id), true);
    expect(f.counts().posts).toBe(1);
    expect(f.lipSyncGenerationLogs.get(log.id).status).toBe("success");
});

test("归档失败保留已存视频，恢复不POST不下载，成功之后才进入终态", async () => {
    let archiveFails = true;
    const f = fixture({
        archiveGenerationOutput: async () => {
            if (archiveFails) throw new Error("资产目录写入失败");
        },
    });
    const log = f.createLipSyncLog(f.input);
    await f.runLipSyncGeneration(log);
    expect(f.lipSyncGenerationLogs.get(log.id)).toMatchObject({ status: "interrupted", remoteCompleted: true, resumeAvailable: true, video: { storageKey: log.outputStorageKey } });
    archiveFails = false;
    await f.runLipSyncGeneration(f.lipSyncGenerationLogs.get(log.id), true);
    expect(f.counts()).toEqual({ posts: 1, polls: 1, downloads: 1, supports: 1 });
    expect(f.lipSyncGenerationLogs.get(log.id).status).toBe("success");
});

test("已完成视频本地副本丢失只GET原任务重取，不重新提交", async () => {
    const f = fixture();
    const log = { ...f.createLipSyncLog(f.input), status: "success", submissionAttempted: true, remoteCompleted: true, video: { storageKey: "video:missing", url: "", bytes: 5, mimeType: "video/mp4" } };
    await f.lipSyncGenerationLogs.save(log);
    await f.runLipSyncGeneration(log, true);
    expect(f.counts()).toEqual({ posts: 0, polls: 1, downloads: 1, supports: 0 });
    expect(f.lipSyncGenerationLogs.get(log.id).status).toBe("success");
});

test("取消失败不置cancelled、不Abort轮询；之后继续按原ID查询", async () => {
    const f = fixture({
        cancelVideoGenerationTask: async () => {
            throw new Error("网关不可达");
        },
    });
    const log = { ...f.createLipSyncLog(f.input), status: "interrupted", submissionAttempted: true, resumeAvailable: true };
    await f.lipSyncGenerationLogs.save(log);
    await expect(f.cancelLipSyncGeneration(log.id)).rejects.toThrow("网关不可达");
    expect(f.lipSyncGenerationLogs.get(log.id)).toMatchObject({ status: "interrupted", cancelRequested: false, resumeAvailable: true, task: log.task });
    await f.runLipSyncGeneration(f.lipSyncGenerationLogs.get(log.id), true);
    expect(f.counts().posts).toBe(0);
    expect(f.lipSyncGenerationLogs.get(log.id).status).toBe("success");
});

test("网关明确确认取消后才停止轮询并置终态，迟到结果不归档", async () => {
    const entered = deferred();
    const gate = deferred<any>();
    let signal: AbortSignal | undefined;
    const f = fixture({
        waitForVideoGenerationTask: async (_config: any, _task: any, options: any) => {
            signal = options.signal;
            entered.resolve();
            return gate.promise;
        },
    });
    const log = f.createLipSyncLog(f.input);
    const run = f.runLipSyncGeneration(log);
    await entered.promise;
    await f.cancelLipSyncGeneration(log.id);
    expect(signal?.aborted).toBe(true);
    expect(f.lipSyncGenerationLogs.get(log.id).status).toBe("cancelled");
    gate.resolve({ blob: new Blob(["late"]) });
    await run;
    expect(f.archives.size).toBe(0);
});

test("依赖检查期间主动取消，不提交任何任务", async () => {
    const entered = deferred();
    const gate = deferred();
    const f = fixture({
        ensureVideoTaskSupport: async () => {
            entered.resolve();
            await gate.promise;
        },
    });
    const log = f.createLipSyncLog(f.input);
    const running = f.runLipSyncGeneration(log);
    await entered.promise;
    await f.cancelLipSyncGeneration(log.id);
    gate.resolve();
    await running;
    expect(f.counts().posts).toBe(0);
    expect(f.lipSyncGenerationLogs.get(log.id).status).toBe("cancelled");
});

test("草稿和历史序列化只保存storageKey，不保存失效blobURL", async () => {
    const f = fixture();
    const saved = f.serializeLipSyncDraft(f.input);
    expect(saved.reference.url).toBe("");
    expect(saved.audio.url).toBe("");
    expect(saved.reference.storageKey).toBe("image:ref");
    f.blobs.set("image:ref", new Blob(["image"]));
    f.blobs.set("audio:ref", new Blob(["audio"]));
    const restored = await f.normalizeLipSyncDraft(saved);
    expect(restored.reference.url).toBe("blob:resolved-image:ref");
    expect(restored.audio.url).toBe("blob:resolved-audio:ref");
    const log = f.serializeLipSyncLog({ ...f.createLipSyncLog(f.input), video: { url: "blob:result", storageKey: "video:result" } });
    expect(log.video.url).toBe("");
});

test("刷新恢复最新历史，显式新建的空草稿优先且保留原历史", async () => {
    const f = fixture();
    const log = f.createLipSyncLog(f.input);
    expect(f.restoreLipSyncDraft(null, [log]).activeLogId).toBe(log.id);
    const empty = f.newLipSyncDraft();
    expect(f.restoreLipSyncDraft(empty, [log])).toEqual(empty);
    let persisted: any = null;
    const gate = deferred();
    const controller = f.createLipSyncDraftController({
        read: async () => null,
        write: async (draft: any) => {
            if (draft.activeLogId) await gate.promise;
            persisted = structuredClone(draft);
        },
    });
    await controller.load([log]);
    const oldWrite = controller.save(log.input);
    const freshWrite = controller.save(empty);
    gate.resolve();
    await Promise.all([oldWrite, freshWrite]);
    expect(persisted.activeLogId).toBeNull();
    expect(controller.getSnapshot().draft).toEqual(empty);
    expect(f.restoreLipSyncDraft(persisted, [log])).toEqual(empty);
});

test("上传serial阻止历史切换和新上传后的迟到回写，音频与图片独立", () => {
    const f = fixture();
    const guard = f.createLipSyncMediaGuard();
    const first = guard.begin("image");
    const audio = guard.begin("audio");
    const second = guard.begin("image");
    expect(first()).toBe(false);
    expect(second()).toBe(true);
    expect(audio()).toBe(true);
    guard.invalidate();
    expect(second()).toBe(false);
    expect(audio()).toBe(false);
});

test("现有资产保留文件引用，不重新上传原图与音频", async () => {
    let uploads = 0;
    const f = fixture({
        uploadImage: async () => {
            uploads++;
        },
        uploadMediaFile: async () => {
            uploads++;
        },
    });
    f.blobs.set("image:ref", new Blob(["img"], { type: "image/png" }));
    f.blobs.set("audio:ref", new Blob(["audio"], { type: "audio/wav" }));
    const image = await f.prepareLipSyncMedia("image", { name: "人物", storageKey: "image:ref", url: "blob:stale", width: 100, height: 200 });
    const audio = await f.prepareLipSyncMedia("audio", { name: "声音", storageKey: "audio:ref", url: "blob:stale" });
    expect(image.storageKey).toBe("image:ref");
    expect(audio.storageKey).toBe("audio:ref");
    expect(audio.durationMs).toBe(18000);
    expect(audio.name).toBe("声音");
    expect(audio.type).toBe("audio/wav");
    const restored = await f.normalizeLipSyncDraft(f.serializeLipSyncDraft({ ...f.input, audio }));
    expect(restored.audio).toMatchObject({ name: "声音", type: "audio/wav", storageKey: "audio:ref", url: "blob:resolved-audio:ref" });
    expect(uploads).toBe(0);
});

test("旧资产草稿提交时读取真实Blob并补文件名，显示标题和本地存储不变", async () => {
    const videoSource = readFileSync(new URL("../src/services/api/video.ts", import.meta.url), "utf8");
    const videoAst = ts.createSourceFile("video.ts", videoSource, ts.ScriptTarget.Latest, true);
    const selected = videoAst.statements.filter((node) => ts.isFunctionDeclaration(node) && ["referenceMediaToFile", "referenceMediaFileInfo"].includes(node.name?.text || "")).map((node) => node.getText(videoAst)).join("\n");
    const compiled = ts.transpileModule(selected, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const blob = new Blob(["RIFF", new Uint8Array([36, 0, 0, 0]), "WAVE"], { type: "audio/wav" });
    const reference = { name: "音色设计 · 测试台词", type: "audio/*", storageKey: "audio:old-asset", url: "" };
    const before = JSON.stringify(reference);
    const toFile = new Function("getMediaBlob", "resolveMediaUrl", "apiText", compiled + "\nreturn referenceMediaToFile;")(
        async (key: string) => { expect(key).toBe(reference.storageKey); return blob; },
        async () => { throw new Error("已有Blob不能再取过期URL"); },
        (key: string) => key,
    );
    const file = await toFile(reference, "ref.mp3", "invalidReferenceAudio");
    expect(file.name).toBe("音色设计 · 测试台词.wav");
    expect(file.type).toBe("audio/wav");
    expect(await file.arrayBuffer()).toEqual(await blob.arrayBuffer());
    expect(JSON.stringify(reference)).toBe(before);
});

test("页面仅显示最终视频并保留原生控制、明确上传、历史和无删除入口", () => {
    expect(page).toContain("useSyncExternalStore(lipSyncGenerationLogs.subscribe");
    expect(page).toContain("useSyncExternalStore(lipSyncDrafts.subscribe");
    expect(page).toContain("AssetPickerModal");
    expect(page).toContain("CANVAS_ASSET_MIME");
    expect(page.match(/<video[^>]+controls/g)?.length).toBe(3);
    expect(page).toContain("<audio");
    expect(page).toContain("新建不删除历史");
    expect(page).toContain('data-testid="lip-sync-history"');
    expect(page).toContain("resultVideoRef.current?.pause()");
    expect(page).toContain("expandedVideoRef.current?.pause()");
    expect(page).toContain("onLoadedMetadata");
    expect(page).toContain("只显示最终视频");
    expect(page).not.toContain("onPreview");
    expect(page).not.toContain("removeAsset");
    expect(page).not.toContain("deleteStoredMedia");
    expect(page).not.toContain("abort(");
});
