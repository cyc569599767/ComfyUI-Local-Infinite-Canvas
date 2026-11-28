import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { isAnimeToRealModel, animeToRealConfig, animeToRealPromptDefaults, ANIME_TO_REAL_NEGATIVE_PROMPT, ANIME_TO_REAL_WORKFLOW, ANIME_TO_REAL_LOCAL6_WORKFLOW, ANIME_TO_REAL_SIGMAS } from "../src/lib/anime-to-real";
import { createGenerationLogController, generationIsActive, recoverGenerationStatus, type GenerationLogBase } from "../src/lib/generation-log";

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}
function memoryController<T extends GenerationLogBase>(initial: T[] = []) {
    const saved = new Map(initial.map((item) => [item.id, structuredClone(item)]));
    const writes: T[] = [];
    const controller = createGenerationLogController<T>({
        read: async () => [...saved.values()],
        write: async (log) => {
            writes.push(structuredClone(log));
            saved.set(log.id, structuredClone(log));
        },
        remove: async (id) => {
            saved.delete(id);
        },
    });
    return { controller, saved, writes };
}
test("执行锁释放后通知订阅者，终态按钮不残留禁用", async () => {
    const { controller } = memoryController<GenerationLogBase>();
    const observed: boolean[] = [];
    controller.subscribe(() => observed.push(controller.isRunning("finish")));
    await controller.run("finish", async () => {
        await controller.save({ id: "finish", createdAt: 1, status: "success" });
    });
    expect(observed).toContain(true);
    expect(observed.at(-1)).toBe(false);
    expect(controller.isRunning("finish")).toBe(false);
});

const log = (patch: Record<string, unknown> = {}) => ({
    id: "generation",
    createdAt: Date.now(),
    title: "测试",
    prompt: "测试提示词",
    model: "image-model",
    status: "queued" as const,
    config: { count: "2" },
    references: [],
    images: [],
    durationMs: 0,
    successCount: 0,
    failCount: 0,
    imageCount: 2,
    results: [
        { id: "slot-0", status: "pending" },
        { id: "slot-1", status: "pending" },
    ],
    ...patch,
});

// 提取页面原始函数进行接线测试；不加载 React/存储模块，不触碰真实数据或浏览器。
function loadPageFunctions(kind: "image" | "video", names: string[], bindings: Record<string, unknown>) {
    const source = readFileSync(new URL(`../src/pages/${kind}/index.tsx`, import.meta.url), "utf8");
    const ast = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const selected = ast.statements
        .filter((node) => ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text))
        .map((node) => node.getText(ast))
        .join("\n");
    expect(selected).not.toBe("");
    const code = ts.transpileModule(selected, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const exports: Record<string, any> = {};
    new Function("exports", ...Object.keys(bindings), code + `\nObject.assign(exports, {${names.join(",")}});`)(exports, ...Object.values(bindings));
    return { ...exports, source };
}
const i18n = { t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue || key };

test("共享记录提交即出现，持久化串行且完成不增加第二条", async () => {
    const { controller, writes } = memoryController<any>();
    await controller.load();
    const saving = controller.save(log());
    expect(controller.getSnapshot().logs).toHaveLength(1);
    expect(controller.get("generation")?.status).toBe("queued");
    await saving;
    await Promise.all([controller.update("generation", { status: "running" }), controller.update("generation", { status: "success" })]);
    expect(writes.map((item) => item.status)).toEqual(["queued", "running", "success"]);
    expect(controller.getSnapshot().logs).toHaveLength(1);
});

test("页面退订重订不取消任务，重复启动复用单个Promise", async () => {
    const { controller } = memoryController<any>();
    const gate = deferred<void>();
    let calls = 0;
    const unsubscribe = controller.subscribe(() => {});
    const first = controller.run("generation", async () => {
        calls++;
        await controller.save(log());
        await gate.promise;
        await controller.update("generation", { status: "success" });
    });
    unsubscribe();
    const second = controller.run("generation", async () => {
        calls++;
    });
    expect(first).toBe(second);
    expect(calls).toBe(1);
    await controller.remove(["generation"]);
    expect(controller.get("generation")).toBeDefined();
    gate.resolve();
    await first;
    expect(controller.get("generation")?.status).toBe("success");
});

