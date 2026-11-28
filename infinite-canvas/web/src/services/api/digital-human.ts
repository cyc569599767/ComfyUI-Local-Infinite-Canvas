import { isLocalGatewayUrl } from "@/constant/app-mode";
import { getMediaBlob } from "@/services/file-storage";
import { imageToDataUrl } from "@/services/image-storage";
import type { ReferenceAudio } from "@/types/media";
import type { ReferenceImage } from "@/types/image";

export type DigitalHumanBatch = { id: string; status: string; error?: string; cancelRequested?: boolean; segments: Array<{ id: string; taskId: string; status: string; error?: string }> };
export type DigitalHumanBatchRequest = { id: string; size: string; ratio: string; resolution: number; segments: Array<{ id: string; prompt: string; seconds: number }> };
export class DigitalHumanBatchError extends Error {
    constructor(message: string, readonly terminal = false) { super(message); this.name = "DigitalHumanBatchError"; }
}
function root(baseUrl: string) {
    const url = new URL(baseUrl);
    if (!isLocalGatewayUrl(baseUrl) || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || !["/", "/v1", "/v1/"].includes(url.pathname)) throw new DigitalHumanBatchError("数字人后台任务的原网关地址无效", true);
    return url.origin;
}
async function request(baseUrl: string, path: string, init?: RequestInit): Promise<any> {
    const response = await fetch(`${root(baseUrl)}/api/digital-human/${path}`, { ...init, redirect: "error", signal: init?.signal || AbortSignal.timeout(30000) });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new DigitalHumanBatchError(data?.error?.message || data?.error || `数字人后台请求失败（${response.status}）；请检查网关版本与连接`, path === "jobs" && response.status < 500 && ![408, 429].includes(response.status));
    return data;
}
export async function ensureDigitalHumanSupport(baseUrl: string) {
    const value = await request(baseUrl, "capabilities");
    if (value?.backgroundBatch !== 1) throw new DigitalHumanBatchError("请更新并重启网关以启用数字人后台批次；未提交任务", true);
}
export async function submitDigitalHumanBatch(baseUrl: string, job: DigitalHumanBatchRequest, audio: ReferenceAudio, image: ReferenceImage) {
    let audioBlob: Blob, imageBlob: Blob;
    try {
        const stored = audio.storageKey ? await getMediaBlob(audio.storageKey) : await (await fetch(audio.url)).blob();
        if (!stored?.size) throw new Error("音频文件已丢失，请重新选择");
        audioBlob = stored;
        const imageUrl = await imageToDataUrl(image);
        if (!imageUrl) throw new Error("人物图片已丢失，请重新选择");
        imageBlob = await (await fetch(imageUrl)).blob();
        if (!imageBlob.size) throw new Error("人物图片已丢失，请重新选择");
    } catch (error) { throw new DigitalHumanBatchError(error instanceof Error ? error.message : String(error), true); }
    const body = new FormData();
    body.set("job", JSON.stringify(job));
    body.set("image", imageBlob, image.name || "reference.png");
    body.set("audio", audioBlob, audio.name || "reference.wav");
    const value = await request(baseUrl, "jobs", { method: "POST", body, signal: AbortSignal.timeout(120000) });
    validateBatch(value, job.id);
}
function validateBatch(value: DigitalHumanBatch, id: string) {
    if (value?.id !== id || !Array.isArray(value.segments) || !["queued", "running", "completed", "failed", "cancelled"].includes(value.status)) throw new Error("后台未返回有效批次；保留原 ID，未重新提交");
    return value;
}
export async function readDigitalHumanBatch(baseUrl: string, id: string) {
    return validateBatch(await request(baseUrl, `jobs/${encodeURIComponent(id)}`), id);
}
export async function cancelDigitalHumanBatch(baseUrl: string, id: string) {
    return validateBatch(await request(baseUrl, `jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" }), id);
}
