import axios from "axios";

import { localGatewayRoot } from "@/services/api/image";
import { activePromptCloudApi, type AiConfig } from "@/stores/use-config-store";

/**
 * 「AI 漫剧」的数据接口。
 *
 * 一个项目 = 小说原文 + 章节 + 分镜 + 素材库 + 成片，全部落在网关：
 * 漫剧是按章推进的长周期生产，清一次浏览器缓存就没了等于白做。
 */

export type DramaShotStatus = "idle" | "queued" | "running" | "done" | "failed" | "cancelled";

/** 只保存本地视频续查所需字段，不持久化全局渠道、脚本或密钥。 */
export type DramaVideoTask = {
    id: string;
    provider: "openai";
    model: string;
    status: "pending" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
    config: { baseUrl: string; videoSeconds: string; videoMode: string; size: string; vquality: string; frameMode?: "first" | "last" | "both" };
    createdAt: string;
    error?: string;
};
export type DramaChapterStatus = "pending" | "outlined" | "written" | "storyboarded" | "producing" | "done";

export type DramaChapter = {
    id: string;
    seq: number;
    title: string;
    outline: string;
    content: string;
    status: DramaChapterStatus;
    shotCount: number;
    /** H3 镜头草案；生成分镜前不会写入 project.shots。 */
    h3Plan?: DramaShot[];
    /** 分段写作的已保存检查点；旧章节无此字段时沿用已有正文。 */
    writing?: { targetWords: number; completedParts: number; totalParts: number; done: boolean };
    h3Generation?: { done: boolean; targetShotCount: number };
    error?: string;
};

/** H3 六段式提示词，字段名与 MiniMax H3 Ref2VA 一致且顺序固定。 */
export type DramaH3Prompt = {
    subject_definitions: string;
    summary: string;
    retention_analysis: string;
    detailed_description: string;
    overall_soundscape: string;
    non_diegetic_music: string;
};

/** 整剧锁定表：人物/场景/道具锁死 + 统一参考图编号。 */
export type DramaLockSheet = {
    pictureOrder: Array<{ index: number; name: string; kind: string; assetId: string }>;
    characters: Array<{
        assetId: string;
        name: string;
        speakerId: string;
        outfitLock: string;
        hairLock: string;
        voiceLock: string;
        positionLock: string;
        faceNote: string;
    }>;
    scenes: Array<{ assetId: string; name: string; layoutLock: string; lightLock: string }>;
    props: Array<{ assetId: string; name: string; lock: string }>;
    updatedAt?: string;
};

export type DramaAuditIssue = { code: string; message: string; shotId?: string };

export type DramaShot = {
    id: string;
    chapterId: string;
    seq: number;
    title: string;
    duration: number;
    shotType: string;
    cameraAngle: string;
    storyBeat: string;
    actionProgression: string;
    dialogue: string;
    positive: string;
    negative: string;
    videoMode: string;
    /** 短剧 H3 规范字段：本段内起点、说话人、语速气口与空间锚点。 */
    start?: number;
    speakerId?: string;
    speakingCharacterId?: string;
    pauseSeconds?: number;
    actionSeconds?: number;
    pace?: number;
    positionLock?: string;
    /** 镜头首尾状态与屏幕方向；旧镜头可能没有此字段。 */
    continuity?: { openingState: string; closingState: string; screenDirection: string };
    h3Prompt?: DramaH3Prompt | null;
    refs: { characters: string[]; scene: string; props: string[] };
    imageStorageKey?: string;
    imageUrl?: string;
    videoStorageKey?: string;
    videoUrl?: string;
    videoTask?: DramaVideoTask;
    status: DramaShotStatus;
    error?: string;
};

export type DramaAssetKind = "characters" | "scenes" | "props" | "audios" | "musics";

export type DramaAsset = {
    id: string;
    name: string;
    kind: DramaAssetKind;
    description: string;
    prompt: string;
    voice?: string;
    url?: string;
    storageKey?: string;
    status?: DramaShotStatus;
    updatedAt?: string;
};