test("旧状态兼容，刷新图片中断、视频可恢复，绝不伪成功", () => {
    for (const status of ["pending", "queued", "running"] as const) {
        const old = { id: "old", createdAt: 1, status };
        expect(generationIsActive(old)).toBe(true);
        expect(recoverGenerationStatus(old, false, false)).toBe("interrupted");
        expect(recoverGenerationStatus(old, true, false)).toBe(status);
        expect(recoverGenerationStatus(old, false, true)).toBe(status);
    }
    expect(recoverGenerationStatus({ id: "old", createdAt: 1, status: "success" }, false, false)).toBe("success");
});

test("存储失败可见，加载失败不能假装空历史成功", async () => {
    const controller = createGenerationLogController<any>({
        read: async () => {
            throw new Error("磁盘读失败");
        },
        write: async () => {
            throw new Error("磁盘写失败");
        },
        remove: async () => {},
    });
    await expect(controller.load()).rejects.toThrow("磁盘读失败");
    expect(controller.getSnapshot().ready).toBe(false);
    await expect(controller.save(log())).rejects.toThrow("磁盘写失败");
    expect(controller.getSnapshot().error).toBe("磁盘写失败");
});

function imageFixture(overrides: Record<string, unknown> = {}) {
    const { controller, saved, writes } = memoryController<any>();
    const archived: Array<{ id: string; output: string; asset: any }> = [];
    const imageControllers = new Map<string, AbortController>();
    const bindings = {
        imageTaskBaseUrl: () => "",
        isAnimeToRealModel,
        imageGenerationLogs: controller,
        generationIsActive,
        imageControllers,
        i18n,
        useWorkbenchAgentStore: { getState: () => ({ updateTask() {} }) },
        requestGeneration: async () => [{ dataUrl: "fixture" }],
        requestEdit: async () => [{ dataUrl: "fixture" }],
        uploadImage: async () => ({ url: "blob:fixture", storageKey: "image:fixture", width: 10, height: 10, bytes: 10, mimeType: "image/png" }),
        archiveGenerationOutput: async (id: string, output: string, asset: any) => {
            archived.push({ id, output, asset });
        },
        ...overrides,
    };
    return { ...loadPageFunctions("image", ["runImageGeneration", "imageLogResults", "updateResultAt"], bindings), controller, saved, writes, archived, imageControllers };
}

test("图片接线：请求前占位落盘，批量逐项更新同一记录并自动归档", async () => {
    const gate = deferred<Array<{ dataUrl: string }>>();
    let calls = 0;
    const fixture = imageFixture({
        requestGeneration: async () => {
            calls++;
            expect(fixture.saved.get("generation").status).toBe("running");
            return gate.promise;
        },
    });
    const running = fixture.runImageGeneration(log(), {});
    expect(fixture.controller.getSnapshot().logs).toHaveLength(1);
    expect(fixture.controller.get("generation").status).toBe("queued");
    gate.resolve([{ dataUrl: "fixture" }]);
    await running;
    expect(calls).toBe(2);
    expect(fixture.controller.get("generation")).toMatchObject({ status: "success", successCount: 2, failCount: 0 });
    expect(fixture.controller.get("generation").images).toHaveLength(2);
    expect(new Set(fixture.archived.map((item: any) => item.output)).size).toBe(2);
    expect(fixture.archived).toHaveLength(2);
    expect(fixture.archived.every((item: any) => item.asset.metadata.prompt === "测试提示词" && item.asset.metadata.model === "image-model")).toBe(true);
    expect(fixture.saved.size).toBe(1);
    expect(fixture.source).not.toContain("!LOCAL_ONLY");
    expect(fixture.source).toContain("onSelect={setPrompt}");
    expect(fixture.source).toContain("useSyncExternalStore(imageGenerationLogs.subscribe");
});

test("图片部分失败保留已有产物与原始错误，空产物不生成坏图", async () => {
    let calls = 0;
    const fixture = imageFixture({
        requestGeneration: async () => {
            if (calls++) throw new Error("显存不足");
            return [{ dataUrl: "fixture" }];
        },
    });
    await fixture.runImageGeneration(log(), {});
    const result = fixture.controller.get("generation");
    expect(result).toMatchObject({ status: "failed", successCount: 1, failCount: 1, error: "显存不足" });
    expect(result.images).toHaveLength(1);
    expect(fixture.imageLogResults(result).filter((item: any) => item.status === "failed")[0].error).toBe("显存不足");
    expect(fixture.imageLogResults({ ...log(), results: undefined, status: "failed", failCount: 1, error: "旧失败" })[0]).toMatchObject({ status: "failed", error: "旧失败" });
});

