import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { canvasAssetKey, canvasNodeAssets } from "../src/lib/canvas/canvas-assets";
import type { CanvasNodeData, CanvasNodeImage, CanvasNodeMetadata } from "../src/types/canvas";

const project = { id: "project-asset-test", title: "产物测试画布" };
function node(type = "image", metadata: CanvasNodeMetadata = {}): CanvasNodeData {
    return { id: "output", type, title: "画布产物", position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { assetOrigin: "generated", status: "success", ...metadata } };
}
function image(id: string, status: CanvasNodeImage["status"] = "success"): CanvasNodeImage {
    return { id, status, content: `blob:${id}`, storageKey: `image:${id}`, naturalWidth: 1280, naturalHeight: 720, bytes: 1234, mimeType: "image/png" };
}
function imageNode(id = "one", extra: CanvasNodeMetadata = {}) {
    return node("image", { ...image(id), ...extra });
}

test("单张图片保留生成配置、项目、节点与媒体信息，排除预览和正文重复", () => {
    const [asset] = canvasNodeAssets(project, imageNode("one", { prompt: "提示词", model: "model-a", seed: "42", references: ["image:ref"], params: { steps: 8 }, previewUrl: "blob:preview", errorDetails: "旧错误" }));
    expect(asset.kind).toBe("image");
    expect(asset.data).toMatchObject({ storageKey: "image:one", width: 1280, height: 720, bytes: 1234, mimeType: "image/png" });
    expect(asset.metadata).toMatchObject({ projectId: project.id, projectTitle: project.title, nodeId: "output", prompt: "提示词", model: "model-a", seed: "42", references: ["image:ref"], params: { steps: 8 } });
    expect(asset.metadata?.content).toBeUndefined();
    expect(asset.metadata?.previewUrl).toBeUndefined();
    expect(asset.metadata?.errorDetails).toBeUndefined();
});

test("批量图片只提取成功项，不受根节点运行中或部分失败影响", () => {
    for (const status of ["loading", "error"] as const) {
        const assets = canvasNodeAssets(project, node("image", { status, images: [image("one"), image("two", "loading"), image("three", "error"), image("four")], primaryImageId: "four" }));
        expect(assets.map((asset) => asset.metadata?.outputId)).toEqual(["one", "four"]);
        expect(assets.map((asset) => asset.metadata?.outputIndex)).toEqual([0, 3]);
    }
});

test("文本流式片段不入库，批量完成项逐一入库，手动保存选中项", () => {
    const texts = [
        { id: "one", status: "success" as const, content: "第一份" },
        { id: "two", status: "loading" as const, content: "半句" },
        { id: "three", status: "success" as const, content: "第三份" },
    ];
    const output = node("text", { status: "loading", content: "半句", texts, primaryTextId: "three" });
    expect(canvasNodeAssets(project, output).map((asset) => asset.data)).toEqual([{ content: "第一份" }, { content: "第三份" }]);
    expect(canvasNodeAssets(project, output, { manual: true })[0]).toMatchObject({ data: { content: "第三份" }, metadata: { outputId: "three", outputIndex: 2 } });
    expect(canvasNodeAssets(project, node("text", { status: "loading", content: "半句" }))).toEqual([]);
    expect(canvasNodeAssets(project, node("text", { content: "  " }))).toEqual([]);
});

test("视频、音频和音色设计均保留原文件引用及媒体信息", () => {
    for (const type of ["video", "audio", "voice-design"]) {
        const [asset] = canvasNodeAssets(project, node(type, { content: `blob:${type}`, storageKey: `${type}:one`, naturalWidth: 1920, naturalHeight: 1080, durationMs: 4500, bytes: 4096 }));
        expect(asset.kind).toBe(type === "video" ? "video" : "audio");
        expect(asset.data).toMatchObject({ url: `blob:${type}`, storageKey: `${type}:one`, durationMs: 4500, bytes: 4096 });
        if (type === "video") expect(asset.data).toMatchObject({ width: 1920, height: 1080 });
        else expect("width" in asset.data).toBe(false);
    }
});

