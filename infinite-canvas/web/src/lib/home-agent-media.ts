import type { HomeAttachment, HomeSettings } from "@/lib/home-generation";
import { getImageBlob, uploadImage } from "@/services/image-storage";
import { getMediaBlob, uploadMediaFile } from "@/services/file-storage";

export type HomeAgentAttachment = { kind: HomeAttachment["kind"]; name: string; visual?: Array<{ dataUrl: string; time?: number }> };
export const HOME_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
export const HOME_VISUAL_MAX_BYTES = 1024 * 1024;
export const HOME_VIDEO_VISUAL_NOTICE = "视频仅抽样分析 4 帧画面，不分析声音或音轨；未抽样部分可能遗漏。";

function abortError(signal: AbortSignal) {
    return signal.reason instanceof Error ? signal.reason : new DOMException("用户停止了请求", "AbortError");
}

function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
        const finish = () => signal.removeEventListener("abort", abort);
        const abort = () => { finish(); reject(abortError(signal)); };
        signal.addEventListener("abort", abort, { once: true });
        work.then((value) => { finish(); resolve(value); }, (error) => { finish(); reject(error); });
    });
}

export function assertHomeMediaDimensions(width: number, height: number) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1 || width > 16384 || height > 16384 || width * height > 40_000_000) throw new Error("素材解码尺寸超过预算（最多 4000 万像素，单边不超过 16384）。请缩小素材后重试。");
}

// 读取常见格式头部，先校验像素预算再交给浏览器解码，避免压缩体积小的超大图片。
async function inspectImage(blob: Blob, signal: AbortSignal) {
    const bytes = new Uint8Array(await bounded(blob.slice(0, 1024 * 1024).arrayBuffer(), signal));
    const view = new DataView(bytes.buffer);
    const ascii = (start: number, length: number) => String.fromCharCode(...bytes.slice(start, start + length));
    let width = 0;
    let height = 0;
    if (bytes.length >= 24 && bytes[0] === 137 && ascii(1, 3) === "PNG") {
        width = view.getUint32(16); height = view.getUint32(20);
    } else if (bytes.length >= 10 && ascii(0, 3) === "GIF") {
        width = view.getUint16(6, true); height = view.getUint16(8, true);
    } else if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
        if (ascii(12, 4) === "VP8X") {
            width = 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16);
            height = 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16);
        } else if (ascii(12, 4) === "VP8 ") {
            width = view.getUint16(26, true) & 0x3fff; height = view.getUint16(28, true) & 0x3fff;
        } else if (ascii(12, 4) === "VP8L" && bytes[20] === 47) {
            const bits = view.getUint32(21, true);
            width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1;
        }
    } else if (bytes[0] === 255 && bytes[1] === 216) {
        for (let offset = 2; offset + 9 < bytes.length;) {
            if (bytes[offset++] !== 255) break;
            while (bytes[offset] === 255) offset++;
            const marker = bytes[offset++];
            if (marker === 217 || marker === 218 || offset + 2 > bytes.length) break;
            const size = view.getUint16(offset);
            if (size < 2 || offset + size > bytes.length) break;
            if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
                height = view.getUint16(offset + 3); width = view.getUint16(offset + 5); break;
            }
            offset += size;
        }
    }
    if (!width || !height) throw new Error("无法安全识别图片尺寸，请转为 PNG、JPEG、WebP 或 GIF 后重试。");
    assertHomeMediaDimensions(width, height);
}

async function readAttachmentBlob(item: HomeAttachment, signal: AbortSignal): Promise<Blob> {
    if (item.storageKey) {
        const blob = await bounded(item.kind === "image" ? getImageBlob(item.storageKey) : getMediaBlob(item.storageKey), signal);
        if (!blob) throw new Error(`找不到素材「${item.name}」的本地文件，请重新添加。`);
        if (!blob.size || blob.size > HOME_MEDIA_MAX_BYTES) throw new Error("素材文件无效或超过 100 MiB，请缩小后重试。");
        return blob;
    }
    const response = await fetch(item.url, { signal });
    if (!response.ok || !response.body) throw new Error(`无法读取素材「${item.name}」。`);
    if (Number(response.headers.get("content-length")) > HOME_MEDIA_MAX_BYTES) throw new Error("素材超过 100 MiB，请缩小后重试。");
    const reader = response.body.getReader();
    const abort = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener("abort", abort, { once: true });
    const parts: BlobPart[] = [];
    let size = 0;
    try {
        for (;;) {
            const { value, done } = await bounded(reader.read(), signal);
            if (signal.aborted) throw abortError(signal);
            if (done) break;
            size += value.byteLength;
            if (size > HOME_MEDIA_MAX_BYTES) throw new Error("素材超过 100 MiB，请缩小后重试。");
            parts.push(value as BlobPart);
        }
    } finally {
        signal.removeEventListener("abort", abort);
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
    if (!size) throw new Error("素材文件为空，请重新添加。");
    return new Blob(parts, { type: response.headers.get("content-type")?.split(";")[0] || item.mimeType || "application/octet-stream" });
}

function mediaEvent(element: HTMLImageElement | HTMLVideoElement, event: string, start: () => void, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
            clearTimeout(timer);
            element.removeEventListener(event, done);
            element.removeEventListener("error", failed);
            signal.removeEventListener("abort", abort);
            if (error) reject(error); else resolve();
        };
        const done = () => finish();
        const failed = () => finish(new Error("素材解码失败，请检查文件格式。"));
        const abort = () => finish(abortError(signal));
        const timer = setTimeout(() => finish(new Error("素材解码超时，请缩小文件后重试。")), 10_000);
        element.addEventListener(event, done, { once: true });
        element.addEventListener("error", failed, { once: true });
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        else { try { start(); } catch (error) { finish(error instanceof Error ? error : new Error("素材解码失败。")); } }
    });
}