test("图片同步取消只来自显式用户动作，不写成功或归档迟到结果", async () => {
    const gate = deferred<Array<{ dataUrl: string }>>();
    const entered = deferred<void>();
    const fixture = imageFixture({
        requestGeneration: async () => {
            entered.resolve();
            return gate.promise;
        },
    });
    const pending = fixture.runImageGeneration(log(), {});
    await entered.promise;
    fixture.imageControllers.get("generation")!.abort("user-stop");
    gate.resolve([{ dataUrl: "late" }]);
    await pending;
    expect(fixture.controller.get("generation").status).toBe("cancelled");
    expect(fixture.archived).toHaveLength(0);
});

test("单张删除同步记录计数，空记录刷新不复活，不触及资产文件", async () => {
    const { controller } = memoryController<any>();
    const funcs = loadPageFunctions("image", ["deleteImageResult", "imageLogResults"], { imageGenerationLogs: controller, generationIsActive, i18n });
    const images = ["a", "b", "c"].map((id) => ({ id, dataUrl: id }));
    await controller.save(log({ status: "success", images, successCount: 3, imageCount: 3, results: images.map((image) => ({ id: image.id, image, status: "success" })) }));
    await funcs.deleteImageResult("generation", "b");
    expect(controller.get("generation")).toMatchObject({ successCount: 2, imageCount: 2 });
    expect(controller.get("generation").images.map((x: any) => x.id)).toEqual(["a", "c"]);
    await funcs.deleteImageResult("generation", "a");
    await funcs.deleteImageResult("generation", "c");
    expect(funcs.imageLogResults(controller.get("generation"))).toEqual([]);
    expect(controller.get("generation").images).toEqual([]);
    await controller.update("generation", { status: "running", results: [{ id: "running", status: "pending" }] });
    await funcs.deleteImageResult("generation", "running");
    expect(controller.get("generation").results).toHaveLength(1);
});

function asyncImageFixture(overrides: Record<string, unknown> = {}) {
    const { controller, saved, writes } = memoryController<any>();
    let ids = 0,
        posts = 0,
        polls = 0;
    const bindings = {
        imageGenerationLogs: controller,
        generationIsActive,
        i18n,
        imageTaskBaseUrl: () => "http://127.0.0.1:123/v1",
        isAnimeToRealModel,
        animeToRealConfig,
        LOCAL_GATEWAY_BASE_URL: "http://127.0.0.1:123/v1",
        ensureImageTaskSupport: async () => {},
        createImageTaskId: () => `image_${++ids}`,
        ImageTaskError: class extends Error {
            constructor(
                message: string,
                public terminal = false,
                public status?: string,
            ) {
                super(message);
            }
        },
        requestGeneration: async (_config: unknown, _prompt: unknown, options: any) => {
            posts++;
            expect(saved.get("generation").results.every((r: any) => r.task?.id)).toBe(true);
            expect(options.submitOnly).toBe(true);
        },
        requestEdit: async () => {},
        cancelImageTask: async () => {},
        waitForImageTask: async (task: any, options: any) => {
            polls++;
            options?.onProgress?.({ status: "running", steps: { step: 2, total: 8 } });
            return [{ id: task.id, dataUrl: task.id }];
        },
        uploadImage: async (dataUrl: string) => ({ url: dataUrl, storageKey: dataUrl, width: 10, height: 10, bytes: 10 }),
        archiveGenerationOutput: async () => {},
        useWorkbenchAgentStore: { getState: () => ({ updateTask() {} }) },
        ...overrides,
    };
    return { ...loadPageFunctions("image", ["runAsyncImageGeneration", "imageLogResults"], bindings), controller, saved, writes, counts: () => ({ posts, polls }) };
}
test("动漫转真人使用已存本地配置，刷新不创建任务且恢复结果自动归档", async () => {
    let submitted: any;
    const assets: any[] = [];
    const f = asyncImageFixture({
        requestEdit: async (config: any, _prompt: string, refs: any[], options: any) => {
            submitted = { config, refs, options };
        },
        archiveGenerationOutput: async (_id: string, _out: string, asset: any) => {
            assets.push(asset);
        },
    });
    const request = log({
        model: ANIME_TO_REAL_WORKFLOW,
        config: { size: "864x1152", count: "1", params: { steps: 8, cfg: 1, seed: 0, negativePrompt: "blur" } },
        references: [{ id: "ref", storageKey: "image:ref", dataUrl: "blob:ref" }],
        results: [{ id: "slot-0", status: "pending" }],
    });
    await f.runAsyncImageGeneration(request, { model: "cloud" }, false);
    expect(submitted.config.model).toBe(ANIME_TO_REAL_WORKFLOW);
    expect(submitted.config.baseUrl).toBe("http://127.0.0.1:123/v1");
    expect(submitted.config.params.fixedSize).toBe(true);
    expect(submitted.options.negative).toBe("blur");
    expect(assets[0].metadata).toMatchObject({ source: "anime-to-real", params: { seed: 0 } });
    const old = log({ ...request, status: "running", results: [{ id: "old", status: "pending", task: { id: "image_saved", baseUrl: "http://127.0.0.1:123" } }] });
    submitted = undefined;
    await f.controller.save(old);
    await f.runAsyncImageGeneration(old, {}, true);
    expect(submitted).toBeUndefined();
    expect(f.controller.get("generation").status).toBe("success");
});