export type DramaFilm = {
    id: string;
    title: string;
    chapterIds: string[];
    shotCount: number;
    duration: number;
    url?: string;
    storageKey?: string;
    createdAt: string;
};

export type DramaEngine = "local" | "cloud";

export type DramaSettings = {
    style: string;
    aspectRatio: string;
    /** 成片目标分辨率档：540p / 720p / 768p / 1080p。 */
    resolution: string;
    maxShotSeconds: number;
    /** 是否要背景音乐。关掉后抽取素材不再产出配乐，成片也不带 BGM。 */
    musicEnabled: boolean;
    imageModel: string;
    videoModel: string;
    engine: DramaEngine;
};

export type DramaProject = {
    id: string;
    version: number;
    name: string;
    idea: string;
    synopsis: string;
    settings: DramaSettings;
    chapters: DramaChapter[];
    shots: DramaShot[];
    assets: Record<DramaAssetKind, DramaAsset[]>;
    locks?: DramaLockSheet;
    films: DramaFilm[];
    textGeneration?: { chapters?: { targetCount: number; done: boolean; nextSeq?: number; rewrite?: boolean }; assets?: { done: boolean; completedUnits?: number } };
    generationCheckpoint?: { cursor: string };
    pipeline: { stage: string; note: string; updatedAt: string };
    createdAt: string;
    updatedAt: string;
};

export type DramaSummary = {
    id: string;
    name: string;
    synopsis: string;
    style: string;
    aspectRatio: string;
    resolution: string;
    musicEnabled: boolean;
    chapterCount: number;
    chapterWritten: number;
    shotCount: number;
    shotVideoCount: number;
    filmCount: number;
    coverKey: string;
    coverUrl: string;
    stage: string;
    createdAt: string;
    updatedAt: string;
};

function gatewayBase(config: AiConfig) {
    const root = localGatewayRoot(config.baseUrl);
    if (!root) throw new Error("当前不是本地网关渠道，AI 漫剧需要先连接本地网关");
    return root;
}

/** 把网关的结构化错误翻成人话，别让用户只看到「Request failed with status code 502」。 */
function toReadableError(cause: unknown): never {
    if (axios.isAxiosError(cause)) {
        if (axios.isCancel(cause)) throw new DOMException("生成已停止", "AbortError");
        const payload = cause.response?.data as { error?: { message?: string; code?: string; details?: unknown } } | undefined;
        const message = payload?.error?.message;
        if (message) throw new DramaGenerationError(message, payload?.error?.code, payload?.error?.details);
        if (cause.code === "ECONNABORTED") throw new DramaGenerationError("生成超时，请缩短单次任务或稍后重试", "generation_timeout");
        if (!cause.response) throw new Error("连不上本地网关，请确认网关正在运行");
    }
    throw cause instanceof Error ? cause : new Error(String(cause));
}

function client(config: AiConfig) {
    const base = gatewayBase(config);
    const wrap = <T>(request: Promise<{ data: T }>) => request.then((res) => res.data).catch(toReadableError);
    return {
        get: <T>(path: string) => wrap<T>(axios.get<T>(`${base}${path}`, { timeout: 30000 })),
        // signal 给「停止」用：网关整段生成本来要跑几分钟，不能中途掐断就只能干等。
        post: <T>(path: string, body: unknown, timeout = 30000, signal?: AbortSignal) => wrap<T>(axios.post<T>(`${base}${path}`, body, { timeout, signal })),
        put: <T>(path: string, body: unknown) => wrap<T>(axios.put<T>(`${base}${path}`, body, { timeout: 30000 })),
        delete: <T>(path: string) => wrap<T>(axios.delete<T>(`${base}${path}`, { timeout: 15000 })),
    };
}

/** 生成类请求的超时：本地模型冷加载 + 长推理，10 分钟。 */
const GENERATE_TIMEOUT = 600000;

export async function listDramas(config: AiConfig) {
    return (await client(config).get<{ dramas: DramaSummary[] }>("/api/dramas")).dramas;
}

export async function getDrama(config: AiConfig, id: string) {
    return (await client(config).get<{ project: DramaProject }>(`/api/dramas/${encodeURIComponent(id)}`)).project;
}