test("上传、粘贴与手工编辑输入不自动入库，即使继承生成字段", () => {
    for (const type of ["image", "video", "audio", "text"]) {
        const input = node(type, { assetOrigin: "input", content: "用户输入", model: "model-a", generationType: "generation", videoTaskId: "old-task", freeWorkflowId: "old-workflow", texts: [{ id: "old", status: "success", content: "用户输入" }] });
        expect(canvasNodeAssets(project, input)).toEqual([]);
        expect(canvasNodeAssets(project, input, { manual: true })).toHaveLength(1);
    }
    expect(canvasNodeAssets(project, node("image", { assetOrigin: undefined, content: "blob:input", model: "inherited", prompt: "inherited" }))).toEqual([]);
});

test("旧生成标记、自由工作流和 Agent 文本兼容，同时排除 3D 与非媒体节点", () => {
    for (const marker of [{ generationType: "generation" as const }, { freeWorkflowId: "workflow" }, { videoTaskId: "task" }, { videoEditorOriginId: "editor" }, { creationOutput: { projectNodeId: "agent", stage: "script" as const } }]) {
        expect(canvasNodeAssets(project, node("text", { assetOrigin: undefined, content: "旧生成结果", ...marker }))).toHaveLength(1);
    }
    expect(canvasNodeAssets(project, node("panorama:panorama", { content: "blob:panorama", mimeType: "image/png" }))).toHaveLength(1);
    for (const type of ["group", "config", "short-drama", "workbench", "model3d"]) {
        expect(canvasNodeAssets(project, node(type, { content: "/files/model.glb" }))).toEqual([]);
    }
    expect(canvasNodeAssets(project, imageNode("preview", { model3d: { url: "/files/model.glb" } }), { manual: true })).toEqual([]);
});

test("未完成、失败和预览占位不作为单个产物入库", () => {
    for (const type of ["image", "video", "audio", "text"]) {
        for (const status of ["loading", "error", "idle"] as const) expect(canvasNodeAssets(project, node(type, { status, content: "不完整", previewUrl: "blob:preview" }))).toEqual([]);
        expect(canvasNodeAssets(project, node(type, { previewUrl: "blob:preview" }))).toEqual([]);
    }
});

test("稳定身份优先 storageKey，文本和内联媒体采用短指纹", () => {
    const [first] = canvasNodeAssets(project, imageNode());
    const [restored] = canvasNodeAssets({ ...project, id: "copied-project" }, imageNode("one", { content: "blob:new-session" }));
    expect(canvasAssetKey(first)).toBe(canvasAssetKey(restored));
    const text = canvasNodeAssets(project, node("text", { content: "长正文".repeat(500) }))[0];
    expect(canvasAssetKey(text).length).toBeLessThan(90);
    expect(canvasAssetKey(text)).not.toContain("长正文");
    const inline = canvasNodeAssets(project, node("image", { content: `data:image/png;base64,${"A".repeat(1000)}` }))[0];
    expect(canvasAssetKey(inline).length).toBeLessThan(90);
});

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const local = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => local.get(key) ?? null, setItem: (key: string, value: string) => local.set(key, value), removeItem: (key: string) => local.delete(key) } });
const { localForageStorage } = await import("../src/lib/localforage-storage");
const durable = new Map<string, string>();
const writes = spyOn(localForageStorage, "setItem").mockImplementation(async (key, value) => {
    durable.set(key, value);
});
const reads = spyOn(localForageStorage, "getItem").mockImplementation(async (key) => durable.get(key) ?? null);
const { useAssetStore, flushAssetPersistence } = await import("../src/stores/use-asset-store");
const { useCanvasStore, flushCanvasStore } = await import("../src/stores/canvas/use-canvas-store");
await useAssetStore.persist.rehydrate();
await useCanvasStore.persist.rehydrate();
const cleanup = spyOn(useAssetStore.getState(), "cleanupImages").mockResolvedValue(undefined);