test("本地六步提交与刷新保留独立模型ID，强制规范参数且不重复采样", async () => {
    let submitted: any;
    const f = asyncImageFixture({
        requestEdit: async (config: any, _prompt: any, _refs: any, options: any) => {
            submitted = { config, options };
        },
    });
    const request = log({ model: ANIME_TO_REAL_LOCAL6_WORKFLOW, config: { size: "512x704", count: "1", params: { steps: 8, cfg: 7, seed: 0 } }, references: [{ id: "ref", dataUrl: "ref" }], results: [{ id: "slot-0", status: "pending" }] });
    await f.runAsyncImageGeneration(request, {}, false);
    expect(submitted.config.model).toBe(ANIME_TO_REAL_LOCAL6_WORKFLOW);
    expect(submitted.options.params).toMatchObject({ steps: 6, cfg: 1, sigmas: ANIME_TO_REAL_SIGMAS });
    const old = { ...request, status: "running", results: [{ id: "slot-0", status: "pending", task: { id: "image_local6", baseUrl: "http://localhost:123" } }] };
    await f.controller.save(old);
    submitted = undefined;
    await f.runAsyncImageGeneration(old, { model: ANIME_TO_REAL_WORKFLOW }, true);
    expect(submitted).toBeUndefined();
    expect(f.controller.get("generation").model).toBe(ANIME_TO_REAL_LOCAL6_WORKFLOW);
    expect(f.controller.get("generation").status).toBe("success");
});

test("通用正负提示词按草稿提交，历史自定义和显式空负向保持原样", async () => {
    const defaults = animeToRealPromptDefaults({ seed: 42, realismStrength: 0.7 });
    for (const [prompt, negative] of [
        [defaults.prompt, ANIME_TO_REAL_NEGATIVE_PROMPT],
        ["历史人物专用提示词", "old negative"],
        ["不使用负向提示词", ""],
    ]) {
        let submitted: any;
        const f = asyncImageFixture({
            requestEdit: async (config: any, text: string, _refs: any[], options: any) => {
                submitted = { config, text, options };
            },
        });
        const request = log({
            model: ANIME_TO_REAL_LOCAL6_WORKFLOW,
            prompt,
            config: { size: "1344x768", count: "1", params: { ...defaults.params, negativePrompt: negative } },
            references: [{ id: "ref", dataUrl: "ref" }],
            results: [{ id: "slot-0", status: "pending" }],
        });
        await f.runAsyncImageGeneration(request, {}, false);
        expect(submitted.text).toBe(prompt);
        expect(submitted.options.negative).toBe(negative);
        expect(submitted.options.params).toMatchObject({ seed: 42, realismStrength: 0.7, negativePrompt: negative });
        expect(f.controller.get("generation").prompt).toBe(prompt);
        expect(f.controller.get("generation").config.params.negativePrompt).toBe(negative);
    }
});