export async function createDrama(config: AiConfig, input: { name?: string; idea?: string; synopsis?: string; settings?: Partial<DramaSettings> }) {
    return (await client(config).post<{ project: DramaProject }>("/api/dramas", input)).project;
}

/** 局部更新：只传要改的字段，别把没加载的章节/分镜整表覆盖成空。 */
export async function saveDrama(config: AiConfig, id: string, patch: Partial<DramaProject>) {
    return (await client(config).put<{ project: DramaProject }>(`/api/dramas/${encodeURIComponent(id)}`, patch)).project;
}

export async function deleteDrama(config: AiConfig, id: string) {
    await client(config).delete(`/api/dramas/${encodeURIComponent(id)}`);
}

export type DramaGenerateStep = "novel" | "chapters" | "write" | "storyboard" | "assets" | "h3plan" | "locks" | "h3";

export type DramaGenerateInput = {
    step: DramaGenerateStep;
    /** 每次只生成并保存一个最小单元，由 agent-loop 自动继续。 */
    incremental?: boolean;
    unitCursor?: string;
    /** 仅用户显式重排/重新抽取时开启；next 不继承此开关。 */
    restart?: boolean;
    resume?: boolean;
    idea?: string;
    style?: string;
    chapterId?: string;
    chapterCount?: number;
    targetWords?: number;
    maxShotSeconds?: number;
    targetShotCount?: number;
    /** 断续生成：接在已有镜头后面，而不是替换整章。 */
    append?: boolean;
    /** 仅显式开启时允许旧版模型拆分镜；默认只从章节 H3 草案落成分镜。 */
    legacy?: boolean;
    /** assets/h3plan/storyboard/locks/h3 用：是否写 BGM。缺省跟随项目设置，规范默认无 BGM。 */
    musicEnabled?: boolean;
    /** 兼容参数；增量编译始终只处理一个镜头。 */
    batchSize?: number;
    /**
     * 本次生成用哪条引擎。
     *
     * 缺省时网关回落到项目的 settings.engine；显式传值优先，
     * 这样 Agent 面板选「本地」就一定是本地，不会被项目设置悄悄顶成云端。
     */
    engine?: DramaEngine;
};

export type DramaStoryboardResult = {
    chapterId: string;
    shots: DramaShot[];
    characters: DramaAsset[];
    scenes: DramaAsset[];
    props: DramaAsset[];
    truncated?: boolean;
};

/**
 * 云端参数：只有云端大模型这一份配置。
 *
 * 不传就是「没配」，让网关给出可读的 400；传了空壳反而会被当成已配置去发请求。
 */
function cloudPayload(config: AiConfig): { baseUrl: string; apiKey: string; model: string; apiFormat?: string } | undefined {
    const api = activePromptCloudApi(config);
    if (!api) return undefined;
    const baseUrl = (api.baseUrl || "").trim();
    const apiKey = (api.apiKey || "").trim();
    const model = (api.model || "").trim();
    if (!baseUrl || !apiKey || !model) return undefined;
    return { baseUrl, apiKey, model, apiFormat: api.apiFormat };
}

/** 选云端但还没配好云端大模型：给一句能直接照着做的提示。 */
export function dramaCloudMissingMessage(config: AiConfig) {
    const api = activePromptCloudApi(config);
    if (!api) return "还没有配置云端大模型：设置 → 云端 API 里添加一条（Base URL / Key / 模型），或在下方切换成本地模型。";
    return `云端大模型「${api.name}」配置不完整（缺 ${[!(api.baseUrl || "").trim() && "Base URL", !(api.apiKey || "").trim() && "API Key", !(api.model || "").trim() && "模型"].filter(Boolean).join(" / ")}）：设置 → 云端 API 补全，或切换成本地模型。`;
}

const H3_FIELD_ORDER: Array<keyof DramaH3Prompt> = [
    "subject_definitions",
    "summary",
    "retention_analysis",
    "detailed_description",
    "overall_soundscape",
    "non_diegetic_music",
];