beforeEach(async () => {
    useCanvasStore.setState({ hydrated: false, projects: [] });
    useAssetStore.setState({ hydrated: true, assets: [], canvasAutoSavedKeys: [] });
    useCanvasStore.setState({ hydrated: true });
    await flushCanvasStore();
    await flushAssetPersistence();
    cleanup.mockClear();
});
afterEach(async () => {
    await flushCanvasStore();
    await flushAssetPersistence();
});
afterAll(async () => {
    useCanvasStore.setState({ hydrated: false, projects: [] });
    useAssetStore.setState({ assets: [], canvasAutoSavedKeys: [] });
    await flushCanvasStore();
    await flushAssetPersistence();
    cleanup.mockRestore();
    writes.mockRestore();
    reads.mockRestore();
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

test("真实 store 入口覆盖生成完成、部分成功、失败重试与复制移动去重", () => {
    const id = useCanvasStore.getState().importProject({ title: project.title, nodes: [imageNode("one", { status: "loading", images: [image("one", "loading"), image("two", "error")] })] });
    expect(useAssetStore.getState().assets).toHaveLength(0);
    const partial = imageNode("one", { status: "loading", images: [image("one"), image("two", "error")] });
    useCanvasStore.getState().updateProject(id, { nodes: [partial] });
    expect(useAssetStore.getState().assets).toHaveLength(1);
    const retried = imageNode("one", { images: [image("one"), image("two")] });
    useCanvasStore.getState().updateProject(id, { nodes: [retried] });
    expect(useAssetStore.getState().assets).toHaveLength(2);
    useCanvasStore.getState().updateProject(id, {
        nodes: [
            { ...retried, position: { x: 30, y: 40 } },
            { ...retried, id: "copy" },
        ],
    });
    useCanvasStore.getState().updateProject(id, { viewport: { x: 100, y: 100, k: 2 } });
    expect(useAssetStore.getState().assets).toHaveLength(2);
});

test("恢复的视频任务与批量音频只在成功回填后入库", () => {
    const waiting = node("video", { status: "loading", videoTaskId: "resume-task" });
    const id = useCanvasStore.getState().importProject({ nodes: [waiting] });
    expect(useAssetStore.getState().assets).toHaveLength(0);
    const completed = node("video", { videoTaskId: "resume-task", content: "blob:video", storageKey: "video:one" });
    const audio = node("audio", { content: "blob:audio", storageKey: "audio:one", freeWorkflowId: "free-audio" });
    useCanvasStore.getState().updateProject(id, { nodes: [completed, { ...audio, id: "audio" }] });
    expect(
        useAssetStore
            .getState()
            .assets.map((asset) => asset.kind)
            .sort(),
    ).toEqual(["audio", "video"]);
    useCanvasStore.getState().replaceProjects([...useCanvasStore.getState().projects]);
    expect(useAssetStore.getState().assets).toHaveLength(2);
});

test("画布与资产任意恢复顺序均等待两侧就绪再同步", () => {
    for (const order of ["canvas-first", "assets-first"]) {
        useCanvasStore.setState({ hydrated: false, projects: [] });
        useAssetStore.setState({ hydrated: false, assets: [], canvasAutoSavedKeys: [] });
        useCanvasStore.getState().importProject({ nodes: [node("text", { content: order })] });
        if (order === "canvas-first") useCanvasStore.setState({ hydrated: true });
        else useAssetStore.setState({ hydrated: true });
        expect(useAssetStore.getState().assets).toHaveLength(0);
        if (order === "canvas-first") useAssetStore.setState({ hydrated: true });
        else useCanvasStore.setState({ hydrated: true });
        expect(useAssetStore.getState().assets).toHaveLength(1);
    }
});

test("手动保存与自动归档复用资产 ID，并保留用户标题标签", () => {
    const output = imageNode();
    const projectId = useCanvasStore.getState().importProject({ nodes: [output] });
    const before = useAssetStore.getState().assets[0];
    useAssetStore.getState().updateAsset(before.id, { title: "用户命名", tags: ["收藏"], note: "备注" });
    const ids = useAssetStore.getState().saveCanvasAssets(canvasNodeAssets({ ...project, id: projectId }, output, { manual: true }));
    expect(ids).toEqual([before.id]);
    expect(useAssetStore.getState().assets).toHaveLength(1);
    expect(useAssetStore.getState().assets[0]).toMatchObject({ title: "用户命名", tags: ["收藏"], note: "备注" });
});

test("画布旧 blob 不覆盖已恢复资产地址，迟到耗时更新同一资产", () => {
    const id = useCanvasStore.getState().importProject({ nodes: [imageNode()] });
    const asset = useAssetStore.getState().assets[0];
    if (asset.kind !== "image") throw new Error("应为图片资产");
    useAssetStore.getState().updateAsset(asset.id, { coverUrl: "blob:hydrated", data: { ...asset.data, dataUrl: "blob:hydrated" } });
    useCanvasStore.getState().updateProject(id, { nodes: [imageNode("one", { content: "blob:old-session", generationDurationMs: 2000 })] });
    expect(useAssetStore.getState().assets).toHaveLength(1);
    expect(useAssetStore.getState().assets[0]).toMatchObject({ id: asset.id, coverUrl: "blob:hydrated", data: { dataUrl: "blob:hydrated" }, metadata: { generationDurationMs: 2000 } });
});

test("删除后移动、重新导入和持久化重载不自动回流，但可手动恢复", async () => {
    const output = node("text", { content: "稳定结果" });
    const id = useCanvasStore.getState().importProject({ nodes: [output] });
    const assetId = useAssetStore.getState().assets[0].id;
    await useAssetStore.getState().removeAsset(assetId);
    // 画布侧栏同样调用目录移除；文件删除只能来自非画布确认清单。
    expect(cleanup).not.toHaveBeenCalled();
    useCanvasStore.getState().updateProject(id, { nodes: [{ ...output, position: { x: 20, y: 10 } }] });
    useCanvasStore.getState().importProject({ nodes: [output] });
    await flushAssetPersistence();
    await useAssetStore.persist.rehydrate();
    useCanvasStore.getState().updateProject(id, { nodes: [structuredClone(output)] });
    expect(useAssetStore.getState().assets).toHaveLength(0);
    expect(useAssetStore.getState().canvasAutoSavedKeys).toHaveLength(1);
    const [restored] = useAssetStore.getState().saveCanvasAssets(canvasNodeAssets(project, output, { manual: true }));
    expect(restored).toBeTruthy();
    expect(restored).not.toBe(assetId);
    expect(useAssetStore.getState().assets).toHaveLength(1);
});

test("旧手动资产删除在画布首次恢复前也记录抑制键", async () => {
    const output = node("text", { content: "旧手动收藏" });
    const assetId = useAssetStore.getState().addAsset(canvasNodeAssets(project, output, { manual: true })[0]);
    await useAssetStore.getState().removeAsset(assetId);
    useCanvasStore.getState().importProject({ nodes: [output] });
    expect(useAssetStore.getState().assets).toHaveLength(0);
});

test("目录写入失败可检测，删除失败回滚且不清理文件", async () => {
    const id = useAssetStore.getState().saveCanvasAssets(canvasNodeAssets(project, node("text", { content: "不可丢失" })))[0];
    await flushAssetPersistence();
    writes.mockImplementationOnce(async () => {
        throw new Error("存储空间不足");
    });
    await expect(useAssetStore.getState().removeAsset(id)).rejects.toThrow("存储空间不足");
    expect(useAssetStore.getState().assets.some((asset) => asset.id === id)).toBe(true);
    expect(useAssetStore.getState().canvasAutoSavedKeys).toEqual([]);
    expect(cleanup).not.toHaveBeenCalled();
});

test("手动批量图片仅保存当前主图，自动保存覆盖全部成功图", () => {
    const output = imageNode("one", { images: [image("one"), image("two")], primaryImageId: "two" });
    expect(canvasNodeAssets(project, output)).toHaveLength(2);
    const [manual] = canvasNodeAssets(project, output, { manual: true });
    expect(manual.data).toMatchObject({ storageKey: "image:two" });
    expect(manual.metadata).toMatchObject({ outputId: "two", outputIndex: 1, storageKey: "image:two" });
});

test("真实生成 metadata 工厂标记图片和音频，上传 metadata 不继承生成身份", async () => {
    const { buildImageGenerationMetadata, buildAudioGenerationMetadata, imageMetadata } = await import("../src/lib/canvas/canvas-node-factory");
    const { defaultConfig } = await import("../src/stores/use-config-store");
    expect(buildImageGenerationMetadata("edit", defaultConfig, 2, []).assetOrigin).toBe("generated");
    expect(buildAudioGenerationMetadata(defaultConfig).assetOrigin).toBe("generated");
    expect(imageMetadata({ url: "blob:upload", width: 100, height: 100, bytes: 20, mimeType: "image/png" }).assetOrigin).toBeUndefined();
});

test("未打开旧画布入库恢复媒体 URL，异步完成不会复活已删除资产", async () => {
    const storage = await import("../src/services/image-storage");
    const resolve = spyOn(storage, "resolveImageUrl").mockResolvedValue("blob:resolved");
    try {
        useCanvasStore.getState().importProject({ nodes: [imageNode()] });
        await Promise.resolve();
        await Promise.resolve();
        expect(useAssetStore.getState().assets[0]).toMatchObject({ coverUrl: "blob:resolved", data: { dataUrl: "blob:resolved" } });
        let release!: (value: string) => void;
        resolve.mockImplementationOnce(
            () =>
                new Promise<string>((done) => {
                    release = done;
                }),
        );
        const [id] = useAssetStore.getState().saveCanvasAssets(canvasNodeAssets(project, imageNode("late")));
        await useAssetStore.getState().removeAsset(id);
        release("blob:late");
        await Promise.resolve();
        expect(useAssetStore.getState().assets.some((asset) => asset.id === id)).toBe(false);
    } finally {
        resolve.mockRestore();
    }
});

test("节点位置变化不反复写资产目录", () => {
    const id = useCanvasStore.getState().importProject({ nodes: [imageNode()] });
    const before = useAssetStore.getState().assets;
    useCanvasStore.getState().updateProject(id, { nodes: [{ ...imageNode(), position: { x: 100, y: 200 } }] });
    expect(useAssetStore.getState().assets).toBe(before);
});

test("接线回归检查：手动和风格保存共用入口，上传替换与助手插入区分来源", () => {
    const source = readFileSync(new URL("../src/pages/canvas/project.tsx", import.meta.url), "utf8");
    const save = source.slice(source.indexOf("const saveNodeAsset"), source.indexOf("const stageNodeStyle"));
    const style = source.slice(source.indexOf("const stageNodeStyle"), source.indexOf("const applyStyleRecipe"));
    expect(save).toContain("saveCanvasAssets(inputs)");
    expect(style).toContain("saveCanvasAssets(canvasNodeAssets");
    expect(save + style).not.toContain("addAsset(");
    expect(source).toContain('...audioMetadata(audio), assetOrigin: "input"');
    expect(source).toContain('...videoMetadata(video), assetOrigin: "input"');
    expect(source).toContain('insertAssistantText(payload.content, payload.title, "input")');
    expect(source).toContain('assetOrigin: "generated", content: answer || streamed, texts: undefined');
    expect(source).toContain('...videoMetadata(video), ...extra, assetOrigin: "generated"');
});