test("后台图片整批ID先落盘，完成原记录并显示步骤", async () => {
    const f = asyncImageFixture();
    await f.runAsyncImageGeneration(log(), {}, false);
    expect(f.counts()).toEqual({ posts: 2, polls: 2 });
    expect(f.controller.get("generation")).toMatchObject({ status: "success", successCount: 2 });
    expect(f.writes.some((x: any) => x.results.some((r: any) => r.steps?.step === 2))).toBe(true);
});
test("后台图片刷新只GET，保留成功项，StrictMode不会重复查询", async () => {
    const f = asyncImageFixture();
    const old = log({
        status: "running",
        results: [
            { id: "done", status: "success", image: { id: "saved", dataUrl: "saved" } },
            { id: "pending", status: "pending", task: { id: "image_old", baseUrl: "http://127.0.0.1:123" } },
        ],
    });
    await f.controller.save(old);
    await Promise.all([f.runAsyncImageGeneration(old, {}, true), f.runAsyncImageGeneration(old, {}, true)]);
    expect(f.counts()).toEqual({ posts: 0, polls: 1 });
    expect(f.controller.get("generation")).toMatchObject({ status: "success", successCount: 2 });
});
test("后台图片网络错误保留ID，继续查询不重提交", async () => {
    const f = asyncImageFixture({
        waitForImageTask: async () => {
            throw new Error("offline");
        },
    });
    await f.runAsyncImageGeneration(log(), {}, false);
    expect(f.controller.get("generation")).toMatchObject({ status: "interrupted", resumeAvailable: true });
    expect(f.controller.get("generation").results.every((r: any) => r.task && r.status === "pending")).toBe(true);
});
test("旧网关能力检查失败不发生成请求", async () => {
    const f = asyncImageFixture({
        ensureImageTaskSupport: async () => {
            throw new Error("restart gateway");
        },
    });
    await f.runAsyncImageGeneration(log(), {}, false);
    expect(f.counts()).toEqual({ posts: 0, polls: 0 });
    expect(f.controller.get("generation").status).toBe("failed");
});

test("多产物归档失败后按旧任务恢复，已存图片不重新下载", async () => {
    let archiveCalls = 0,
        downloads = 0,
        failed = false;
    const f = asyncImageFixture({
        waitForImageTask: async () => [{ dataUrl: "one" }, { dataUrl: "two" }],
        uploadImage: async (url: string) => {
            downloads++;
            return { url, storageKey: url, width: 1, height: 1, bytes: 1 };
        },
        archiveGenerationOutput: async () => {
            archiveCalls++;
            if (!failed && archiveCalls === 2) {
                failed = true;
                throw new Error("storage failed");
            }
        },
    });
    const one = log({ results: [{ id: "slot-0", status: "pending" }], imageCount: 1 });
    await f.runAsyncImageGeneration(one, {}, false);
    expect(f.controller.get("generation")).toMatchObject({ status: "interrupted", resumeAvailable: true });
    expect(downloads).toBe(2);
    await f.runAsyncImageGeneration(f.controller.get("generation"), {}, true);
    expect(f.controller.get("generation")).toMatchObject({ status: "success", successCount: 2 });
    expect(downloads).toBe(2);
    expect(f.counts().posts).toBe(1);
});

test("后台图片能力检查期间取消不提交任何图片", async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const f = asyncImageFixture({
        ensureImageTaskSupport: async () => {
            entered.resolve();
            await gate.promise;
        },
    });
    const pending = f.runAsyncImageGeneration(log(), {}, false);
    await entered.promise;
    await f.controller.update("generation", { cancelRequested: true });
    gate.resolve();
    await pending;
    expect(f.counts().posts).toBe(0);
    expect(f.controller.get("generation").status).toBe("cancelled");
});

function videoFixture(overrides: Record<string, unknown> = {}) {
    const { controller, saved, writes } = memoryController<any>();
    let creates = 0,
        polls = 0,
        archives = 0;
    const archivedAssets: any[] = [];
    const task = { id: "remote-1", provider: "openai", model: "video-test" };
    const bindings = {
        videoGenerationLogs: controller,
        generationIsActive,
        i18n,
        useWorkbenchAgentStore: { getState: () => ({ updateTask() {} }) },
        createVideoGenerationTask: async () => {
            creates++;
            expect(saved.get("generation").status).toBe("queued");
            return task;
        },
        readVideoTaskResumeInfo: async () => ({ status: "completed" }),
        pollVideoGenerationTask: async () => {
            polls++;
            expect(saved.get("generation").task).toEqual(task);
            return { status: "completed", result: { url: "fixture-video" } };
        },
        cancelVideoGenerationTask: async () => {},
        storeGeneratedVideo: async () => ({ url: "blob:video", storageKey: "video:fixture", bytes: 10, mimeType: "video/mp4" }),
        archiveGenerationOutput: async (_id: string, _output: string, asset: any) => {
            archives++;
            archivedAssets.push(asset);
        },
        delay: async () => {},
        ...overrides,
    };
    return { ...loadPageFunctions("video", ["runVideoGeneration", "videoLogResults"], bindings), controller, saved, writes, task, archivedAssets, counts: () => ({ creates, polls, archives }) };
}