function visualJpeg(source: CanvasImageSource, width: number, height: number): string {
    assertHomeMediaDimensions(width, height);
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 1024 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    try {
        const context = canvas.getContext("2d");
        if (!context) throw new Error("无法创建视觉分析画布。");
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        for (const quality of [0.85, 0.7, 0.55, 0.4]) {
            const dataUrl = canvas.toDataURL("image/jpeg", quality);
            if (dataUrl.startsWith("data:image/jpeg;base64,") && dataUrl.length <= HOME_VISUAL_MAX_BYTES) return dataUrl;
        }
        throw new Error("压缩后的画面仍超过 1 MiB，请缩小素材后重试。");
    } finally { canvas.width = 0; canvas.height = 0; }
}

export function homeVideoSampleTimes(duration: number): number[] {
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("无法读取视频时长，请更换视频文件。");
    return Array.from({ length: 4 }, (_, index) => duration * (index + 0.5) / 4);
}

async function extractVisual(item: HomeAttachment, blob: Blob, signal: AbortSignal): Promise<NonNullable<HomeAgentAttachment["visual"]>> {
    if (item.kind === "image") {
        await inspectImage(blob, signal);
        const image = new Image();
        const url = URL.createObjectURL(blob);
        try {
            await mediaEvent(image, "load", () => { image.src = url; }, signal);
            return [{ dataUrl: visualJpeg(image, image.naturalWidth, image.naturalHeight) }];
        } finally { image.removeAttribute("src"); URL.revokeObjectURL(url); }
    }
    const video = document.createElement("video");
    const url = URL.createObjectURL(blob);
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    try {
        await mediaEvent(video, "loadedmetadata", () => { video.src = url; video.load(); }, signal);
        assertHomeMediaDimensions(video.videoWidth, video.videoHeight);
        const frames: NonNullable<HomeAgentAttachment["visual"]> = [];
        for (const time of homeVideoSampleTimes(video.duration)) {
            await mediaEvent(video, "seeked", () => { video.currentTime = time; }, signal);
            frames.push({ dataUrl: visualJpeg(video, video.videoWidth, video.videoHeight), time });
        }
        return frames;
    } finally { video.pause(); video.removeAttribute("src"); video.load(); URL.revokeObjectURL(url); }
}

export async function prepareHomeAttachments(settings: HomeSettings, attachments: HomeAttachment[], signal: AbortSignal): Promise<{ attachments: HomeAttachment[]; agentAttachments: HomeAgentAttachment[] }> {
    if (settings.kind === "chat" && attachments.some((item) => item.kind === "audio")) throw new Error("当前不支持音频分析，请改用图片或视频。");
    if (settings.kind === "chat" && attachments.length > 3) throw new Error("视觉分析最多支持 3 个素材、合计 12 帧。");
    if (signal.aborted) throw abortError(signal);
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error("素材准备超时，请缩小文件后重试。")), 60_000);
    const output: HomeAttachment[] = [];
    const agentAttachments: HomeAgentAttachment[] = [];
    let totalBytes = 0;
    let frames = 0;
    let visualBytes = 0;
    try {
        for (const source of attachments) {
            let item = { id: source.id, kind: source.kind, name: source.name, url: source.url, storageKey: source.storageKey, mimeType: source.mimeType };
            const agent: HomeAgentAttachment = { kind: item.kind, name: item.name };
            if (!item.storageKey || settings.kind === "chat") {
                const blob = await bounded(readAttachmentBlob(item, controller.signal), controller.signal);
                totalBytes += blob.size;
                if (totalBytes > HOME_MEDIA_MAX_BYTES) throw new Error("本次素材合计超过 100 MiB，请缩小后重试。");
                if (settings.kind === "chat") {
                    agent.visual = await extractVisual(item, blob, controller.signal);
                    frames += agent.visual.length;
                    visualBytes += agent.visual.reduce((sum, frame) => sum + frame.dataUrl.length, 0);
                    if (frames > 12 || visualBytes > 12 * HOME_VISUAL_MAX_BYTES) throw new Error("本次视觉画面超过总量限制，请减少素材。");
                }
                if (!item.storageKey) {
                    if (item.kind === "image" && settings.kind !== "chat") await inspectImage(blob, controller.signal);
                    const saved = item.kind === "image"
                        ? await bounded(uploadImage(blob, { signal: controller.signal }), controller.signal)
                        : await bounded(uploadMediaFile(blob, item.kind), controller.signal);
                    if (!saved.storageKey || !saved.bytes) throw new Error("输入素材未能保存到本地存储，请检查可用空间。");
                    item = { ...item, url: saved.url, storageKey: saved.storageKey, mimeType: saved.mimeType };
                }
            }
            if (controller.signal.aborted) throw abortError(controller.signal);
            output.push(item);
            agentAttachments.push(agent);
        }
        return { attachments: output, agentAttachments };
    } finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
}
