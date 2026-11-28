import axios from "axios";
import { nanoid } from "nanoid";
import { localGatewayRoot } from "@/services/api/image";
import { activePromptCloudApi, type AiConfig } from "@/stores/use-config-store";
import { getMediaBlob } from "@/services/file-storage";
import { getImageBlob } from "@/services/image-storage";
import type { DramaAssetKind, DramaGenerateInput, DramaProject } from "@/services/api/drama";
import type { DramaPipelineInput } from "@/lib/drama/use-drama-project";
import { automaticDramaProgress, AUTOMATIC_DRAMA_STAGES } from "@/lib/drama/pipeline";

export type DramaJobInputs = {
    text: DramaGenerateInput;
    "shot-media": { shotIds: string[]; mode: { image: boolean; video: boolean }; imageModel?: string; videoModel?: string; force?: boolean };
    "asset-media": { kind: DramaAssetKind; assetIds: string[]; force?: boolean };
    merge: { chapterIds: string[]; title?: string; fullClips?: boolean };
    pipeline: DramaPipelineInput;
};
export type DramaJobKind = keyof DramaJobInputs;
export type DramaJobStatus = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted";
export type DramaJob = {
    id: string; projectId: string; kind: DramaJobKind; status: DramaJobStatus;
    phase: string; message: string; logs: Array<{ seq: number; at: string; message: string; phase: string }>;
    progress: { completed: number; total: number }; createdAt: string; updatedAt: string;
    error?: string; input: DramaJobInputs[DramaJobKind]; checkpoint?: unknown;
};
export type DramaJobResult = { job: DramaJob; project: DramaProject };
export type DramaJobReceipt = { id: string; kind: DramaJobKind; input: DramaJobInputs[DramaJobKind]; stage: "preparing" | "submitting" | "accepted" | "unknown" };
export const DRAMA_BACKGROUND_UPGRADE = "当前网关不支持漫剧全阶段后台任务及媒体持久化，请升级网关；不会改用页面执行。";
export const isActiveDramaJob = (job: DramaJob | null | undefined) => Boolean(job && ["queued", "running", "cancelling"].includes(job.status));
export const canResumeDramaJob = (job: DramaJob | null | undefined) => Boolean(job && ["interrupted", "failed", "cancelled"].includes(job.status));
export const dramaJobStatusLabel = (status: DramaJobStatus) => ({ queued: "后台排队", running: "后台执行", cancelling: "正在取消", completed: "已完成", failed: "失败", cancelled: "已取消", interrupted: "执行中断" })[status];

function gateway(config: Pick<AiConfig, "baseUrl">) {
    const root = localGatewayRoot(config.baseUrl);
    const url = new URL(config.baseUrl);
    if (!root || url.username || url.password || url.search || url.hash) throw new Error("漫剧后台任务需要无凭据的本地网关地址");
    return root;
}
const jobsPath = (id: string) => `/api/dramas/${encodeURIComponent(id)}/jobs`;
export function dramaJobStorageKey(config: Pick<AiConfig, "baseUrl">, id: string) {
    return `infinite-canvas:drama-job:v1:${encodeURIComponent(gateway(config))}:${encodeURIComponent(id)}`;
}
export function readDramaJobReceipt(config: Pick<AiConfig, "baseUrl">, id: string): DramaJobReceipt | null {
    try {
        const value = JSON.parse(localStorage.getItem(dramaJobStorageKey(config, id)) || "null");
        if (value && /^drjob_[\w-]+$/.test(value.id) && ["text", "shot-media", "asset-media", "merge", "pipeline"].includes(value.kind)
            && ["preparing", "submitting", "accepted", "unknown"].includes(value.stage) && value.input && typeof value.input === "object") return value;
    } catch { /* 损坏的记录不推断为已接收的后台任务。 */ }
    return null;
}
export function saveDramaJobReceipt(config: Pick<AiConfig, "baseUrl">, id: string, receipt: DramaJobReceipt) {
    // 显式白名单包络，不允许渠道配置或密钥进入持久化快照。
    const value = JSON.stringify({ id: receipt.id, kind: receipt.kind, input: receipt.input, stage: receipt.stage }, (key, item) => ["cloud", "apiKey", "authorization"].includes(key) ? undefined : item);
    localStorage.setItem(dramaJobStorageKey(config, id), value);
}
export function clearDramaJobReceipt(config: Pick<AiConfig, "baseUrl">, id: string, jobId: string) {
    if (readDramaJobReceipt(config, id)?.id === jobId) localStorage.removeItem(dramaJobStorageKey(config, id));
}
export function prepareDramaJob<K extends DramaJobKind>(config: AiConfig, id: string, kind: K, input: DramaJobInputs[K]): DramaJobReceipt {
    const pending = readDramaJobReceipt(config, id);
    if (pending && pending.stage !== "preparing") throw new Error("上次任务提交结果尚待确认，请先查询已保存的任务 ID，不会重复提交");
    const receipt: DramaJobReceipt = { id: `drjob_${nanoid()}`, kind, input, stage: "preparing" };
    saveDramaJobReceipt(config, id, receipt);
    return receipt;
}

