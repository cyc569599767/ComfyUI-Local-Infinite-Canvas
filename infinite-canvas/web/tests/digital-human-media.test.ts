import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { CANVAS_ASSET_MIME, encodeCanvasAssetDrag, resolveDraggedAsset } from "../src/lib/canvas/asset-drag";

const source = readFileSync(new URL("../src/pages/digital-human/index.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const page = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "DigitalHumanPage") as ts.FunctionDeclaration;
const translate = (_key: string, options?: { defaultValue?: string }) => options?.defaultValue || _key;

// 执行页面中的真实函数，不挂载浏览器，也不访问用户本地存储。
function functionsFrom(text: string, names: string[], bindings: Record<string, unknown>) {
    const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    return new Function(...Object.keys(bindings), `${code}\nreturn { ${names.join(",")} };`)(...Object.values(bindings)) as Record<string, any>;
}

function topFunctions(names: string[], bindings: Record<string, unknown>) {
    const selected = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)).map((node) => node.getText(ast)).join("\n");
    return functionsFrom(selected, names, bindings);
}

function pageFunctions(names: string[], bindings: Record<string, unknown>) {
    const selected = page.body!.statements.filter((node) => ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && names.includes(declaration.name.text))).map((node) => node.getText(ast)).join("\n");
    return functionsFrom(selected, names, bindings);
}

function asset(kind: "audio" | "image", id = kind): any {
    return { id, kind, title: `${id}素材`, data: { url: "blob:旧地址", dataUrl: "blob:旧图片", storageKey: `${kind}:${id}`, mimeType: kind === "audio" ? "audio/mpeg" : "image/png", bytes: 10, durationMs: 99000 } };
}

function fixture(overrides: Record<string, unknown> = {}) {
    const assets = [asset("audio"), asset("image")];
    const calls: string[] = [];
    const bindings = {
        File,
        i18n: { t: translate },
        CANVAS_ASSET_MIME,
        resolveDraggedAsset,
        useAssetStore: { getState: () => ({ assets }) },
        uid: (prefix: string) => `${prefix}-新素材`,
        getMediaBlob: async () => new Blob(["audio"], { type: "audio/mpeg" }),
        getImageBlob: async () => new Blob(["image"], { type: "image/png" }),
        resolveMediaUrl: async (key: string, fallback: string) => { calls.push(`resolveAudio:${key}:${fallback}`); return "blob:新音频"; },
        resolveImageUrl: async (key: string, fallback: string) => { calls.push(`resolveImage:${key}:${fallback}`); return "blob:新图片"; },
        readAudioMeta: async (url: string) => { calls.push(`metadata:${url}`); return { durationMs: 12500 }; },
        uploadMediaFile: async () => { calls.push("uploadAudio"); return { url: "blob:上传音频", storageKey: "audio:上传", mimeType: "audio/mpeg", durationMs: 8200 }; },
        uploadImage: async () => { calls.push("uploadImage"); return { url: "blob:上传图片", storageKey: "image:上传", mimeType: "image/png" }; },
        ...overrides,
    };
    return { ...topFunctions(["digitalHumanMediaError", "digitalHumanDropSource", "digitalHumanPickerSource", "validateDigitalHumanFile", "prepareDigitalHumanMedia"], bindings), assets, calls };
}