/** 和后端同序拼接：送视频接口前把六段式压成一条完整提示词。 */
export function formatH3Prompt(prompt: DramaH3Prompt | null | undefined): string {
    if (!prompt) return "";
    return H3_FIELD_ORDER.map((field) => (prompt[field] || "").trim() ? `${field}:\n${prompt[field].trim()}` : "").filter(Boolean).join("\n\n");
}

/** 交付校验：语速气口、锁人、参考图编号、锁定表、H3 六段式与 BGM。 */
export async function auditDrama(config: AiConfig, id: string) {
    return client(config).get<{ issues: DramaAuditIssue[]; ok: boolean }>(`/api/dramas/${encodeURIComponent(id)}/audit`);
}

export type DramaGenerationProgress = {
    type: "progress";
    phase: string;
    message: string;
    model?: string;
    promptId?: string;
    nodeId?: string;
    queuePosition?: number;
    elapsedMs: number;
    heartbeat?: boolean;
    at: string;
    engine: DramaEngine;
    step: DramaGenerateStep;
};

export type DramaGenerateResult = {
    project: DramaProject;
    /** 服务端确认当前项已保存后给出的下一项；缺省表示本次工作已完成。 */
    next?: DramaGenerateInput;
    board?: DramaStoryboardResult;
    chapter?: DramaChapter;
    locks?: DramaLockSheet;
    compiled?: number;
    planned?: number;
    missing?: string[];
    audit?: DramaAuditIssue[];
};

export class DramaGenerationError extends Error {
    constructor(message: string, public code?: string, public details?: unknown) {
        super(message);
        this.name = "DramaGenerationError";
    }
}

function parseGenerationJson(text: string): Record<string, unknown> {
    try {
        const value: unknown = JSON.parse(text);
        if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
        // 不把响应原文带进错误，避免生成内容或服务商敏感信息进入日志。
    }
    throw new DramaGenerationError("网关生成响应格式不正确，请检查网关日志", "generation_protocol_error");
}

function generationPayloadError(payload: Record<string, unknown>, fallback: string) {
    const error = payload.error && typeof payload.error === "object" ? payload.error as Record<string, unknown> : {};
    return new DramaGenerationError(typeof error.message === "string" ? error.message : fallback, typeof error.code === "string" ? error.code : undefined, error.details);
}

function generationResult(payload: unknown): DramaGenerateResult {
    if (!payload || typeof payload !== "object" || !("project" in payload) || !payload.project || typeof payload.project !== "object") {
        throw new DramaGenerationError("网关未返回有效的生成结果，请刷新项目确认结果后再操作", "generation_missing_result");
    }
    return payload as DramaGenerateResult;
}

/** 单项保存确认后才进入下一轮。手动入口与 Agent 共用，不重发未知结果的失败请求。 */
export async function generateDramaLoop(
    config: AiConfig,
    id: string,
    input: DramaGenerateInput,
    options: {
        signal?: AbortSignal;
        onProgress?: (progress: DramaGenerationProgress) => void;
        onResult?: (result: DramaGenerateResult, unit: number) => void | Promise<void>;
    } = {},
): Promise<DramaGenerateResult> {
    const incremental = ["novel", "chapters", "write", "assets", "h3plan", "h3"].includes(input.step);
    let next: DramaGenerateInput = { ...input, ...(incremental ? { incremental: true } : {}) };
    let checkpoint = "";
    for (let unit = 1; unit <= 900; unit++) {
        if (options.signal?.aborted) throw new DOMException("生成已停止", "AbortError");
        const result = await generateDrama(config, id, next, options);
        // 已保存产物立即显示；后续异常不会撤回先前单元。
        await options.onResult?.(result, unit);
        if (options.signal?.aborted) throw new DOMException("生成已停止", "AbortError");
        if (!result.next) return result;
        const project = result.project;
        const saved = JSON.stringify([project.textGeneration, project.chapters, project.shots, project.assets]);
        if (saved === checkpoint) throw new DramaGenerationError("生成未推进，已停止自动循环；此前结果已保存，请检查当前单元", "generation_no_progress");
        checkpoint = saved;
        if (![input.step, ...(input.step === "novel" ? ["chapters"] : [])].includes(result.next.step)) {
            throw new DramaGenerationError("下一生成单元不属于当前任务，已停止自动循环", "generation_protocol_error");
        }
        // restart 只属于首次显式操作，不能每轮重新开始同一阶段。
        const { restart: _restart, ...continuation } = input;
        next = { ...continuation, ...result.next, incremental: true, engine: input.engine };
    }
    throw new DramaGenerationError("已达到单次自动循环的安全上限，结果已保存，可继续缺失项", "generation_loop_limit");
}

