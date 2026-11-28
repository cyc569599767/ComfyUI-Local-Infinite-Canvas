import type { Asset, AssetInput } from "@/stores/use-asset-store";
import { isAudioNodeType, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

export type CanvasAssetProject = { id: string; title: string };

// 文本和内联图片只保存指纹，避免去重目录再次存入整份正文或 base64。
function fingerprint(value: string) {
    let a = 2166136261;
    let b = 5381;
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        a = Math.imul(a ^ code, 16777619);
        b = Math.imul(b, 33) ^ code;
    }
    return `${value.length}:${a >>> 0}:${b >>> 0}`;
}

export function canvasAssetKey(asset: AssetInput | Asset): string {
    const data = asset.data;
    if ("storageKey" in data && data.storageKey) return `${asset.kind}:storage:${data.storageKey}`;
    const content = "dataUrl" in data ? data.dataUrl || asset.coverUrl : "url" in data ? data.url : "content" in data ? data.content : "";
    if (!content) return "";
    return `${asset.kind}:content:${asset.kind === "text" || content.startsWith("data:") ? fingerprint(content) : content}`;
}

function isGenerated(metadata: CanvasNodeMetadata) {
    if (metadata.assetOrigin) return metadata.assetOrigin === "generated";
    // 兼容旧画布只使用产物特有字段，不能把继承了 model/prompt 的上传节点当作生成结果。
    return Boolean(metadata.generationType || metadata.freeWorkflowId || metadata.videoTaskId || metadata.panoramaSource || metadata.swapChain || metadata.videoEditorOriginId || metadata.creationOutput || metadata.texts?.length);
}

export function canvasNodeAssets(project: CanvasAssetProject, node: CanvasNodeData, options: { manual?: boolean; title?: string } = {}): AssetInput[] {
    const metadata = node.metadata;
    if (!metadata || (!options.manual && !isGenerated(metadata))) return [];
    // 资产库目前没有 3D 类型，不能把模型 URL/预览图冒充图片产物。
    const kind = isAudioNodeType(node.type) ? "audio" : ["image", "video", "text"].includes(node.type) ? node.type as "image" | "video" | "text" : metadata.assetOrigin === "generated" && metadata.mimeType?.startsWith("image/") ? "image" : null;
    if (!kind || metadata.model3d || metadata.stage3d) return [];
    const title = options.title || node.title || metadata.prompt?.slice(0, 32) || kind;
    const {
        content: _content, images: _images, texts: _texts, previewUrl: _preview,
        errorDetails: _error, stepProgress: _progress, generationStageLabel: _stage,
        imageTasks: _imageTasks, imageTaskOriginId: _imageTaskOrigin,
        ...details
    } = metadata;
    const base = { title, coverUrl: "", tags: [], source: "Canvas", metadata: { ...details, prompt: metadata.prompt || metadata.generationInputPrompt || "", source: "canvas", projectId: project.id, projectTitle: project.title, nodeId: node.id, nodeType: node.type } };
    const ready = options.manual || metadata.status === "success" || metadata.status === undefined;
    if (kind === "image") {
        const images = metadata.images?.length ? metadata.images : [{ ...metadata, id: undefined }];
        const selected = options.manual && metadata.images?.length ? [images.find(image => image.id === metadata.primaryImageId) || images[0]] : images;
        return selected.flatMap((image, index) => {
            if (!image.content || (!options.manual && (metadata.images?.length ? image.status !== "success" : !ready))) return [];
            return [{
                ...base,
                kind: "image" as const,
                title: selected.length > 1 ? `${title} (${index + 1})` : title,
                coverUrl: image.content,
                data: { dataUrl: image.content, storageKey: image.storageKey, width: image.naturalWidth || node.width, height: image.naturalHeight || node.height, bytes: image.bytes || 0, mimeType: image.mimeType || "image/png" },
                metadata: { ...base.metadata, storageKey: image.storageKey, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight, bytes: image.bytes, mimeType: image.mimeType, outputId: image.id, outputIndex: images.findIndex(item => item === image), status: "success" },
            }];
        });
    }
    if (kind === "text") {
        const texts = metadata.texts?.length ? metadata.texts : [{ content: metadata.content, status: metadata.status, id: undefined }];
        const selected = options.manual && metadata.texts?.length ? [texts.find(text => text.id === metadata.primaryTextId) || texts[0]] : texts;
        return selected.flatMap((text, index) => text.content?.trim() && (options.manual || (metadata.texts?.length ? text.status === "success" : ready)) ? [{ ...base, title: selected.length > 1 ? `${title} (${index + 1})` : title, kind: "text" as const, data: { content: text.content }, metadata: { ...base.metadata, outputId: text.id, outputIndex: texts.findIndex(item => item === text), status: "success" } }] : []);
    }
    if (!ready || !metadata.content) return [];
    const data = { url: metadata.content, storageKey: metadata.storageKey, bytes: metadata.bytes || 0, mimeType: metadata.mimeType || (kind === "video" ? "video/mp4" : "audio/mpeg"), durationMs: metadata.durationMs };
    return kind === "audio" ? [{ ...base, kind, data }] : [{ ...base, kind, data: { ...data, width: metadata.naturalWidth || node.width, height: metadata.naturalHeight || node.height } }];
}