test("视频提交前占位、task ID持久化再轮询、成功只更新原记录", async () => {
    const fixture = videoFixture();
    const pending = fixture.runVideoGeneration(log(), {});
    expect(fixture.controller.get("generation").status).toBe("queued");
    await pending;
    expect(fixture.counts()).toEqual({ creates: 1, polls: 1, archives: 1 });
    expect(fixture.archivedAssets[0]).toMatchObject({ metadata: { prompt: "测试提示词", model: "image-model" } });
    expect(fixture.saved.size).toBe(1);
    expect(fixture.controller.get("generation").status).toBe("success");
    expect(fixture.source).not.toContain("activeLogIdsRef");
    expect(fixture.source).toContain("useSyncExternalStore(videoGenerationLogs.subscribe");
});

test("视频刷新/StrictMode恢复只使用旧ID，一份轮询与一份归档", async () => {
    const fixture = videoFixture();
    const previous = log({ status: "pending", task: fixture.task });
    await fixture.controller.save(previous);
    await Promise.all([fixture.runVideoGeneration(previous, {}, true), fixture.runVideoGeneration(previous, {}, true)]);
    expect(fixture.counts()).toEqual({ creates: 0, polls: 1, archives: 1 });
    expect(fixture.saved.size).toBe(1);
});

test("视频排队与执行保留同一ID，远端取消不当失败或成功", async () => {
    const statuses = ["queued", "running", "cancelled"];
    const fixture = videoFixture({ readVideoTaskResumeInfo: async () => ({ status: statuses.shift() }) });
    await fixture.runVideoGeneration(log(), {});
    expect(fixture.writes.some((item) => item.status === "running")).toBe(true);
    expect(fixture.controller.get("generation").status).toBe("cancelled");
    expect(fixture.counts()).toEqual({ creates: 1, polls: 0, archives: 0 });
});

test("视频查询断线允许继续查询原任务，失败原因保留，未重提", async () => {
    const fixture = videoFixture({
        readVideoTaskResumeInfo: async () => {
            throw new Error("网络断开");
        },
    });
    await fixture.runVideoGeneration(log(), {});
    expect(fixture.controller.get("generation")).toMatchObject({ status: "interrupted", resumeAvailable: true, error: "网络断开", task: fixture.task });
    expect(fixture.counts().creates).toBe(1);
});

test("视频创建期间取消保存迟到ID后才取消，取消失败不谎报已停止", async () => {
    const gate = deferred<any>();
    const entered = deferred<void>();
    let cancelled = 0;
    const fixture = videoFixture({
        createVideoGenerationTask: async () => {
            entered.resolve();
            return gate.promise;
        },
        cancelVideoGenerationTask: async () => {
            cancelled++;
            throw new Error("网关不可达");
        },
    });
    const pending = fixture.runVideoGeneration(log(), {});
    await entered.promise;
    await fixture.controller.update("generation", { cancelRequested: true });
    gate.resolve(fixture.task);
    await pending;
    expect(cancelled).toBe(1);
    expect(fixture.controller.get("generation")).toMatchObject({ status: "interrupted", task: fixture.task, resumeAvailable: true });
    expect(fixture.controller.get("generation").error).toContain("网关不可达");
});

test("视频历史引用保护：删资产不删历史文件，二次检查覆盖迟到引用", async () => {
    const source = readFileSync(new URL("../src/services/file-storage.ts", import.meta.url), "utf8");
    const ast = ts.createSourceFile("storage.ts", source, ts.ScriptTarget.Latest, true);
    const names = ["usedMediaKeys", "currentCleanupData", "cleanupUnusedMedia", "collectMediaStorageKeys"];
    const selected = ast.statements
        .filter((node) => ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text))
        .map((node) => node.getText(ast))
        .join("\n");
    const code = ts.transpileModule(selected, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    let scans = 0;
    const deleted: string[] = [];
    const exports: Record<string, any> = {};
    const store = {
        iterate: async (visit: (value: unknown, key: string) => void) => {
            for (const key of ["video:history", "video:late", "audio:lip-sync", "video:lip-sync", "video:lip-sync-archiving", "audio:draft", "video:unused"]) visit({}, key);
        },
    };
    const videoLogStore = {
        iterate: async (visit: (value: unknown) => void) => {
            visit({ video: { storageKey: "video:history" } });
            if (++scans > 1) visit({ video: { storageKey: "video:late" } });
        },
    };
    const lipSyncLogStore = { iterate: async (visit: (value: unknown) => void) => { visit({ audio: { storageKey: "audio:lip-sync" }, result: { storageKey: "video:lip-sync" }, outputStorageKey: "video:lip-sync-archiving" }); } };
    const lipSyncDraftStore = { iterate: async (visit: (value: unknown) => void) => { visit({ audio: { storageKey: "audio:draft" } }); } };
    const empty = { iterate: async () => undefined };
    new Function("exports", "store", "videoLogStore", "lipSyncLogStore", "lipSyncDraftStore", "voiceStudioLogStore", "voiceStudioDraftStore", "songStudioLogStore", "songStudioDraftStore", "digitalHumanLogStore", "deleteStoredMedia", code)(exports, store, videoLogStore, lipSyncLogStore, lipSyncDraftStore, empty, empty, empty, empty, empty, async (keys: string[]) => {
        deleted.push(...keys);
    });
    await exports.cleanupUnusedMedia({});
    expect(scans).toBe(2);
    expect(deleted).toEqual(["video:unused"]);
    expect(source).toContain('storeName: "video_generation_logs"');
});