export class DramaJobRequestError extends Error {
    constructor(message: string, public status?: number, public unknownOutcome = false) { super(message); this.name = "DramaJobRequestError"; }
}
async function request<T>(config: AiConfig, path: string, options: { body?: unknown; signal?: AbortSignal; timeout?: number } = {}): Promise<T> {
    try {
        const url = `${gateway(config)}${path}`;
        const response = options.body === undefined
            ? await axios.get<T>(url, { timeout: options.timeout || 30000, signal: options.signal })
            : await axios.post<T>(url, options.body, { timeout: options.timeout || 30000, signal: options.signal });
        return response.data;
    } catch (cause) {
        if (options.signal?.aborted) throw new DOMException("已停止页面等待，后台任务不受影响", "AbortError");
        if (axios.isAxiosError(cause)) {
            const status = cause.response?.status;
            const detail = (cause.response?.data as { error?: { message?: string } })?.error?.message;
            throw new DramaJobRequestError(detail || (status ? `后台任务请求失败（HTTP ${status}）` : "无法连接本地网关，任务状态尚未确认"), status, !status || status >= 500);
        }
        throw cause;
    }
}
export async function ensureDramaJobSupport(config: AiConfig, signal?: AbortSignal, automatic = false) {
    try {
        const value = await request<{ version: number; background: boolean; mediaPersistence: boolean; automaticPipeline?: boolean }>(config, "/api/drama-jobs/capabilities", { signal });
        if (value?.version !== 1 || value.background !== true || value.mediaPersistence !== true) throw new Error(DRAMA_BACKGROUND_UPGRADE);
        if (automatic && value.automaticPipeline !== true) throw new Error("当前网关不支持自动检测创作阶段，请在任务空闲时升级并重启网关；未提交新任务。");
    } catch (cause) {
        if (cause instanceof DramaJobRequestError && [404, 405, 501].includes(cause.status || 0)) throw new Error(DRAMA_BACKGROUND_UPGRADE);
        throw cause;
    }
}
export function listDramaJobs(config: AiConfig, id: string, signal?: AbortSignal) {
    return request<{ jobs: DramaJob[]; active: DramaJob | null; project: DramaProject }>(config, jobsPath(id), { signal });
}
export function getDramaJob(config: AiConfig, id: string, jobId: string, signal?: AbortSignal) {
    return request<DramaJobResult>(config, `${jobsPath(id)}/${encodeURIComponent(jobId)}`, { signal });
}
function cloudPayload(config: AiConfig) {
    const api = activePromptCloudApi(config);
    return api?.baseUrl?.trim() && api.apiKey?.trim() && api.model?.trim()
        ? { baseUrl: api.baseUrl.trim(), apiKey: api.apiKey.trim(), model: api.model.trim(), apiFormat: api.apiFormat } : undefined;
}
function jobCloud(config: AiConfig, receipt: Pick<DramaJobReceipt, "kind" | "input">) {
    return (receipt.kind === "text" || receipt.kind === "pipeline") && (receipt.input as DramaGenerateInput).engine === "cloud" ? cloudPayload(config) : undefined;
}
export async function createDramaJob(config: AiConfig, id: string, receipt: DramaJobReceipt, signal?: AbortSignal): Promise<DramaJobResult> {
    const persisted = readDramaJobReceipt(config, id);
    if (!persisted || persisted.id !== receipt.id) throw new Error("后台任务 ID 未成功保存，未提交请求");
    // 刷新或未知响应只能 GET 同一 ID，不能重放 POST。
    if (persisted.stage !== "preparing") return getDramaJob(config, id, persisted.id, signal);
    if (signal?.aborted) throw new DOMException("准备已停止，尚未提交后台任务", "AbortError");
    saveDramaJobReceipt(config, id, { ...persisted, stage: "submitting" });
    try {
        const result = await request<DramaJobResult>(config, jobsPath(id), { body: { id: persisted.id, kind: persisted.kind, input: persisted.input, cloud: jobCloud(config, persisted) }, signal });
        if (result?.job?.id !== persisted.id || result.job.projectId !== id || result.project?.id !== id) throw new DramaJobRequestError("网关未返回预存的任务 ID，提交状态未知；请升级网关并查询原 ID", undefined, true);
        saveDramaJobReceipt(config, id, { ...persisted, stage: "accepted" });
        return result;
    } catch (cause) {
        if (cause instanceof DramaJobRequestError && !cause.unknownOutcome && cause.status && cause.status >= 400 && cause.status < 500) clearDramaJobReceipt(config, id, receipt.id);
        else saveDramaJobReceipt(config, id, { ...persisted, stage: "unknown" });
        throw cause;
    }
}
export function cancelDramaJob(config: AiConfig, id: string, jobId: string) {
    return request<{ job: DramaJob }>(config, `${jobsPath(id)}/${encodeURIComponent(jobId)}/cancel`, { body: {} });
}
export function resumeDramaJob(config: AiConfig, id: string, job: DramaJob, signal?: AbortSignal) {
    return request<DramaJobResult>(config, `${jobsPath(id)}/${encodeURIComponent(job.id)}/resume`, { body: { cloud: jobCloud(config, job) }, signal });
}