function transfer(files: File[] = [], raw?: string, extraTypes: string[] = []) {
    return { files, types: [...(files.length ? ["Files"] : []), ...(raw === undefined ? [] : [CANVAS_ASSET_MIME]), ...extraTypes], getData: (type: string) => type === CANVAS_ASSET_MIME ? raw || "" : "https://invalid.example/外部素材" };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

function editorFixture(prepare: (...args: any[]) => Promise<any>) {
    const state: Record<string, any> = {
        audio: { name: "旧音频" }, audioDuration: 99, reference: { name: "旧图片" },
        segments: [{ id: "first", reference: "旧图片" }, { id: "second", reference: "第二镜头" }],
        selected: new Set(["first"]), results: [{ id: "旧结果" }], importing: { audio: false, image: false },
        audioPreviewOpen: true, imagePreviewOpen: true, assetPickerKind: "audio", historyOpen: true,
    };
    const errors: string[] = [];
    const mediaImports = { current: { mounted: true, audio: 0, image: 0 } };
    const hydratedEditor = { current: false };
    const pauses = { inline: 0, modal: 0 };
    const bindings: Record<string, unknown> = {
        mediaImports, hydratedEditor,
        prepareDigitalHumanMedia: prepare,
        inlineAudio: { current: { pause: () => pauses.inline++ } },
        previewAudio: { current: { pause: () => pauses.modal++ } },
        message: { error: (message: string) => errors.push(message) }, t: translate,
    };
    for (const key of ["audio", "audioDuration", "reference", "segments", "selected", "results", "importing", "editorHasNewAudio", "audioPreviewOpen", "imagePreviewOpen", "dragOver", "assetPickerKind", "activeLogId", "segmentSeconds", "resolution", "ratio", "historyOpen"]) {
        bindings[`set${key[0].toUpperCase()}${key.slice(1)}`] = (value: any) => { state[key] = typeof value === "function" ? value(state[key]) : value; };
    }
    const functions = pageFunctions(["importMedia", "closeAudioPreview", "invalidateMediaImports", "loadHistoryLog", "removeReference"], bindings);
    return { ...functions, state, errors, mediaImports, hydratedEditor, pauses, bindings };
}

const audioResult = (name: string, duration = 7) => ({ kind: "audio", audio: { name, url: `blob:${name}` }, duration });

test("拖放只接受本地文件或当前目录资产 ID，拒绝外部 URL 和伪造资产", () => {
    const f = fixture();
    const file = new File(["audio"], "音频.mp3", { type: "audio/mpeg" });
    expect(f.digitalHumanDropSource(transfer([file]), "audio")).toBe(file);
    expect(f.digitalHumanDropSource(transfer([], encodeCanvasAssetDrag("audio")), "audio")).toBe(f.assets[0]);
    for (const raw of [encodeCanvasAssetDrag("不存在"), JSON.stringify(f.assets[0]), "https://invalid.example/a.mp3"]) {
        expect(() => f.digitalHumanDropSource(transfer([], raw), "audio")).toThrow("资产不存在");
    }
    expect(() => f.digitalHumanDropSource(transfer([], undefined, ["text/uri-list"]), "image")).toThrow("不支持外部链接");
    expect(() => f.digitalHumanDropSource(transfer([], encodeCanvasAssetDrag("audio")), "image")).toThrow("图片");
});

test("多文件及文件混合资产整批拒绝，不会选择最后一个静默覆盖", () => {
    const f = fixture();
    const files = [new File(["a"], "a.mp3", { type: "audio/mpeg" }), new File(["b"], "b.png", { type: "image/png" })];
    expect(() => f.digitalHumanDropSource(transfer(files), "audio")).toThrow("本次未更换任何素材");
    expect(() => f.digitalHumanDropSource(transfer(files.slice(0, 1), encodeCanvasAssetDrag("audio")), "audio")).toThrow("一次只能导入一个");
    expect(f.calls).toEqual([]);
});

test("空文件和错误类型在上传前报错，合法文件走原上传接口", async () => {
    const f = fixture();
    await expect(f.prepareDigitalHumanMedia("audio", new File([], "empty.mp3", { type: "audio/mpeg" }))).rejects.toThrow("文件为空");
    await expect(f.prepareDigitalHumanMedia("image", new File(["audio"], "a.mp3", { type: "audio/mpeg" }))).rejects.toThrow("图片");
    expect(f.calls).toEqual([]);
    const audio = await f.prepareDigitalHumanMedia("audio", new File(["audio"], "a.mp3", { type: "audio/mpeg" }));
    expect(audio).toMatchObject({ kind: "audio", duration: 8, audio: { storageKey: "audio:上传", durationMs: 8200 } });
    const image = await f.prepareDigitalHumanMedia("image", new File(["image"], "a.png", { type: "image/png" }));
    expect(image.reference).toMatchObject({ dataUrl: "blob:上传图片", url: "blob:上传图片", storageKey: "image:上传" });
    expect(f.calls).toEqual(["uploadAudio", "uploadImage"]);
});

test("资产复用 storageKey、重新恢复 URL，并读取当前音频时长而非目录旧值", async () => {
    const f = fixture();
    const audio = await f.prepareDigitalHumanMedia("audio", f.assets[0]);
    const image = await f.prepareDigitalHumanMedia("image", f.assets[1]);
    expect(audio).toMatchObject({ duration: 13, audio: { storageKey: "audio:audio", url: "blob:新音频", type: "audio/mpeg", durationMs: 12500 } });
    expect(image.reference).toMatchObject({ storageKey: "image:image", url: "blob:新图片", dataUrl: "blob:新图片" });
    expect(f.calls).toEqual(["resolveAudio:audio:audio:", "metadata:blob:新音频", "resolveImage:image:image:"]);
});

test("选择器回查现存资产，忽略伪造 URL 并拒绝已经删除的条目", async () => {
    const f = fixture();
    const selected = f.digitalHumanPickerSource({ kind: "audio", storageKey: "audio:audio", url: "https://invalid.example/伪造", title: "伪造" }, "audio");
    expect(selected).toBe(f.assets[0]);
    expect(() => f.digitalHumanPickerSource({ kind: "audio", url: "https://invalid.example/伪造", title: "伪造" }, "audio")).toThrow("资产不存在");
    const deleted = f.assets.shift();
    await expect(f.prepareDigitalHumanMedia("audio", deleted)).rejects.toThrow("资产不存在");
});

test("缺失、空白或类型不符的已存素材明确失败，不回退失效 blob 地址", async () => {
    for (const blob of [null, new Blob([], { type: "audio/mpeg" }), new Blob(["image"], { type: "image/png" })]) {
        const f = fixture({ getMediaBlob: async () => blob });
        await expect(f.prepareDigitalHumanMedia("audio", f.assets[0])).rejects.toThrow();
        expect(f.calls).toEqual([]);
    }
    const f = fixture({ resolveImageUrl: async () => "" });
    await expect(f.prepareDigitalHumanMedia("image", f.assets[1])).rejects.toThrow("已丢失");
});

test("音频元数据无效时明确拒绝替换，不沿用上一音频时长", async () => {
    for (const durationMs of [undefined, 0, -1, Infinity, NaN]) {
        const f = fixture({ readAudioMeta: async () => ({ durationMs }) });
        await expect(f.prepareDigitalHumanMedia("audio", f.assets[0])).rejects.toThrow("无法读取此音频的时长");
    }
    const editor = editorFixture(async () => { throw new Error("无法读取此音频的时长"); });
    await editor.importMedia("audio", {});
    expect(editor.state.audio.name).toBe("旧音频");
    expect(editor.state.audioDuration).toBe(99);
    expect(editor.errors).toEqual(["无法读取此音频的时长"]);
});

test("音频导入统一清空分镜、选择和结果，并暂停两个播放器", async () => {
    const f = editorFixture(async () => audioResult("新音频", 12));
    await f.importMedia("audio", {});
    expect(f.state).toMatchObject({ audio: { name: "新音频" }, audioDuration: 12, segments: [], results: [], editorHasNewAudio: true, audioPreviewOpen: false });
    expect(f.state.selected.size).toBe(0);
    expect(f.pauses).toEqual({ inline: 1, modal: 1 });
    expect(f.hydratedEditor.current).toBe(true);
});

test("同槽位后一次导入获胜，迟到失败也不显示错误或清掉新请求状态", async () => {
    const first = deferred<any>();
    const second = deferred<any>();
    let count = 0;
    const f = editorFixture(() => ++count === 1 ? first.promise : second.promise);
    const old = f.importMedia("audio", {});
    const latest = f.importMedia("audio", {});
    first.reject(new Error("迟到失败"));
    await old;
    expect(f.state.importing.audio).toBe(true);
    expect(f.errors).toEqual([]);
    second.resolve(audioResult("最新音频", 4));
    await latest;
    expect(f.state.audio.name).toBe("最新音频");
    expect(f.state.audioDuration).toBe(4);
    expect(f.state.importing.audio).toBe(false);
});

test("后一次成功导入后，前一次迟到成功也不能回滚素材或时长", async () => {
    const first = deferred<any>();
    let count = 0;
    const f = editorFixture(() => ++count === 1 ? first.promise : Promise.resolve(audioResult("最新音频", 3)));
    const old = f.importMedia("audio", {});
    await f.importMedia("audio", {});
    first.resolve(audioResult("迟到音频", 80));
    await old;
    expect(f.state.audio.name).toBe("最新音频");
    expect(f.state.audioDuration).toBe(3);
    expect(f.state.importing.audio).toBe(false);
});

test("加载历史使两个槽位的导入都失效，迟到素材不能覆盖历史", async () => {
    const audio = deferred<any>();
    const image = deferred<any>();
    const f = editorFixture((kind) => kind === "audio" ? audio.promise : image.promise);
    const pending = [f.importMedia("audio", {}), f.importMedia("image", {})];
    const log = { id: "history", audio: { name: "历史音频" }, reference: { name: "历史图片" }, audioDuration: 20, segments: [{ id: "历史镜头" }], selectedSegmentIds: ["历史镜头"], results: [{ id: "历史结果" }] };
    f.loadHistoryLog(log);
    audio.resolve(audioResult("迟到音频"));
    image.resolve({ kind: "image", reference: { name: "迟到图片", url: "blob:迟到" } });
    await Promise.all(pending);
    expect(f.state).toMatchObject({ activeLogId: "history", audio: log.audio, reference: log.reference, segments: log.segments, results: log.results, editorHasNewAudio: false, importing: { audio: false, image: false } });
});

test("卸载或删除参考图使未完成导入失效，不更新编辑器", async () => {
    const pending = deferred<any>();
    const f = editorFixture(() => pending.promise);
    const importing = f.importMedia("audio", {});
    f.mediaImports.current.mounted = false;
    pending.resolve(audioResult("卸载后音频"));
    await importing;
    expect(f.state.audio.name).toBe("旧音频");
    const image = deferred<any>();
    const g = editorFixture(() => image.promise);
    const importingImage = g.importMedia("image", {});
    g.removeReference();
    image.resolve({ kind: "image", reference: { url: "blob:迟到图片" } });
    await importingImage;
    expect(g.state.reference).toBeNull();
    expect(g.state.segments[0].reference).toBe("");
});

test("参考图只更新第一镜头，音频与图片并行导入互不取消", async () => {
    const audio = deferred<any>();
    const image = deferred<any>();
    const f = editorFixture((kind) => kind === "audio" ? audio.promise : image.promise);
    const pending = [f.importMedia("audio", {}), f.importMedia("image", {})];
    image.resolve({ kind: "image", reference: { name: "新图", url: "blob:新图" } });
    await pending[1];
    expect(f.state.segments.map((item: any) => item.reference)).toEqual(["blob:新图", "第二镜头"]);
    expect(f.state.results).toHaveLength(1);
    audio.resolve(audioResult("新音频"));
    await pending[0];
    expect(f.state.reference.name).toBe("新图");
    expect(f.state.audio.name).toBe("新音频");
});

test("迟到日志 hydration 不覆盖新素材、分镜、结果或所选历史", async () => {
    const f = editorFixture(async () => audioResult("用户音频", 11));
    await f.importMedia("audio", {});
    const history = { id: "迟到日志", audio: { name: "旧历史音频" }, reference: { name: "旧历史图片" }, audioDuration: 90, segments: [{ id: "旧历史镜头" }], selectedSegmentIds: ["旧历史镜头"], results: [{ id: "旧历史结果" }] };
    const effects = page.body!.statements.filter((node) => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(ast) === "useEffect");
    const callbacks: Array<() => unknown> = [];
    const bindings = {
        ...f.bindings,
        useEffect: (callback: () => unknown) => callbacks.push(callback),
        digitalHumanGenerationLogs: { load: async () => {}, getSnapshot: () => ({ logs: [history] }) },
        generationIsActive: () => false,
        effectiveConfig: {},
        activeLog: history,
        editorHasNewAudio: true,
        digitalHumanLogResults: (log: any) => log.results,
    };
    const selected = effects.filter((node) => node.getText(ast).includes("digitalHumanGenerationLogs") || node.getText(ast).includes("setResults(digitalHumanLogResults"));
    functionsFrom(selected.map((node) => node.getText(ast)).join("\n"), [], bindings);
    callbacks.forEach((callback) => callback());
    await Promise.resolve();
    await Promise.resolve();
    expect(f.state.audio.name).toBe("用户音频");
    expect(f.state.audioDuration).toBe(11);
    expect(f.state.reference.name).toBe("旧图片");
    expect(f.state.segments).toEqual([]);
    expect(f.state.results).toEqual([]);
    expect(f.state.activeLogId).toBeUndefined();
});

test("预览、拖入捕获及 hydration 接线保留上传与原图布局，不撤销共用 URL", () => {
    expect(source).toContain('beforeUpload={readAudio}');
    expect(source).toContain('beforeUpload={readReference}');
    expect(source).toContain('kinds={[assetPickerKind]}');
    expect(source).toContain('onDropCapture:');
    expect(source).toContain('preview={{ src: reference.url || reference.dataUrl, open: imagePreviewOpen');
    expect(source).toContain('aria-label={t("digitalHumanWorkshop.previewReference"');
    expect(source).toContain('className="max-h-52 w-full object-contain"');
    expect(source).toContain('onClick={removeReference}');
    expect(source).toMatch(/inlineAudio\.current\?\.pause\(\);\s+setAudioPreviewOpen\(true\);/);
    expect(source).toContain('onCancel={closeAudioPreview}');
    expect(source).toContain('onPlay={() => inlineAudio.current?.pause()}');
    expect(source).toContain('onPlay={() => previewAudio.current?.pause()}');
    expect(source).toContain('selectedLog && mediaImports.current.mounted');
    expect(source).toContain('if (!hydratedEditor.current) {\n                        setActiveLogId');
    expect(source).toContain('editorHasNewAudio ? results : activeLog?.results || results');
    expect(source).toContain('if (!editorHasNewAudio) setResults');
    expect(source).not.toContain('revokeObjectURL');
    expect(source).toContain('runDigitalHumanGeneration(log, effectiveConfig, true)');
});

test("导出的音频元数据读取成功、失败和超时都清理播放器，不撤销共用 URL", async () => {
    const text = readFileSync(new URL("../src/services/file-storage.ts", import.meta.url), "utf8");
    const tree = ts.createSourceFile("storage.ts", text, ts.ScriptTarget.Latest, true);
    const fn = tree.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "readAudioMeta")!;
    for (const outcome of ["success", "error", "timeout"]) {
        let paused = 0, removed = 0, loaded = 0, cleared = 0;
        let timer!: () => void;
        const audio: any = { duration: 3.25, pause: () => paused++, removeAttribute: () => removed++, load: () => loaded++ };
        const { readAudioMeta } = functionsFrom(fn.getText(tree).replace(/^export /, ""), ["readAudioMeta"], {
            document: { createElement: () => audio },
            setTimeout: (callback: () => void) => { timer = callback; return 1; },
            clearTimeout: () => cleared++,
        });
        const pending = readAudioMeta("blob:共用");
        expect(audio.src).toBe("blob:共用");
        if (outcome === "success") audio.onloadedmetadata();
        else if (outcome === "error") audio.onerror();
        else timer();
        expect(await pending).toEqual({ durationMs: outcome === "success" ? 3250 : undefined });
        expect([paused, removed, loaded, cleared]).toEqual([1, 1, 1, 1]);
        expect(audio.onloadedmetadata).toBeNull();
        expect(audio.onerror).toBeNull();
    }
    expect(fn.getText(tree)).not.toContain("revokeObjectURL");
});