export async function generateDrama(config: AiConfig, id: string, input: DramaGenerateInput, options: { signal?: AbortSignal; onProgress?: (progress: DramaGenerationProgress) => void } = {}): Promise<DramaGenerateResult> {
    // 云端端点必须取「云端 API」那份配置；本地生成不携带云端 Key。
    const cloud = input.engine === "cloud" ? cloudPayload(config) : undefined;
    const path = `/api/dramas/${encodeURIComponent(id)}/generate`;
    const url = `${gatewayBase(config)}${path}`;
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancel = (reason: Error) => {
        controller.abort(reason);
        void reader?.cancel().catch(() => undefined);
    };
    const onAbort = () => cancel(new DOMException("生成已停止", "AbortError"));
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => cancel(new DramaGenerationError("生成超时，请缩短单次任务或稍后重试", "generation_timeout")), GENERATE_TIMEOUT);
    const checkAborted = () => {
        if (controller.signal.aborted) throw controller.signal.reason;
    };
    try {
        if (options.signal?.aborted) onAbort();
        checkAborted();
        const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/x-ndjson, application/json" },
            body: JSON.stringify({ ...input, cloud, stream: true }),
            signal: controller.signal,
        });
        reader = response.body?.getReader();
        checkAborted();
        if (!reader) throw new DramaGenerationError("网关生成响应为空，请刷新项目确认结果后再操作", "generation_missing_result");
        const streamed = (response.headers.get("content-type") || "").toLowerCase().includes("application/x-ndjson");
        const decoder = new TextDecoder();
        let buffer = "";
        const readEvent = (line: string): DramaGenerateResult | undefined => {
            if (!line.trim()) return;
            const event = parseGenerationJson(line);
            if (event.type === "error" || event.error) throw generationPayloadError(event, "生成失败，请检查网关日志");
            if (!response.ok) throw generationPayloadError(event, `网关生成请求失败（HTTP ${response.status}）`);
            if (event.type === "result") return generationResult(event.data);
            if (event.type === "progress" && typeof event.phase === "string" && typeof event.message === "string" && typeof event.elapsedMs === "number" && Number.isFinite(event.elapsedMs)) {
                options.onProgress?.(event as DramaGenerationProgress);
                return;
            }
            throw new DramaGenerationError("网关返回了无法识别的生成事件", "generation_protocol_error");
        };
        while (true) {
            checkAborted();
            const { done, value } = await reader.read();
            checkAborted();
            buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
            if (streamed) {
                let end: number;
                while ((end = buffer.indexOf("\n")) >= 0) {
                    const line = buffer.slice(0, end);
                    buffer = buffer.slice(end + 1);
                    const result = readEvent(line);
                    if (result) return result;
                }
            }
            if (!done) continue;
            if (!streamed) {
                const payload = parseGenerationJson(buffer);
                if (payload.error || !response.ok) throw generationPayloadError(payload, `网关生成请求失败（HTTP ${response.status}）`);
                return generationResult(payload);
            }
            const result = readEvent(buffer);
            if (result) return result;
            throw new DramaGenerationError("生成连接已结束，但未收到最终结果；请刷新项目确认结果后再操作", "generation_stream_incomplete");
        }
    } catch (cause) {
        checkAborted();
        if (cause instanceof TypeError) throw new DramaGenerationError("生成连接异常，请确认本地网关正在运行；请先刷新项目确认结果，避免重复生成", "generation_connection_error");
        throw cause;
    } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", onAbort);
        if (reader) {
            void reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
    }
}