export function isPersistedDramaMedia(url?: string, baseUrl?: string) {
    if (!url) return false;
    if (/^\/files\/[^/?#]+(?:\?[^#]*)?$/.test(url)) return true;
    try { const parsed = new URL(url); return Boolean(baseUrl && parsed.origin === localGatewayRoot(baseUrl) && /^\/files\/[^/]+$/.test(parsed.pathname)); } catch { return false; }
}
export function resolveDramaMediaUrl(baseUrl: string, url?: string) {
    if (!url) return "";
    return url.startsWith("/files/") ? `${localGatewayRoot(baseUrl)}${url}` : url;
}
type MigrationTarget = { kind: "asset" | "shot-image" | "shot-video" | "film"; assetKind?: DramaAssetKind; id: string; storageKey?: string; url?: string; label: string };
export function dramaMediaMigrationTargets(project: DramaProject, receipt: Pick<DramaJobReceipt, "kind" | "input">): MigrationTarget[] {
    const targets = new Map<string, MigrationTarget>();
    const add = (target: MigrationTarget) => { if (target.storageKey || target.url) targets.set(`${target.kind}:${target.assetKind || ""}:${target.id}`, target); };
    const asset = (kind: DramaAssetKind, id: string) => {
        const item = project.assets[kind].find((entry) => entry.id === id);
        if (!item) throw new Error(`参考素材「${id}」不存在，请修复引用`);
        add({ kind: "asset", assetKind: kind, id, storageKey: item.storageKey, url: item.url, label: item.name });
    };
    const refs = (shot: DramaProject["shots"][number]) => {
        shot.refs.characters.forEach((id) => asset("characters", id));
        if (shot.refs.scene) asset("scenes", shot.refs.scene);
        shot.refs.props.forEach((id) => asset("props", id));
    };
    const shotMedia = (shot: DramaProject["shots"][number], media: "image" | "video") => add({ kind: media === "image" ? "shot-image" : "shot-video", id: shot.id, storageKey: shot[`${media}StorageKey`], url: shot[`${media}Url`], label: shot.title });
    if (receipt.kind === "shot-media") {
        const input = receipt.input as DramaJobInputs["shot-media"];
        for (const shot of project.shots.filter((item) => input.shotIds.includes(item.id))) {
            const newImage = input.mode.image && (input.force || (!shot.imageStorageKey && !shot.imageUrl));
            if (newImage) refs(shot);
            if (input.mode.video && !newImage && (input.force || (!shot.videoStorageKey && !shot.videoUrl))) shotMedia(shot, "image");
        }
    } else if (receipt.kind === "merge") {
        const input = receipt.input as DramaJobInputs["merge"];
        project.shots.filter((shot) => input.chapterIds.includes(shot.chapterId)).forEach((shot) => shotMedia(shot, "video"));
    } else if (receipt.kind === "pipeline") {
        const input = receipt.input as DramaPipelineInput;
        if (input.automatic && automaticDramaProgress(project).every((item) => item.done)) return [];
        const stages = input.automatic ? AUTOMATIC_DRAMA_STAGES : input.stages;
        if (!stages) return [];
        if (stages.shotImage) for (const kind of ["characters", "scenes", "props"] as const) project.assets[kind].forEach((item) => asset(kind, item.id));
        for (const shot of project.shots) {
            if (stages.shotVideo && !shot.videoStorageKey && !shot.videoUrl) shotMedia(shot, "image");
            if (stages.film) shotMedia(shot, "video");
        }
    }
    return [...targets.values()];
}
export async function migrateDramaJobMedia(config: AiConfig, project: DramaProject, receipt: Pick<DramaJobReceipt, "kind" | "input">, options: { signal?: AbortSignal; onProject?: (project: DramaProject) => void; onProgress?: (message: string) => void } = {}) {
    let current = project;
    for (const target of dramaMediaMigrationTargets(project, receipt)) {
        if (options.signal?.aborted) throw new DOMException("媒体准备已停止，后台任务尚未提交", "AbortError");
        if (isPersistedDramaMedia(target.url, config.baseUrl)) continue;
        if (!target.storageKey) throw new Error(`「${target.label}」只有浏览器或外部媒体地址，无法迁移；请重新上传媒体`);
        options.onProgress?.(`上传旧媒体到网关：${target.label}（后台任务尚未提交）`);
        const blob = await getMediaBlob(target.storageKey) || await getImageBlob(target.storageKey);
        if (!blob?.size) throw new Error(`「${target.label}」的本地媒体已丢失，未提交后台任务；请重新上传或生成`);
        if (options.signal?.aborted) throw new DOMException("媒体准备已停止", "AbortError");
        const body = new FormData();
        const extension = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "video/mp4": "mp4", "video/webm": "webm", "audio/wav": "wav", "audio/mpeg": "mp3" } as Record<string, string>)[blob.type] || "bin";
        body.append("file", blob, `media.${extension}`);
        body.append("kind", target.kind);
        body.append("id", target.id);
        body.append("expectedStorageKey", target.storageKey);
        if (target.assetKind) body.append("assetKind", target.assetKind);
        const result = await request<{ project: DramaProject; url: string }>(config, `/api/dramas/${encodeURIComponent(project.id)}/media`, { body, signal: options.signal, timeout: 120000 });
        if (result.project?.id !== project.id || !isPersistedDramaMedia(result.url, config.baseUrl)) throw new Error("网关未确认媒体持久化，未提交后台任务");
        current = result.project;
        options.onProject?.(current);
    }
    return current;
}
