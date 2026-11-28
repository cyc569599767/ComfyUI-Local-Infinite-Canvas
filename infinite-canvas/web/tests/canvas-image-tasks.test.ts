import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
const { applyCanvasImageTaskResult, failCanvasImageTask, hasCanvasImageTask } = await import("../src/lib/canvas/image-tasks");
const { resetInterruptedGeneration, clearStaleNodeErrors } = await import("../src/lib/canvas/canvas-generation-helpers");
afterAll(() => { if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor); else Reflect.deleteProperty(globalThis, "localStorage"); });
import type { CanvasNodeData } from "../src/types/canvas";
const make = (): CanvasNodeData => ({ id: "asset", type: "image", title: "人物素材", position: { x: 10, y: 20 }, width: 320, height: 320, metadata: {
 status: "loading", prompt: "人物定妆", generationStartedAt: 1, creationOutput: { projectNodeId: "wb", stage: "character" },
 images: ["a", "b"].map(id => ({ id, status: "loading", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" })),
 imageTasks: ["a", "b"].map(imageId => ({ id: `image_${imageId}`, imageId, baseUrl: "http://127.0.0.1:8190" })),
} });
const img = { url: "blob:test", storageKey: "image:test", width: 512, height: 512, bytes: 123, mimeType: "image/png" };
test("图片任务切页恢复保留整批ID和原计时，不标记为刷新中断", () => {
 const n = make(); const restored = clearStaleNodeErrors(resetInterruptedGeneration([n]))[0];
 expect(restored).toBe(n); expect(hasCanvasImageTask(restored)).toBe(true);
 expect(restored.metadata!.imageTasks).toHaveLength(2); expect(restored.metadata!.generationStartedAt).toBe(1);
});
test("部分批次完成仍保留剩余任务，已有图片不阻止恢复", () => {
 const n = applyCanvasImageTaskResult(make(), "image_a", img);
 expect(n.metadata!.status).toBe("loading"); expect(n.metadata!.imageTasks).toHaveLength(1);
 expect(n.metadata!.images![0].status).toBe("success"); expect(n.metadata!.content).toBe(img.url);
 expect(hasCanvasImageTask(resetInterruptedGeneration([n])[0])).toBe(true);
});
test("最终产物回原卡且身份和已选主图不丢，清除可恢复ID", () => {
 const first = applyCanvasImageTaskResult(make(), "image_a", img);
 const n = applyCanvasImageTaskResult(first, "image_b", { ...img, storageKey: "image:second", url: "blob:second" });
 expect(n.id).toBe("asset");expect(n.metadata!.status).toBe("success");expect(n.metadata!.imageTasks).toBeUndefined();
 expect(n.metadata!.primaryImageId).toBe("a");expect(n.metadata!.creationOutput).toEqual(make().metadata!.creationOutput);
 expect(n.metadata!.assetOrigin).toBe("generated");expect(n.metadata!.images).toHaveLength(2);
});
test("查询失败保留ID，明确终态只移除对应任务", () => {
 const offline = failCanvasImageTask(make(), "image_a", "连接中断", false);
 expect(offline.metadata!.imageTasks).toHaveLength(2);
 expect(clearStaleNodeErrors([offline])[0].metadata!.errorDetails).toBe("连接中断");
 const failed = failCanvasImageTask(offline, "image_a", "生成失败", true);
 expect(failed.metadata!.imageTasks!.map(t => t.id)).toEqual(["image_b"]);
 expect(failed.metadata!.images![0].status).toBe("error");
});
test("删除槽位或旧任务迟到不能复活产物", () => {
 const n = make();n.metadata!.images = n.metadata!.images!.filter(i => i.id !== "a");
 expect(applyCanvasImageTaskResult(n,"image_a",img)).toBe(n);
 expect(applyCanvasImageTaskResult(n,"image_unknown",img)).toBe(n);
});
test("旧无ID记录仍明确中断，不伪造后台状态", () => {
 const n=make();delete n.metadata!.imageTasks;
 expect(resetInterruptedGeneration([n])[0].metadata!.status).toBe("error");
});
test("提交先落整批ID，恢复路径只follow不提交，卸载不取消", () => {
 const code=readFileSync("src/pages/canvas/hooks/use-image-tasks.ts","utf8");
 const start=code.slice(code.indexOf("const start ="),code.indexOf("const cancel ="));
 expect(start.indexOf("await flushCanvasStore()")).toBeLessThan(start.indexOf("requestEdit("));
 const resume=code.slice(code.indexOf("const resume ="),code.indexOf("const start ="));
 expect(resume).not.toContain("requestGeneration");expect(resume).not.toContain("requestEdit");
 const unload=code.slice(code.indexOf("useEffect(() =>"),code.indexOf("const follow ="));
 expect(unload).toContain('abort("page-unload")');expect(unload).not.toContain("cancelImageTask");
});
test("画布主生成与重试先检查原任务，Agent禁止伪造引用", () => {
 const page=readFileSync("src/pages/canvas/project.tsx","utf8");
 const start=page.slice(page.indexOf("const handleGenerateNode ="),page.indexOf("const handleRetryNode ="));
 expect(start).toContain("hasCanvasImageTask(sourceNode)");expect(start).toContain("imageTasks.start(");
 const retry=page.slice(page.indexOf("const handleRetryNode ="),page.indexOf("const deleteBatchImage ="));
 expect(retry.indexOf("hasCanvasImageTask(node)")).toBeLessThan(retry.indexOf("node.metadata?.creationOutput"));
 expect(readFileSync("src/lib/agent/creation-pipeline.ts","utf8")).toContain('"imageTasks", "imageTaskOriginId"');
});
