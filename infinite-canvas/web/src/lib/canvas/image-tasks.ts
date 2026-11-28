import type { CanvasNodeData, CanvasNodeImage } from "@/types/canvas";
import type { UploadedImage } from "@/services/image-storage";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { fitNodeSize } from "./canvas-node-size";

export function hasCanvasImageTask(node: CanvasNodeData, taskId?: string) {
    return Boolean(node.metadata?.imageTasks?.some(task => task.id && task.baseUrl && (!taskId || task.id === taskId)));
}

export function applyCanvasImageTaskResult(node: CanvasNodeData, taskId: string, image: UploadedImage): CanvasNodeData {
    const task = node.metadata?.imageTasks?.find(t => t.id === taskId);
    if (!task || !node.metadata?.images?.some(i => i.id === task.imageId)) return node;
    const result: CanvasNodeImage = { id: task.imageId, status: "success", content: image.url, storageKey: image.storageKey, naturalWidth: image.width, naturalHeight: image.height, bytes: image.bytes, mimeType: image.mimeType };
    const images = node.metadata.images.map(i => i.id === task.imageId ? result : i);
    const tasks = node.metadata.imageTasks!.filter(t => t.id !== taskId);
    const primary = images.find(i => i.id === node.metadata?.primaryImageId && i.status === "success") || result;
    const size = node.metadata.freeResize ? { width: node.width, height: node.height } : fitNodeSize(primary.naturalWidth, primary.naturalHeight, NODE_DEFAULT_SIZE.image.width, NODE_DEFAULT_SIZE.image.height);
    return { ...node, ...size, position: { x: node.position.x + (node.width - size.width) / 2, y: node.position.y + (node.height - size.height) / 2 }, metadata: {
        ...node.metadata, assetOrigin: "generated", images, primaryImageId: primary.id, content: primary.content, storageKey: primary.storageKey,
        naturalWidth: primary.naturalWidth, naturalHeight: primary.naturalHeight, bytes: primary.bytes, mimeType: primary.mimeType,
        imageTasks: tasks.length ? tasks : undefined, status: tasks.length ? "loading" : "success", errorDetails: images.some(i => i.status === "error") ? "部分图片生成失败，可单独重试失败项。" : undefined,
        ...(!tasks.length ? { generationStartedAt: undefined, generationDurationMs: Math.max(0, Date.now() - (node.metadata.generationStartedAt || Date.now())), stepProgress: undefined } : {}),
    } };
}

export function failCanvasImageTask(node: CanvasNodeData, taskId: string, errorDetails: string, terminal: boolean): CanvasNodeData {
    const task = node.metadata?.imageTasks?.find(t => t.id === taskId);
    if (!task) return node;
    const tasks = terminal ? node.metadata!.imageTasks!.filter(t => t.id !== taskId) : node.metadata!.imageTasks!;
    const images = node.metadata?.images?.map(i => i.id === task.imageId ? { ...i, status: "error" as const, errorDetails } : i);
    return { ...node, metadata: { ...node.metadata, images, imageTasks: tasks.length ? tasks : undefined,
        status: terminal && tasks.length ? "loading" : terminal && images?.some(i => i.status === "success") ? "success" : "error", errorDetails,
        ...(terminal && !tasks.length ? { generationStartedAt: undefined, stepProgress: undefined } : {}),
    } };
}
