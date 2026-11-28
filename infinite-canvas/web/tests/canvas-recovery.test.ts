import { afterAll, expect, spyOn, test } from "bun:test";
import type { CanvasNodeData, CanvasNodeImage } from "../src/types/canvas";

const values = new Map<string, string>();
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
    },
});
afterAll(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

const { clearStaleNodeErrors, resetInterruptedGeneration, hasResumableModel3DTask, hasResumableVideoTask } = await import("../src/lib/canvas/canvas-generation-helpers");
const { applyModel3DTaskResult } = await import("../src/lib/canvas/model3d");
const { removeBatchImage } = await import("../src/lib/canvas/canvas-node-factory");

test("3D refresh keeps both IDOL and MoGe task IDs and timers for query-only recovery", () => {
    for (const engine of ["idol", "moge"] as const) {
        const node: CanvasNodeData = { ...imageNode(), type: "model3d", metadata: { status: "loading", model3dTaskId: "model3d_test", model3dEngine: engine, generationStartedAt: 1234 } };
        const [restored] = clearStaleNodeErrors(resetInterruptedGeneration([node]));
        expect(restored.metadata?.status).toBe("loading");
        expect(restored.metadata?.model3dTaskId).toBe("model3d_test");
        expect(restored.metadata?.generationStartedAt).toBe(1234);
        expect(hasResumableModel3DTask(restored)).toBe(true);
    }
});

test("transient 3D query failures retain the reference; explicit stop is not resumed", () => {
    const node: CanvasNodeData = { ...imageNode(), type: "model3d", metadata: { status: "error", model3dTaskId: "model3d_test", errorDetails: "offline" } };
    expect(hasResumableModel3DTask(clearStaleNodeErrors([node])[0])).toBe(true);
    expect(hasResumableModel3DTask({ ...node, metadata: { ...node.metadata, status: "idle" } })).toBe(false);
    expect(hasResumableModel3DTask({ ...node, metadata: { status: "error" } })).toBe(false);
});

test("completed 3D result fills the original card and clears task reference without needing preview", () => {
    const node: CanvasNodeData = { ...imageNode(), type: "model3d", metadata: { status: "loading", model3dTaskId: "model3d_test" } };
    const result = applyModel3DTaskResult(node, { engine: "idol", taskId: "model3d_test", modelUrl: "/files/test.ply", modelBytes: 42, fileName: "test.ply", mode: "synthetic", seed: 10 });
    expect(result.id).toBe(node.id);
    expect(result.metadata?.model3d).toMatchObject({ url: "/files/test.ply", format: "ply" });
    expect(result.metadata?.status).toBe("success");
    expect(result.metadata?.model3dTaskId).toBeUndefined();
    expect(hasResumableModel3DTask(result)).toBe(false);
    const scene = applyModel3DTaskResult(node, { engine: "moge", taskId: "model3d_test", modelUrl: "/files/test.glb", modelBytes: 42, fileName: "test.glb", resolution: 6 });
    expect(scene.metadata?.model3d?.format).toBe("glb");
});

test("video refresh remains queryable while legacy synchronous 3D retains interruption warning", () => {
    const video: CanvasNodeData = { ...imageNode(), type: "video", metadata: { status: "loading", videoTaskId: "video_test" } };
    expect(hasResumableVideoTask(resetInterruptedGeneration([video])[0])).toBe(true);
    const legacy: CanvasNodeData = { ...imageNode(), type: "model3d", metadata: { status: "loading" } };
    expect(resetInterruptedGeneration([legacy])[0].metadata?.status).toBe("error");
});

test("task reference flush waits for storage completion without the 400ms debounce", async () => {
    const { localForageStorage } = await import("../src/lib/localforage-storage");
    const { flushCanvasStore, useCanvasStore } = await import("../src/stores/canvas/use-canvas-store");
    const state = useCanvasStore.getState();
    const writes: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const spy = spyOn(localForageStorage, "setItem").mockImplementation(async (_key, value) => { writes.push(value); await gate; });
    try {
        const id = state.createProject("刷新恢复测试");
        useCanvasStore.getState().updateProject(id, { nodes: [{ ...imageNode(), type: "model3d", metadata: { status: "loading", model3dTaskId: "model3d_flush" } }] });
        let finished = false;
        const flushed = flushCanvasStore().then(() => { finished = true; });
        await Promise.resolve();
        await Promise.resolve();
        expect(finished).toBe(false);
        expect(writes).toHaveLength(1);
        expect(JSON.parse(writes[0]).state.projects.find((p: { id: string }) => p.id === id).nodes[0].metadata.model3dTaskId).toBe("model3d_flush");
        release();
        await flushed;
        expect(finished).toBe(true);
    } finally {
        release();
        useCanvasStore.getState().replaceProjects(state.projects, state.deletedProjects);
        await flushCanvasStore();
        spy.mockRestore();
    }
});

function image(id: string): CanvasNodeImage {
    return { id, status: "success", content: `blob:${id}`, storageKey: `image:${id}`, naturalWidth: id === "one" ? 100 : 200, naturalHeight: 50, bytes: 12, mimeType: "image/png" };
}

function imageNode(images = [image("one"), image("two")]): CanvasNodeData {
    return {
        id: "node",
        type: "image",
        title: "Images",
        position: { x: 0, y: 0 },
        width: 100,
        height: 50,
        metadata: { ...images[0], images, primaryImageId: images[0].id, status: "loading" },
    };
}

test("interrupted generation remains retryable while unrelated stale errors are cleared", () => {
    const interrupted = resetInterruptedGeneration([imageNode()]);
    const stale = { ...imageNode(), metadata: { ...imageNode().metadata, status: "error" as const, errorDetails: "old failure" } };
    const restored = clearStaleNodeErrors([...interrupted, stale]);
    expect(restored[0].metadata?.status).toBe("error");
    expect(restored[0].metadata?.errorDetails).toBeTruthy();
    expect(restored[0].metadata?.images?.[0].status).toBe("success");
    expect(restored[1].metadata?.status).toBe("idle");
    expect(restored[1].metadata?.errorDetails).toBeUndefined();
});

test("deleting the primary batch image synchronizes all top-level media fields", () => {
    const result = removeBatchImage(imageNode(), "one");
    expect(result.metadata?.primaryImageId).toBe("two");
    expect(result.metadata?.content).toBe("blob:two");
    expect(result.metadata?.storageKey).toBe("image:two");
    expect(result.metadata?.naturalWidth).toBe(200);
    expect(result.metadata?.naturalHeight).toBe(50);
    expect(result.metadata?.bytes).toBe(12);
    expect(result.metadata?.mimeType).toBe("image/png");
    expect(result.metadata?.count).toBe(1);
});

test("deleting the last primary image leaves no reference to deleted media", () => {
    const result = removeBatchImage(imageNode([image("one")]), "one");
    expect(result.metadata?.primaryImageId).toBeUndefined();
    expect(result.metadata?.content).toBeUndefined();
    expect(result.metadata?.storageKey).toBeUndefined();
    expect(result.metadata?.naturalWidth).toBeUndefined();
    expect(result.metadata?.mimeType).toBeUndefined();
});