test("对口型草稿与历史图片被GC保护，读取失败不得删除文件", async () => {
    const source = readFileSync(new URL("../src/services/image-storage.ts", import.meta.url), "utf8");
    const ast = ts.createSourceFile("storage.ts", source, ts.ScriptTarget.Latest, true);
    const names = ["collectUsedImageKeys", "currentCleanupData", "cleanupUnusedImages", "collectImageStorageKeys"];
    const selected = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)).map((node) => node.getText(ast)).join("\n");
    const code = ts.transpileModule(selected, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const exports: Record<string, any> = {};
    const deleted: string[] = [];
    const empty = { iterate: async () => undefined };
    const keys = ["image:lip-history", "image:lip-draft", "image:unused"];
    const store = { iterate: async (visit: (value: unknown, key: string) => void) => { keys.forEach((key) => visit({}, key)); } };
    const lipSyncLogStore = { iterate: async (visit: (value: unknown) => void) => { visit({ visual: { storageKey: "image:lip-history" } }); } };
    let storageFailure = false;
    const lipSyncDraftStore = { iterate: async (visit: (value: unknown) => void) => { if (storageFailure) throw new Error("storage unavailable"); visit({ visual: { storageKey: "image:lip-draft" } }); } };
    new Function("exports", "store", "previewStore", "imageLogStore", "videoLogStore", "lipSyncLogStore", "lipSyncDraftStore", "digitalHumanLogStore", "deleteStoredImages", "deleteImagePreview", code)(exports, store, empty, empty, empty, lipSyncLogStore, lipSyncDraftStore, empty, async (items: string[]) => { deleted.push(...items); }, async () => undefined);
    await exports.cleanupUnusedImages({});
    expect(deleted).toEqual(["image:unused"]);
    deleted.length = 0;
    storageFailure = true;
    await expect(exports.cleanupUnusedImages({})).rejects.toThrow("storage unavailable");
    expect(deleted).toEqual([]);
});

test("视频归档中断恢复使用已存产物，不重新下载或提交", async () => {
    const fixture = videoFixture();
    const previous = log({ task: fixture.task, video: { id: "saved-video", url: "blob:saved", storageKey: "video:saved" } });
    await fixture.controller.save(previous);
    await fixture.runVideoGeneration(previous, {}, true);
    expect(fixture.counts()).toEqual({ creates: 0, polls: 0, archives: 1 });
    expect(fixture.controller.get("generation").status).toBe("success");
});

test("视频远端已完成但本地副本丢失时按原任务取回，不显示生成中或重新提交", async () => {
    const fixture = videoFixture();
    const previous = log({ status: "success", task: fixture.task, video: { id: "saved-video", url: "", storageKey: "video:missing" } });
    await fixture.controller.save(previous);
    expect(fixture.videoLogResults(previous)[0]).toMatchObject({ status: "success", video: previous.video });
    await fixture.runVideoGeneration(previous, {}, true);
    expect(fixture.counts()).toEqual({ creates: 0, polls: 1, archives: 1 });
    expect(fixture.controller.get("generation")).toMatchObject({ status: "success", video: { url: "blob:video", storageKey: "video:fixture" } });
    expect(fixture.source).toContain("function MissingVideoCard");
    expect(fixture.source).toContain("if (current.video?.url)");
});

test("视频缺失本地副本且没有任务 ID时仍显示已完成，不伪装成生成中", () => {
    const fixture = videoFixture();
    const previous = log({ status: "success", video: { id: "saved-video", url: "", storageKey: "video:missing" } });
    expect(fixture.videoLogResults(previous)[0]).toMatchObject({ status: "success" });
    expect(fixture.source).toContain('result.status === "success"');
});

test("图片页刷新后默认恢复最近一条记录，已完成结果不会空白", async () => {
    // 选择逻辑与页面一致：优先进行中，其次最近一条。
    const pickActive = (logs: Array<{ id: string; status: string; createdAt: number }>) => logs.find((log) => generationIsActive(log as any))?.id || logs[0]?.id;
    const completed = { id: "done-log", status: "success", createdAt: 200 };
    expect(pickActive([completed])).toBe("done-log");
    expect(pickActive([{ id: "running", status: "running", createdAt: 100 }, completed])).toBe("running");
    expect(pickActive([])).toBeUndefined();
    const { source } = loadPageFunctions("image", ["imageLogResults"], { imageGenerationLogs: memoryController<any>().controller, generationIsActive, i18n });
    expect(source).toContain("scopedLogs.find(generationIsActive) || scopedLogs[0]");
    expect(source).toContain("value || restoredLog?.id");
});

test("图片已完成但本地副本读不到时，结果区不得渲染成「生成中」", async () => {
    // 根因回归：渲染分支曾用 result.image?.dataUrl 判断，持久化清空 dataUrl 后
    // 读不回 blob 就把 success 记录画成 PendingImageCard（刷新后一直「生成中」）。
    const { source } = loadPageFunctions("image", ["imageLogResults"], { imageGenerationLogs: memoryController<any>().controller, generationIsActive, i18n });
    const page = readFileSync(new URL("../src/pages/image/index.tsx", import.meta.url), "utf8");
    // 关键是先判断槽位状态，再在成功分支内区分本地图片可读与否。
    expect(page).toContain('result.status === "success" ?');
    expect(page).toContain("result.image?.dataUrl ?");
    expect(page).toContain("function MissingImageCard");
    // 无 task 的 pending 槽位刷新后要收敛为中断，不能一直停在生成中。
    expect(page).toContain('status: "interrupted"');
});

test("数字人页面持久化整批素材和任务 ID，刷新只调用原任务查询", () => {
    const source = readFileSync(new URL("../src/pages/digital-human/index.tsx", import.meta.url), "utf8");
    expect(source).toContain('storeName: "digital_human_generation_logs"');
    expect(source).toContain("audio: ReferenceAudio");
    expect(source).toContain("reference: ReferenceImage");
    expect(source).toContain("segments: DigitalHumanSegment[]");
    expect(source).toContain("task?: VideoGenerationTask");
    expect(source).toContain('await patchItem(item.id, { task, status: "running"');
    expect(source).toContain("runDigitalHumanGeneration(log, effectiveConfig, true)");
    expect(source).toContain("createVideoGenerationTask(config, promptForSegment(segment");
});

test("数字人离开页面不停止后台批次或本地订阅，显式停止才发送取消", () => {
    const source = readFileSync(new URL("../src/pages/digital-human/index.tsx", import.meta.url), "utf8");
    expect(source).not.toContain('abort("page-unload")');
    expect(source).toContain("cancelDigitalHumanBatch(current.backgroundJob.baseUrl");
    expect(source).toContain('controller.abort("user-stop")');
    expect(source).toContain("stopDigitalHumanGeneration");
    expect(source).toContain("archiveDigitalHumanVideo");
    expect(source).toMatch(/result\.video\?\.url\s*\?\s*\(?\s*<video controls/);
});

test("数字人历史记录展示提示词、产物与画面参数", () => {
    const source = readFileSync(new URL("../src/pages/digital-human/index.tsx", import.meta.url), "utf8");
    expect(source).toContain("historyOpen");
    expect(source).toContain("digitalHumanWorkshop.history");
    expect(source).toContain("promptForResult");
    expect(source).toMatch(/result\.video\?\.url\s*\?\s*\(?\s*<video controls/);
    expect(source).toContain("outputSizeForLog(log)");
    expect(source).toContain("setResolution");
    expect(source).toContain("setRatio");
    expect(source).toContain('homeOutputSize({ kind: "video"');
    expect(source).toContain("ratio: current.ratio");
    expect(source).toContain("resolution: current.resolution");
});
