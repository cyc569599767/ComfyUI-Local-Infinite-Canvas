import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { App, Button, Drawer, Empty, Image, Input, InputNumber, Modal, Select, Tag, Upload } from "antd";
import type { UploadProps } from "antd";
import { AudioLines, Check, CheckCircle2, Clock3, Film, FolderOpen, History, ImagePlus, LoaderCircle, Maximize2, Mic2, Search, Sparkles, Square, Trash2 } from "lucide-react";
import localforage from "localforage";
import { nanoid } from "nanoid";
import { useTranslation } from "react-i18next";

import { CAMERA_MOVES, CAMERA_REPEAT_WINDOW, type CameraMove, type DigitalHumanSegment } from "@/components/canvas/digital-human-workbench-panel";
import { HOME_VIDEO_MODEL, HOME_VIDEO_WORKFLOW, homeGenerationConfig, homeOutputSize } from "@/lib/home-generation";
import { videoRatioOptions } from "@/lib/media-size";
import { archiveGenerationOutput } from "@/lib/generation-log-assets";
import { createGenerationLogController, generationIsActive, type GenerationLogBase, type GenerationStatus } from "@/lib/generation-log";
import { cancelVideoGenerationTask, createVideoGenerationTask, isVideoTaskFailed, storeGeneratedVideo, waitForVideoGenerationTask, type VideoGenerationTask } from "@/services/api/video";
import { getMediaBlob, readAudioMeta, resolveMediaUrl, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { ensureImagePreview, getImageBlob, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { CANVAS_ASSET_MIME, resolveDraggedAsset } from "@/lib/canvas/asset-drag";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import type { ReferenceAudio } from "@/types/media";
import type { ReferenceImage } from "@/types/image";
import i18n from "@/i18n";
import { LOCAL_GATEWAY_BASE_URL } from "@/constant/app-mode";
import { ensureDigitalHumanSupport, submitDigitalHumanBatch, readDigitalHumanBatch, cancelDigitalHumanBatch } from "@/services/api/digital-human";

const DEFAULT_SEGMENT_SECONDS = 6;
const MIN_VIDEO_SECONDS = 2;
const MAX_VIDEO_SECONDS = 15;
const DIGITAL_HUMAN_RESOLUTIONS = [480, 720, 1080] as const;
const DIGITAL_HUMAN_RATIOS = videoRatioOptions.filter((item) => item.value !== "auto").map((item) => item.value);
type DigitalHumanResolution = (typeof DIGITAL_HUMAN_RESOLUTIONS)[number];

type DigitalHumanRatio = (typeof DIGITAL_HUMAN_RATIOS)[number];

type DigitalHumanResult = {
    id: string;
    segmentId: string;
    status: "pending" | "running" | "success" | "failed" | "cancelled";
    task?: VideoGenerationTask;
    video?: UploadedFile;
    error?: string;
};

type DigitalHumanRunLog = GenerationLogBase & {
    title: string;
    backgroundJob?: { id: string; baseUrl: string };
    submissionAttempted?: boolean;
    audio: ReferenceAudio;
    reference: ReferenceImage;
    audioDuration: number;
    segmentSeconds: number;
    resolution: DigitalHumanResolution;
    ratio: DigitalHumanRatio;
    segments: DigitalHumanSegment[];
    selectedSegmentIds: string[];
    results: DigitalHumanResult[];
    status: GenerationStatus;
    successCount: number;
    failCount: number;
    durationMs?: number;
    cancelRequested?: boolean;
    resumeAvailable?: boolean;
    error?: string;
};

const digitalHumanLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "digital_human_generation_logs" });

async function readDigitalHumanLogs() {
    if (typeof window === "undefined") return [];
    const logs: DigitalHumanRunLog[] = [];
    await digitalHumanLogStore.iterate<DigitalHumanRunLog, void>((value) => { logs.push(value); });
    return Promise.all(logs.map(normalizeDigitalHumanLog));
}

async function normalizeDigitalHumanLog(log: Partial<DigitalHumanRunLog>): Promise<DigitalHumanRunLog> {
    const audio = log.audio?.storageKey ? { ...log.audio, url: await resolveMediaUrl(log.audio.storageKey, log.audio.url) } : log.audio;
    const reference = log.reference?.storageKey
        ? {
              ...log.reference,
              url: await resolveImageUrl(log.reference.storageKey, log.reference.url || log.reference.dataUrl),
              dataUrl: await resolveImageUrl(log.reference.storageKey, log.reference.dataUrl),
          }
        : log.reference;
    if (reference?.storageKey) void ensureImagePreview(reference.storageKey);
    const results = await Promise.all(
        (log.results || []).map(async (item) => ({
            ...item,
            video: item.video?.storageKey ? { ...item.video, url: await resolveMediaUrl(item.video.storageKey, item.video.url) } : item.video,
        })),
    );
    return {
        id: log.id || uid("digital-human"),
        createdAt: log.createdAt || Date.now(),
        status: log.status || "failed",
        title: log.title || "数字人",
        backgroundJob: log.backgroundJob,
        submissionAttempted: log.submissionAttempted,
        audio: audio!,
        reference: reference!,
        audioDuration: log.audioDuration || 30,
        segmentSeconds: log.segmentSeconds || DEFAULT_SEGMENT_SECONDS,
        resolution: DIGITAL_HUMAN_RESOLUTIONS.includes(log.resolution as DigitalHumanResolution) ? (log.resolution as DigitalHumanResolution) : 720,
        ratio: DIGITAL_HUMAN_RATIOS.includes(log.ratio as DigitalHumanRatio) ? (log.ratio as DigitalHumanRatio) : "9:16",
        segments: log.segments || [],
        selectedSegmentIds: log.selectedSegmentIds || [],
        results,
        successCount: log.successCount ?? results.filter((item) => item.status === "success").length,
        failCount: log.failCount ?? results.filter((item) => item.status === "failed").length,
        durationMs: log.durationMs,
        cancelRequested: log.cancelRequested,
        resumeAvailable: log.resumeAvailable,
        error: log.error,
    };
}

function serializeDigitalHumanLog(log: DigitalHumanRunLog): DigitalHumanRunLog {
    return {
        ...log,
        audio: { ...log.audio, url: log.audio.storageKey ? "" : log.audio.url },
        reference: { ...log.reference, url: log.reference.storageKey ? "" : log.reference.url, dataUrl: log.reference.storageKey ? "" : log.reference.dataUrl },
        results: log.results.map((item) => ({ ...item, video: item.video?.storageKey ? { ...item.video, url: "" } : item.video })),
    };
}

export const digitalHumanGenerationLogs = createGenerationLogController<DigitalHumanRunLog>({
    read: readDigitalHumanLogs,
    write: (log) => digitalHumanLogStore.setItem(log.id, serializeDigitalHumanLog(log)),
    remove: (id) => digitalHumanLogStore.removeItem(id),
});

const digitalHumanControllers = new Map<string, AbortController>();
const digitalHumanCancelErrors = new Map<string, string>();

function uid(prefix: string) {
    return `${prefix}-${Date.now().toString(36)}-${nanoid(5)}`;
}

function clampSeconds(value: number) {
    return Math.max(MIN_VIDEO_SECONDS, Math.min(MAX_VIDEO_SECONDS, Math.round(value || DEFAULT_SEGMENT_SECONDS)));
}

function cameraConflictsOf(segments: DigitalHumanSegment[], translate: (key: string, options?: Record<string, unknown>) => string) {
    const conflicts = new Map<string, string>();
    segments.forEach((segment, index) => {
        if (segment.camera === "固定") return;
        for (let back = 1; back < CAMERA_REPEAT_WINDOW && index - back >= 0; back += 1) {
            if (segments[index - back].camera === segment.camera) {
                conflicts.set(segment.id, translate("canvas.digitalHuman.cameraConflict", { count: back, move: segment.camera }));
                break;
            }
        }
    });
    return conflicts;
}

function updateResult(results: DigitalHumanResult[], id: string, patch: Partial<DigitalHumanResult>) {
    return results.map((item) => (item.id === id ? { ...item, ...patch } : item));
}

function resultError(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

function isUserStop(controller: AbortController, log?: DigitalHumanRunLog) {
    return (controller.signal.aborted && controller.signal.reason === "user-stop") || Boolean(log?.cancelRequested);
}

function promptForSegment(segment: DigitalHumanSegment, ratio: DigitalHumanRatio = "9:16", resolution: DigitalHumanResolution = 720) {
    return [
        "数字人近景口播，保持参考人物的脸部、发型、服装和身份一致。",
        `输出画幅 ${ratio}，分辨率 ${resolution}p。`,
        `第 ${segment.start.toFixed(1)}–${segment.end.toFixed(1)} 秒，${segment.camera}。`,
        segment.text.trim() || "人物自然表达，口型跟随参考音频，动作克制，镜头稳定。",
    ].join(" ");
}

function outputSizeForLog(log: Pick<DigitalHumanRunLog, "resolution" | "ratio">) {
    return homeOutputSize({ kind: "video", imageModel: "qwen21", videoMode: "reference", frameMode: "first", ratio: log.ratio, resolution: log.resolution, seconds: 5 });
}

function outputDimensionsForLog(log: Pick<DigitalHumanRunLog, "resolution" | "ratio">) {
    const match = /^(\\d+)x(\\d+)$/.exec(outputSizeForLog(log));
    return { width: match ? Number(match[1]) : 720, height: match ? Number(match[2]) : 1280 };
}

async function archiveDigitalHumanVideo(log: DigitalHumanRunLog, segment: DigitalHumanSegment, video: UploadedFile) {
    const dimensions = outputDimensionsForLog(log);
    await archiveGenerationOutput(log.id, `${log.id}:${segment.id}:video`, {
        kind: "video",
        title: `数字人 · ${segment.start.toFixed(1)}–${segment.end.toFixed(1)}s`,
        coverUrl: "",
        tags: ["数字人", "HyperFlow"],
        source: i18n.t("digitalHumanWorkshop.source"),
        data: {
            url: video.url,
            storageKey: video.storageKey,
            width: video.width || dimensions.width,
            height: video.height || dimensions.height,
            bytes: video.bytes,
            mimeType: video.mimeType || "video/mp4",
            durationMs: video.durationMs,
        },
        metadata: {
            source: "digital-human-workshop",
            generationId: log.id,
            segmentId: segment.id,
            model: HOME_VIDEO_MODEL,
            workflow: HOME_VIDEO_WORKFLOW,
            resolution: log.resolution,
            ratio: log.ratio,
            outputSize: outputSizeForLog(log),
            prompt: promptForSegment(segment, log.ratio, log.resolution),
        },
    });
}

export function digitalHumanNeedsRecovery(log: DigitalHumanRunLog) {
    return generationIsActive(log) || Boolean(log.resumeAvailable) || Boolean(log.cancelRequested);
}

export function initialDigitalHumanLog(logs: DigitalHumanRunLog[]) {
    return logs.find(digitalHumanNeedsRecovery);
}

function backgroundVideoConfig(log: DigitalHumanRunLog, effectiveConfig: AiConfig) {
    const config = homeGenerationConfig(effectiveConfig, { kind: "video", imageModel: "qwen21", videoMode: "reference", frameMode: "first", ratio: log.ratio, resolution: log.resolution, seconds: 5 });
    const baseUrl = log.backgroundJob!.baseUrl;
    return { ...config, baseUrl, channels: config.channels.map((channel) => ({ ...channel, baseUrl })) };
}

/** 新任务只提交一次批次。后台自行推进全部分镜；刷新、切页只续查。 */
export function runDigitalHumanBackground(log: DigitalHumanRunLog, effectiveConfig: AiConfig, resume = false) {
    return digitalHumanGenerationLogs.run(log.id, async () => {
        const job = log.backgroundJob!;
        const update = (patch: Partial<DigitalHumanRunLog>) => digitalHumanGenerationLogs.update(log.id, patch);
        try {
            if (!resume) {
                await digitalHumanGenerationLogs.save(log);
                await ensureDigitalHumanSupport(job.baseUrl);
                if (digitalHumanGenerationLogs.get(log.id)?.cancelRequested) {
                    await update({ status: "cancelled", cancelRequested: false, resumeAvailable: false, results: log.results.map((item) => ({ ...item, status: "cancelled" })) });
                    return;
                }
                await update({ submissionAttempted: true });
                try {
                    await submitDigitalHumanBatch(job.baseUrl, { id: job.id, size: outputSizeForLog(log), ratio: log.ratio, resolution: log.resolution,
                        segments: log.results.map((item) => { const s = log.segments.find((s) => s.id === item.segmentId)!; return { id: s.id, prompt: promptForSegment(s, log.ratio, log.resolution), seconds: clampSeconds(s.end - s.start) }; }),
                    }, log.audio, log.reference);
                } catch (error) {
                    if (error instanceof Error && (error as Error & { terminal?: boolean }).terminal) {
                        await update({ status: "failed", submissionAttempted: false, resumeAvailable: false, cancelRequested: false, results: log.results.map((item) => ({ ...item, status: "failed", error: resultError(error) })), error: resultError(error) });
                        return;
                    }
                    // 回包丢失也只能 GET 同一 ID；任何自动重 POST 都可能重复采样。
                    await update({ error: resultError(error) });
                }
            }
            for (;;) {
                const current = digitalHumanGenerationLogs.get(log.id);
                if (!current) return;
                if (current.cancelRequested) await cancelDigitalHumanBatch(job.baseUrl, job.id);
                const remote = await readDigitalHumanBatch(job.baseUrl, job.id);
                let results = [...current.results];
                for (const segment of remote.segments) {
                    const item = results.find((item) => item.segmentId === segment.id);
                    if (!item || item.status === "success") continue;
                    const task: VideoGenerationTask = { id: segment.taskId, provider: "openai", model: HOME_VIDEO_WORKFLOW };
                    if (segment.status === "completed") {
                        const original = current.segments.find((s) => s.id === segment.id)!;
                        const video = item.video?.url ? item.video : await storeGeneratedVideo(await waitForVideoGenerationTask(backgroundVideoConfig(current, effectiveConfig), task), `video:${segment.taskId}`);
                        results = updateResult(results, item.id, { task, video, status: "running" });
                        await update({ results });
                        await archiveDigitalHumanVideo(current, original, video);
                        results = updateResult(results, item.id, { task, video, status: "success", error: undefined });
                    } else {
                        const status = segment.status === "failed" ? "failed" : segment.status === "cancelled" ? "cancelled" : segment.status === "pending" ? "pending" : "running";
                        results = updateResult(results, item.id, { task, status, error: segment.error || undefined });
                    }
                }
                const done = ["completed", "failed", "cancelled"].includes(remote.status);
                await update({ results, status: done ? remote.status === "completed" ? "success" : remote.status as "failed" | "cancelled" : "running",
                    successCount: results.filter((r) => r.status === "success").length, failCount: results.filter((r) => r.status === "failed").length,
                    resumeAvailable: false, ...(done ? { cancelRequested: false, durationMs: Date.now() - log.createdAt } : {}), error: remote.error || undefined });
                if (done) return;
                await new Promise((resolve) => setTimeout(resolve, 2000));
            }
        } catch (error) {
            const attempted = digitalHumanGenerationLogs.get(log.id)?.submissionAttempted;
            await update({ status: attempted ? "interrupted" : "failed", resumeAvailable: Boolean(attempted), error: resultError(error) }).catch(() => undefined);
        }
    });
}

/** 旧任务兼容：仅恢复已有子任务，不能重新生成未登记的镜头。 */
export function runDigitalHumanGeneration(log: DigitalHumanRunLog, effectiveConfig: AiConfig, resume = false) {
    if (log.backgroundJob) return runDigitalHumanBackground(log, effectiveConfig, resume);
    return digitalHumanGenerationLogs.run(log.id, async () => {
        const controller = digitalHumanControllers.get(log.id) || new AbortController();
        digitalHumanControllers.set(log.id, controller);
        const update = async (patch: Partial<DigitalHumanRunLog>) => digitalHumanGenerationLogs.update(log.id, patch);
        const patchItem = async (id: string, patch: Partial<DigitalHumanResult>) => {
            const current = digitalHumanGenerationLogs.get(log.id);
            if (!current) return;
            const results = updateResult(current.results, id, patch);
            await update({ results, successCount: results.filter((item) => item.status === "success").length, failCount: results.filter((item) => item.status === "failed").length });
        };
        try {
            if (!resume) await digitalHumanGenerationLogs.save(log);
            else {
                const resumed = digitalHumanGenerationLogs.get(log.id);
                if (resumed?.cancelRequested) {
                    controller.abort("user-stop");
                } else {
                    await update({ status: "queued", cancelRequested: false, resumeAvailable: false, error: undefined });
                }
            }

            for (const item of digitalHumanGenerationLogs.get(log.id)?.results || []) {
                let current = digitalHumanGenerationLogs.get(log.id)!;
                const segment = current.segments.find((value) => value.id === item.segmentId);
                if (!segment || item.status === "success" || item.status === "failed" || item.status === "cancelled") continue;
                let task = item.task;
                try {
                    if (isUserStop(controller, current)) {
                        if (task) {
                            const seconds = clampSeconds(segment.end - segment.start);
                            const config = homeGenerationConfig(effectiveConfig, { kind: "video", imageModel: "qwen21", videoMode: "reference", frameMode: "first", ratio: current.ratio, resolution: current.resolution, seconds });
                            await cancelVideoGenerationTask(config, task);
                        }
                        throw new DOMException("用户停止了任务", "AbortError");
                    }
                    const seconds = clampSeconds(segment.end - segment.start);
                    const config = homeGenerationConfig(effectiveConfig, { kind: "video", imageModel: "qwen21", videoMode: "reference", frameMode: "first", ratio: current.ratio, resolution: current.resolution, seconds });
                    if (item.video?.url) {
                        await archiveDigitalHumanVideo(current, segment, item.video);
                        await patchItem(item.id, { status: "success", error: undefined });
                        continue;
                    }
                    if (!task && resume) {
                        await patchItem(item.id, { status: "failed", error: "旧记录没有任务 ID；未自动重新提交" });
                        continue;
                    }
                    if (!task) {
                        task = await createVideoGenerationTask(config, promptForSegment(segment, current.ratio, current.resolution), [current.reference], { audios: [current.audio] });
                        // 远端 ID 在这里先写入 IndexedDB，刷新后只查询此 ID。
                        await patchItem(item.id, { task, status: "running", error: undefined });
                        current = digitalHumanGenerationLogs.get(log.id)!;
                        if (isUserStop(controller, current)) {
                            await cancelVideoGenerationTask(config, task);
                            throw new DOMException("用户停止了任务", "AbortError");
                        }
                    } else {
                        await patchItem(item.id, { status: "running", error: undefined });
                    }
                    const result = await waitForVideoGenerationTask(config, task, { signal: controller.signal });
                    const stored = await storeGeneratedVideo(result);
                    // 先保存本地副本；归档失败时仍可从同一 task 继续，不重复采样。
                    await patchItem(item.id, { status: "running", video: stored, error: undefined });
                    await archiveDigitalHumanVideo(digitalHumanGenerationLogs.get(log.id)!, segment, stored);
                    await patchItem(item.id, { status: "success", video: stored, error: undefined });
                } catch (error) {
                    current = digitalHumanGenerationLogs.get(log.id)!;
                    if (isUserStop(controller, current)) throw error;
                    if (isVideoTaskFailed(error)) {
                        await patchItem(item.id, { status: "failed", error: resultError(error) });
                        continue;
                    }
                    if (task) {
                        await patchItem(item.id, { status: "pending", task, error: resultError(error) });
                        await update({ status: "interrupted", resumeAvailable: true, error: resultError(error), durationMs: Date.now() - log.createdAt });
                        return;
                    }
                    await patchItem(item.id, { status: "failed", error: resultError(error) });
                }
            }

            const final = digitalHumanGenerationLogs.get(log.id)!;
            const active = final.results.some((item) => item.status === "pending" || item.status === "running");
            const cancelled = final.results.some((item) => item.status === "cancelled");
            const failed = final.results.some((item) => item.status === "failed");
            await update({ status: active ? "interrupted" : cancelled ? "cancelled" : failed ? "failed" : "success", resumeAvailable: active, error: final.results.find((item) => item.error)?.error, durationMs: Date.now() - log.createdAt });
        } catch (error) {
            const current = digitalHumanGenerationLogs.get(log.id) || log;
            const cancelError = digitalHumanCancelErrors.get(log.id);
            digitalHumanCancelErrors.delete(log.id);
            if (cancelError) {
                await update({ status: "interrupted", resumeAvailable: true, error: cancelError, cancelRequested: false, durationMs: Date.now() - log.createdAt });
            } else if (isUserStop(controller, current)) {
                const results = current.results.map((item) => (item.status === "pending" || item.status === "running" ? { ...item, status: "cancelled" as const, error: i18n.t("digitalHumanWorkshop.cancelled") } : item));
                await update({ status: "cancelled", results, resumeAvailable: false, cancelRequested: false, error: i18n.t("digitalHumanWorkshop.cancelled"), durationMs: Date.now() - log.createdAt });
            } else {
                const detail = resultError(error);
                const resumable = current.results.some((item) => item.task && (item.status === "pending" || item.status === "running"));
                await update({ status: resumable ? "interrupted" : "failed", resumeAvailable: resumable, error: detail, durationMs: Date.now() - log.createdAt }).catch(() => undefined);
            }
        } finally {
            digitalHumanControllers.delete(log.id);
        }
    });
}

export async function stopDigitalHumanGeneration(logId: string) {
    const current = digitalHumanGenerationLogs.get(logId);
    if (!current || !digitalHumanNeedsRecovery(current)) return;
    await digitalHumanGenerationLogs.update(logId, { cancelRequested: true });
    if (current.backgroundJob) {
        try { await cancelDigitalHumanBatch(current.backgroundJob.baseUrl, current.backgroundJob.id); }
        catch (error) { await digitalHumanGenerationLogs.update(logId, { status: "interrupted", resumeAvailable: true, error: `停止未确认：${resultError(error)}` }); }
        return;
    }
    const controller = digitalHumanControllers.get(logId);
    if (controller) {
        controller.abort("user-stop");
        return;
    }
    // 页面刚恢复、轮询尚未登记 controller 时，保留取消意图；恢复流程会读取并取消原 task。
    await digitalHumanGenerationLogs.update(logId, { status: "cancelled", resumeAvailable: false, cancelRequested: false, error: i18n.t("digitalHumanWorkshop.cancelled") });
}

export function digitalHumanLogResults(log: DigitalHumanRunLog) {
    return log.results;
}

type DigitalHumanMediaKind = "audio" | "image";
type DigitalHumanMediaSource = File | Asset;

function digitalHumanMediaError(key: string, defaultValue: string) {
    return new Error(i18n.t(`digitalHumanWorkshop.${key}`, { defaultValue }));
}

function digitalHumanDropSource(transfer: DataTransfer, kind: DigitalHumanMediaKind): DigitalHumanMediaSource {
    const files = Array.from(transfer.files);
    const hasAsset = Array.from(transfer.types).includes(CANVAS_ASSET_MIME);
    if (files.length > 1 || (files.length && hasAsset)) {
        throw digitalHumanMediaError("oneMediaPerDrop", "每个槽位一次只能导入一个素材，请分别拖入；本次未更换任何素材。");
    }
    if (hasAsset) {
        const asset = resolveDraggedAsset(transfer.getData(CANVAS_ASSET_MIME), useAssetStore.getState().assets);
        if (!asset) throw digitalHumanMediaError("missingAsset", "资产不存在或已被删除，请从资产库重新选择。");
        if (asset.kind !== kind) throw digitalHumanMediaError(kind === "audio" ? "audioOnly" : "imageOnly", kind === "audio" ? "请选择音频文件" : "请选择图片文件");
        return asset;
    }
    if (files.length === 1) return files[0];
    throw digitalHumanMediaError("localMediaOnly", "仅支持本地文件或当前资产库中的素材，不支持外部链接。");
}

function digitalHumanPickerSource(payload: InsertAssetPayload, kind: DigitalHumanMediaKind): Asset {
    if (payload.kind !== kind) throw digitalHumanMediaError("mediaKindMismatch", "所选素材类型与槽位不符。");
    const asset = useAssetStore.getState().assets.find((item) => {
        if (item.kind !== kind || (item.kind !== "audio" && item.kind !== "image")) return false;
        if (payload.storageKey) return item.data.storageKey === payload.storageKey;
        const url = payload.kind === "image" ? payload.dataUrl : payload.url;
        return Boolean(url) && !item.data.storageKey && (item.kind === "image" ? item.data.dataUrl : item.data.url) === url;
    });
    if (!asset) throw digitalHumanMediaError("missingAsset", "资产不存在或已被删除，请从资产库重新选择。");
    return asset;
}

function validateDigitalHumanFile(file: Blob, kind: DigitalHumanMediaKind) {
    if (!file.size) throw digitalHumanMediaError("emptyMedia", "文件为空，无法导入，请重新选择。");
    if (!file.type.startsWith(`${kind}/`)) {
        throw digitalHumanMediaError(kind === "audio" ? "audioOnly" : "imageOnly", kind === "audio" ? "请选择音频文件" : "请选择图片文件");
    }
}

async function prepareDigitalHumanMedia(kind: DigitalHumanMediaKind, source: DigitalHumanMediaSource) {
    let stored: { url: string; storageKey?: string; mimeType: string; durationMs?: number };
    let name: string;
    if (source instanceof File) {
        validateDigitalHumanFile(source, kind);
        name = source.name;
        stored = kind === "audio" ? await uploadMediaFile(source, "audio") : await uploadImage(source);
    } else {
        // 只使用当前目录里的记录，不能信任拖拽传来的 URL 或资产对象。
        const asset = useAssetStore.getState().assets.find((item) => item.id === source.id);
        if (!asset) throw digitalHumanMediaError("missingAsset", "资产不存在或已被删除，请从资产库重新选择。");
        if (asset.kind !== kind || (asset.kind !== "audio" && asset.kind !== "image")) throw digitalHumanMediaError("mediaKindMismatch", "所选素材类型与槽位不符。");
        name = asset.title;
        const storageKey = asset.data.storageKey;
        let mimeType = asset.data.mimeType;
        if (storageKey) {
            const blob = await (kind === "audio" ? getMediaBlob(storageKey) : getImageBlob(storageKey));
            if (!blob) throw digitalHumanMediaError("missingMedia", "素材文件已丢失，请重新上传。");
            validateDigitalHumanFile(blob, kind);
            mimeType = blob.type;
        } else {
            if (asset.data.bytes === 0) throw digitalHumanMediaError("emptyMedia", "文件为空，无法导入，请重新选择。");
            if (mimeType && !mimeType.startsWith(`${kind}/`)) throw digitalHumanMediaError("mediaKindMismatch", "所选素材类型与槽位不符。");
        }
        const originalUrl = asset.kind === "image" ? asset.data.dataUrl : asset.data.url;
        const url = kind === "audio" ? await resolveMediaUrl(storageKey, storageKey ? "" : originalUrl) : await resolveImageUrl(storageKey, storageKey ? "" : originalUrl);
        if (!url) throw digitalHumanMediaError("missingMedia", "素材文件已丢失，请重新上传。");
        if (!/^(blob:|https?:\/\/)/i.test(url) && !url.startsWith(`data:${kind}/`)) throw digitalHumanMediaError("invalidMediaUrl", "素材地址无效，请重新上传。");
        stored = { url, storageKey, mimeType: mimeType || `${kind}/*`, ...(kind === "audio" ? await readAudioMeta(url) : {}) };
    }
    if (kind === "audio") {
        if (!stored.durationMs || !Number.isFinite(stored.durationMs) || stored.durationMs <= 0) {
            throw digitalHumanMediaError("audioMetadataFailed", "无法读取此音频的时长，可能文件已损坏或格式不支持；本次未更换素材，请重新选择。");
        }
        const audio: ReferenceAudio = { id: uid("audio"), name, type: stored.mimeType, url: stored.url, storageKey: stored.storageKey, durationMs: stored.durationMs };
        return { kind: "audio" as const, audio, duration: Math.max(1, Math.round(stored.durationMs / 1000)) };
    }
    const reference: ReferenceImage = { id: uid("image"), name, type: stored.mimeType, dataUrl: stored.url, url: stored.url, storageKey: stored.storageKey };
    return { kind: "image" as const, reference };
}

export default function DigitalHumanPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const effectiveConfig = useEffectiveConfig();
    const [audio, setAudio] = useState<ReferenceAudio | null>(null);
    const [audioDuration, setAudioDuration] = useState(30);
    const [segmentSeconds, setSegmentSeconds] = useState(DEFAULT_SEGMENT_SECONDS);
    const [resolution, setResolution] = useState<DigitalHumanResolution>(720);
    const [ratio, setRatio] = useState<DigitalHumanRatio>("9:16");
    const [reference, setReference] = useState<ReferenceImage | null>(null);
    const [segments, setSegments] = useState<DigitalHumanSegment[]>([]);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [results, setResults] = useState<DigitalHumanResult[]>([]);
    const [activeLogId, setActiveLogId] = useState<string | null>(null);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [historyQuery, setHistoryQuery] = useState("");
    const [showResults, setShowResults] = useState(true);
    const [editorHasNewAudio, setEditorHasNewAudio] = useState(false);
    const [assetPickerKind, setAssetPickerKind] = useState<DigitalHumanMediaKind | null>(null);
    const [audioPreviewOpen, setAudioPreviewOpen] = useState(false);
    const [imagePreviewOpen, setImagePreviewOpen] = useState(false);
    const [dragOver, setDragOver] = useState<DigitalHumanMediaKind | null>(null);
    const [importing, setImporting] = useState({ audio: false, image: false });
    const inlineAudio = useRef<HTMLAudioElement>(null);
    const previewAudio = useRef<HTMLAudioElement>(null);
    const mediaImports = useRef({ mounted: true, audio: 0, image: 0 });
    const hydratedEditor = useRef(false);
    const { logs, ready: logsReady } = useSyncExternalStore(digitalHumanGenerationLogs.subscribe, digitalHumanGenerationLogs.getSnapshot);
    const activeLog = logs.find((log) => log.id === activeLogId);
    const pendingLog = logs.find(digitalHumanNeedsRecovery);
    const generating = Boolean(pendingLog);
    const displayedResults = editorHasNewAudio ? results : activeLog?.results || results;

    useEffect(() => {
        const requests = mediaImports.current;
        requests.mounted = true;
        return () => {
            requests.mounted = false;
            requests.audio += 1;
            requests.image += 1;
            inlineAudio.current?.pause();
            previewAudio.current?.pause();
        };
    }, []);

    const closeAudioPreview = () => {
        previewAudio.current?.pause();
        setAudioPreviewOpen(false);
    };

    const invalidateMediaImports = () => {
        mediaImports.current.audio += 1;
        mediaImports.current.image += 1;
        setImporting({ audio: false, image: false });
        setDragOver(null);
        setAssetPickerKind(null);
        inlineAudio.current?.pause();
        closeAudioPreview();
        setImagePreviewOpen(false);
    };

    const conflicts = useMemo(() => cameraConflictsOf(segments, t), [segments, t]);
    const selectedCount = segments.filter((segment) => selected.has(segment.id)).length;
    const totalSeconds = segments.reduce((sum, segment) => sum + Math.max(0, segment.end - segment.start), 0);
    const selectedSeconds = segments.reduce((sum, segment) => sum + (selected.has(segment.id) ? Math.max(0, segment.end - segment.start) : 0), 0);
    const filteredHistory = useMemo(() => {
        const query = historyQuery.trim().toLocaleLowerCase();
        if (!query) return logs;
        return logs.filter((log) => {
            const searchable = [log.title, log.id, log.ratio, `${log.resolution}p`, log.status, ...log.results.map((item) => item.error || "")].join(" ").toLocaleLowerCase();
            return searchable.includes(query);
        });
    }, [historyQuery, logs]);

    const loadHistoryLog = (log: DigitalHumanRunLog) => {
        invalidateMediaImports();
        setEditorHasNewAudio(false);
        setActiveLogId(log.id);
        setAudio(log.audio);
        setReference(log.reference);
        setAudioDuration(log.audioDuration);
        setSegmentSeconds(log.segmentSeconds);
        setResolution(log.resolution);
        setRatio(log.ratio);
        setSegments(log.segments);
        setSelected(new Set(log.selectedSegmentIds));
        setResults(log.results);
        hydratedEditor.current = true;
        setHistoryOpen(false);
    };

    const promptForResult = (log: DigitalHumanRunLog, result: DigitalHumanResult) => {
        const segment = log.segments.find((item) => item.id === result.segmentId);
        return segment ? promptForSegment(segment, log.ratio, log.resolution) : "";
    };

    useEffect(() => {
        void digitalHumanGenerationLogs
            .load()
            .then(async () => {
                const loaded = digitalHumanGenerationLogs.getSnapshot().logs;
                const restoring = initialDigitalHumanLog(loaded);
                for (const log of loaded) {
                    if (log.backgroundJob) {
                        if (digitalHumanNeedsRecovery(log)) void runDigitalHumanGeneration(log, effectiveConfig, true);
                        continue;
                    }
                    const hasRemoteTask = log.results.some((item) => item.task && (item.status === "pending" || item.status === "running"));
                    const noSavedTaskYet = !hasRemoteTask && log.results.some((item) => (item.status === "pending" || item.status === "running") && !item.video);
                    if (generationIsActive(log) && noSavedTaskYet) {
                        const error = "页面刷新时尚未保存远端任务 ID，未自动重新提交。";
                        await digitalHumanGenerationLogs.update(log.id, {
                            status: "interrupted",
                            resumeAvailable: false,
                            error,
                            results: log.results.map((item) => (item.status === "pending" || item.status === "running" ? { ...item, status: "failed", error } : item)),
                        });
                        continue;
                    }
                    if (generationIsActive(log) || log.results.some((item) => item.video && item.status === "running")) void runDigitalHumanGeneration(log, effectiveConfig, true);
                }
                const latest = digitalHumanGenerationLogs.getSnapshot().logs;
                const selectedLog = restoring && latest.find((log) => log.id === restoring.id);
                if (selectedLog && mediaImports.current.mounted) {
                    if (!hydratedEditor.current) {
                        setActiveLogId(selectedLog.id);
                        hydratedEditor.current = true;
                        setAudio(selectedLog.audio);
                        setReference(selectedLog.reference);
                        setAudioDuration(selectedLog.audioDuration);
                        setSegmentSeconds(selectedLog.segmentSeconds);
                        setResolution(selectedLog.resolution);
                        setRatio(selectedLog.ratio);
                        setSegments(selectedLog.segments);
                        setSelected(new Set(selectedLog.selectedSegmentIds));
                    }
                }
            })
            .catch(() => undefined);
    }, []);

    // 切页不终止模块级订阅，更不能取消后台分镜批次。

    useEffect(() => {
        if (!activeLog) return;
        if (!editorHasNewAudio) setResults(digitalHumanLogResults(activeLog));
        if (!hydratedEditor.current && activeLog.audio && activeLog.reference) {
            hydratedEditor.current = true;
            setAudio(activeLog.audio);
            setReference(activeLog.reference);
            setAudioDuration(activeLog.audioDuration);
            setSegmentSeconds(activeLog.segmentSeconds);
            setResolution(activeLog.resolution);
            setRatio(activeLog.ratio);
            setSegments(activeLog.segments);
            setSelected(new Set(activeLog.selectedSegmentIds));
        }
    }, [activeLog, editorHasNewAudio]);

    const importMedia = async (kind: DigitalHumanMediaKind, source: DigitalHumanMediaSource) => {
        const requests = mediaImports.current;
        const request = ++requests[kind];
        const isCurrent = () => requests.mounted && requests[kind] === request;
        // 用户已开始编辑，晚到的日志 hydration 不能覆盖新素材或另一槽位。
        hydratedEditor.current = true;
        setImporting((value) => ({ ...value, [kind]: true }));
        try {
            const next = await prepareDigitalHumanMedia(kind, source);
            if (!isCurrent()) return;
            if (next.kind === "audio") {
                inlineAudio.current?.pause();
                closeAudioPreview();
                setAudio(next.audio);
                setAudioDuration(next.duration);
                setEditorHasNewAudio(true);
                setSegments([]);
                setSelected(new Set());
                setResults([]);
            } else {
                setImagePreviewOpen(false);
                setReference(next.reference);
                setSegments((items) => items.map((segment, index) => (index === 0 ? { ...segment, reference: next.reference.url || next.reference.dataUrl } : segment)));
            }
        } catch (error) {
            if (isCurrent()) message.error(error instanceof Error ? error.message : t("digitalHumanWorkshop.uploadFailed"));
        } finally {
            if (isCurrent()) setImporting((value) => ({ ...value, [kind]: false }));
        }
    };

    const readAudio: UploadProps["beforeUpload"] = async (file) => {
        await importMedia("audio", file);
        return Upload.LIST_IGNORE;
    };

    const readReference: UploadProps["beforeUpload"] = async (file) => {
        await importMedia("image", file);
        return Upload.LIST_IGNORE;
    };

    const dropMedia = (kind: DigitalHumanMediaKind, event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        event.stopPropagation();
        setDragOver(null);
        try {
            void importMedia(kind, digitalHumanDropSource(event.dataTransfer, kind));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("digitalHumanWorkshop.uploadFailed"));
        }
    };

    const mediaDropProps = (kind: DigitalHumanMediaKind) => ({
        onDragEnter: (event: DragEvent<HTMLDivElement>) => {
            event.preventDefault();
            event.stopPropagation();
            if (Array.from(event.dataTransfer.types).some((type) => type === "Files" || type === CANVAS_ASSET_MIME)) setDragOver(kind);
        },
        onDragOver: (event: DragEvent<HTMLDivElement>) => {
            event.preventDefault();
            event.stopPropagation();
            const supported = Array.from(event.dataTransfer.types).some((type) => type === "Files" || type === CANVAS_ASSET_MIME);
            event.dataTransfer.dropEffect = supported ? "copy" : "none";
            if (supported) setDragOver(kind);
        },
        onDragLeave: (event: DragEvent<HTMLDivElement>) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver((value) => (value === kind ? null : value));
        },
        onDropCapture: (event: DragEvent<HTMLDivElement>) => dropMedia(kind, event),
    });

    const insertAsset = (payload: InsertAssetPayload) => {
        const kind = assetPickerKind;
        if (!kind) return;
        setAssetPickerKind(null);
        try {
            void importMedia(kind, digitalHumanPickerSource(payload, kind));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("digitalHumanWorkshop.uploadFailed"));
        }
    };

    const removeReference = () => {
        mediaImports.current.image += 1;
        hydratedEditor.current = true;
        setImporting((value) => ({ ...value, image: false }));
        setImagePreviewOpen(false);
        setReference(null);
        setSegments((items) => items.map((segment, index) => (index === 0 ? { ...segment, reference: "" } : segment)));
    };

    const splitAudio = () => {
        if (!audio) {
            message.warning(t("digitalHumanWorkshop.needAudio"));
            return;
        }
        const per = Math.max(1, Math.min(60, Math.round(segmentSeconds || DEFAULT_SEGMENT_SECONDS)));
        const count = Math.max(1, Math.ceil(audioDuration / per));
        const next = Array.from({ length: count }, (_, index): DigitalHumanSegment => {
            const start = index * per;
            return { id: uid("segment"), start, end: Math.min(audioDuration, start + per), text: "", camera: CAMERA_MOVES[1 + (index % (CAMERA_MOVES.length - 1))], reference: index === 0 ? reference?.url || "" : "" };
        });
        setSegments(next);
        setSelected(new Set(next.map((segment) => segment.id)));
        setResults([]);
    };

    const patchSegment = (id: string, patch: Partial<DigitalHumanSegment>) => {
        setSegments((items) => items.map((segment) => (segment.id === id ? { ...segment, ...patch } : segment)));
    };

    const generate = async () => {
        const picked = segments.filter((segment) => selected.has(segment.id));
        if (!audio) return void message.warning(t("digitalHumanWorkshop.needAudio"));
        if (!reference) return void message.warning(t("digitalHumanWorkshop.needReference"));
        if (!picked.length) return void message.warning(t("digitalHumanWorkshop.needSegments"));
        if (conflicts.size) return void message.error(t("digitalHumanWorkshop.cameraBlocked"));
        if (!logsReady || digitalHumanGenerationLogs.getSnapshot().logs.some(digitalHumanNeedsRecovery)) return;
        const generationId = uid("digital-human");
        const batchId = `dh_${nanoid()}`;
        const log: DigitalHumanRunLog = {
            id: generationId,
            createdAt: Date.now(),
            status: "queued",
            title: "数字人",
            backgroundJob: { id: batchId, baseUrl: LOCAL_GATEWAY_BASE_URL },
            audio,
            reference,
            audioDuration,
            segmentSeconds,
            resolution,
            ratio,
            segments,
            selectedSegmentIds: picked.map((segment) => segment.id),
            results: picked.map((segment, index) => ({ id: `${generationId}:${segment.id}`, segmentId: segment.id, status: "pending", task: { id: `video_${batchId}_${index}`, provider: "openai", model: HOME_VIDEO_WORKFLOW } })),
            successCount: 0,
            failCount: 0,
        };
        setEditorHasNewAudio(false);
        setActiveLogId(generationId);
        setResults(log.results);
        await runDigitalHumanGeneration(log, effectiveConfig);
        const final = digitalHumanGenerationLogs.get(generationId);
        if (!final) return;
        if (final.successCount > 0 && final.failCount === 0) message.success(t("digitalHumanWorkshop.generatedToAssets"));
        else if (final.successCount > 0) message.warning(t("digitalHumanWorkshop.generatedPartial", { success: final.successCount, failed: final.failCount }));
        else if (final.status === "cancelled") message.info(t("digitalHumanWorkshop.cancelled"));
        else if (final.status === "interrupted") message.warning(t("digitalHumanWorkshop.interrupted"));
        else message.error(t("digitalHumanWorkshop.generatedFailed"));
    };

    return (
        <div className="flex h-full min-h-0 flex-col overflow-hidden app-page">
            <header className="shrink-0 border-b border-border bg-card px-4 py-2" data-fixed-title>
                <div className="mx-auto flex max-w-[1800px] items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-3">
                        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                            <Mic2 className="size-5" />
                        </div>
                        <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                                <h1 className="app-page-title">{t("digitalHumanWorkshop.title")}</h1>
                                <Tag color="blue">{t("digitalHumanWorkshop.hyperflow")}</Tag>
                            </div>
                        </div>
                    </div>
                    <div className="app-header-actions">
                        {generating ? <Button danger icon={<Square className="size-4" />} onClick={() => pendingLog && void stopDigitalHumanGeneration(pendingLog.id).then(() => runDigitalHumanGeneration(digitalHumanGenerationLogs.get(pendingLog.id)!, effectiveConfig, true))}>{t("digitalHumanWorkshop.cancel")}</Button> : null}
                        <Button data-execute-action type="primary" icon={generating ? <LoaderCircle className="size-4 animate-spin" /> : <Sparkles className="size-4" />} loading={generating} disabled={generating || importing.audio || importing.image || !segments.length || !selectedCount || Boolean(conflicts.size)} onClick={() => void generate()}>{t("digitalHumanWorkshop.generate")}</Button>
                        <div className="hidden items-center gap-1.5 text-xs text-stone-500 md:flex">
                            <CheckCircle2 className="size-3.5 text-emerald-500" />
                            {t("digitalHumanWorkshop.workflowReady")}
                        </div>
                        <Button size="small" icon={<History className="size-4" />} onClick={() => setHistoryOpen(true)}>
                            {t("digitalHumanWorkshop.history")}
                        </Button>
                    </div>
                </div>
            </header>
            <main className="mx-auto grid min-h-0 w-full max-w-[1800px] flex-1 grid-cols-1 grid-rows-2 gap-3 overflow-hidden p-3 lg:grid-cols-[minmax(360px,0.8fr)_minmax(0,1.2fr)] lg:grid-rows-1">
                <section className="app-panel app-workbench-panel">
                    <div className="app-panel-heading" data-fixed-title>
                        <div>
                            <h2 className="app-section-title">{t("digitalHumanWorkshop.sourceTitle")}</h2>
                        </div>
                        <div className="app-header-actions">
                            <Tag icon={<Film className="size-3" />} color="purple">{ratio} · {resolution}p</Tag>
                            <Button data-execute-action size="small" icon={<Sparkles className="size-3.5" />} onClick={splitAudio} disabled={!audio || importing.audio}>{t("digitalHumanWorkshop.split")}</Button>
                        </div>
                    </div>
                    <div className="app-scroll-body thin-scrollbar space-y-3" data-scroll-body>
                        <div
                            {...mediaDropProps("audio")}
                            aria-busy={importing.audio}
                            className={`rounded-lg border p-3 transition-colors ${dragOver === "audio" ? "border-violet-500 bg-violet-50 ring-2 ring-violet-400/30 dark:bg-violet-950/30" : "border-stone-200 dark:border-stone-800"}`}
                        >
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium">{t("digitalHumanWorkshop.audio")}</span>
                                <div className="flex items-center gap-2">
                                    <Button size="small" icon={<FolderOpen className="size-3.5" />} onClick={() => setAssetPickerKind("audio")}>
                                        {t("digitalHumanWorkshop.chooseFromAssets", { defaultValue: "从资产库选择" })}
                                    </Button>
                                    <Upload beforeUpload={readAudio} showUploadList={false} accept="audio/*">
                                        <Button size="small" loading={importing.audio} icon={<AudioLines className="size-3.5" />}>
                                            {t("digitalHumanWorkshop.chooseAudio")}
                                        </Button>
                                    </Upload>
                                </div>
                            </div>
                            <p className="mb-2 text-xs text-stone-500 dark:text-stone-400">{t("digitalHumanWorkshop.dropOneAudio", { defaultValue: "拖入本地音频或资产库音频，每次一个" })}</p>
                            {audio ? (
                                <div className="rounded-md bg-stone-50 p-2 text-sm dark:bg-stone-900">
                                    <div className="flex items-center gap-2">
                                        <div className="min-w-0 flex-1 truncate font-medium">{audio.name}</div>
                                        <Button
                                            size="small"
                                            type="text"
                                            icon={<Maximize2 className="size-3.5" />}
                                            disabled={!audio.url}
                                            onClick={() => {
                                                inlineAudio.current?.pause();
                                                setAudioPreviewOpen(true);
                                            }}
                                        >
                                            {t("digitalHumanWorkshop.previewAudio", { defaultValue: "播放预览" })}
                                        </Button>
                                    </div>
                                    <div className="mt-1 text-xs text-stone-500">{audioDuration}s</div>
                                    <audio
                                        ref={inlineAudio}
                                        controls
                                        preload="metadata"
                                        src={audio.url || undefined}
                                        className="mt-2 w-full"
                                        onPlay={() => previewAudio.current?.pause()}
                                        onError={() => message.error(t("digitalHumanWorkshop.audioUnavailable", { defaultValue: "音频无法播放，素材可能已丢失或格式不支持，请重新上传。" }))}
                                    />
                                </div>
                            ) : (
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("digitalHumanWorkshop.noAudio")} />
                            )}
                        </div>
                        <div
                            {...mediaDropProps("image")}
                            aria-busy={importing.image}
                            className={`rounded-lg border p-3 transition-colors ${dragOver === "image" ? "border-violet-500 bg-violet-50 ring-2 ring-violet-400/30 dark:bg-violet-950/30" : "border-stone-200 dark:border-stone-800"}`}
                        >
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium">{t("digitalHumanWorkshop.reference")}</span>
                                <div className="flex items-center gap-2">
                                    <Button size="small" icon={<FolderOpen className="size-3.5" />} onClick={() => setAssetPickerKind("image")}>
                                        {t("digitalHumanWorkshop.chooseFromAssets", { defaultValue: "从资产库选择" })}
                                    </Button>
                                    <Upload beforeUpload={readReference} showUploadList={false} accept="image/*">
                                        <Button size="small" loading={importing.image} icon={<ImagePlus className="size-3.5" />}>
                                            {t("digitalHumanWorkshop.chooseReference")}
                                        </Button>
                                    </Upload>
                                </div>
                            </div>
                            <p className="mb-2 text-xs text-stone-500 dark:text-stone-400">{t("digitalHumanWorkshop.dropOneImage", { defaultValue: "拖入本地图片或资产库图片，每次一张；点击图片可放大" })}</p>
                            {reference ? (
                                <div className="relative overflow-hidden rounded-md border border-stone-200 dark:border-stone-800">
                                    <div className="relative bg-stone-100 dark:bg-stone-900">
                                        <Image
                                            src={reference.url || reference.dataUrl}
                                            alt={reference.name}
                                            className="max-h-52 w-full object-contain"
                                            styles={{ root: { width: "100%" }, image: { maxHeight: 208, objectFit: "contain" } }}
                                            preview={{ src: reference.url || reference.dataUrl, open: imagePreviewOpen, onOpenChange: setImagePreviewOpen }}
                                            onError={() => message.error(t("digitalHumanWorkshop.imageUnavailable", { defaultValue: "图片无法读取，素材可能已丢失，请重新上传。" }))}
                                        />
                                        <button
                                            type="button"
                                            className="absolute inset-0 cursor-zoom-in focus-visible:outline-2 focus-visible:outline-violet-500"
                                            aria-label={t("digitalHumanWorkshop.previewReference", { defaultValue: "放大查看参考图" })}
                                            onClick={() => setImagePreviewOpen(true)}
                                        />
                                    </div>
                                    <button type="button" aria-label={t("digitalHumanWorkshop.removeReference")} className="absolute right-2 top-2 rounded bg-black/60 p-1 text-white" onClick={removeReference}>
                                        <Trash2 className="size-3.5" />
                                    </button>
                                    <div className="truncate px-2 py-1 text-xs text-stone-500">{reference.name}</div>
                                </div>
                            ) : (
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("digitalHumanWorkshop.noReference")} />
                            )}
                        </div>
                        <div className="flex flex-wrap items-end gap-3 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                            <label className="flex flex-col gap-1 text-sm">
                                <span>{t("digitalHumanWorkshop.duration")}</span>
                                <InputNumber min={1} max={3600} value={audioDuration} onChange={(value) => setAudioDuration(Number(value) || 30)} addonAfter="s" />
                            </label>
                            <label className="flex flex-col gap-1 text-sm">
                                <span>{t("digitalHumanWorkshop.perSegment")}</span>
                                <InputNumber min={1} max={60} value={segmentSeconds} onChange={(value) => setSegmentSeconds(Number(value) || DEFAULT_SEGMENT_SECONDS)} addonAfter="s" />
                            </label>
                            <label className="flex flex-col gap-1 text-sm">
                                <span>{t("digitalHumanWorkshop.resolution")}</span>
                                <Select value={resolution} options={DIGITAL_HUMAN_RESOLUTIONS.map((value) => ({ value, label: `${value}p` }))} onChange={(value) => setResolution(value as DigitalHumanResolution)} />
                            </label>
                            <label className="flex flex-col gap-1 text-sm">
                                <span>{t("digitalHumanWorkshop.aspectRatio")}</span>
                                <Select value={ratio} options={DIGITAL_HUMAN_RATIOS.map((value) => ({ value, label: value }))} onChange={(value) => setRatio(value as DigitalHumanRatio)} />
                            </label>
                            <span className="ml-auto text-xs text-stone-500">
                                {t("digitalHumanWorkshop.outputSize", { size: homeOutputSize({ kind: "video", imageModel: "qwen21", videoMode: "reference", frameMode: "first", ratio, resolution, seconds: 5 }) })} ·{" "}
                                {t("digitalHumanWorkshop.summary", { count: segments.length, seconds: totalSeconds })}
                            </span>
                        </div>
                        <div className="flex flex-wrap gap-2 text-xs text-stone-500">
                            <Tag color="blue">{t("digitalHumanWorkshop.closeUpRule")}</Tag>
                            <Tag color={conflicts.size ? "red" : "default"}>{t("digitalHumanWorkshop.cameraRule", { count: CAMERA_REPEAT_WINDOW })}</Tag>
                            {conflicts.size ? <span className="text-red-500">{t("digitalHumanWorkshop.conflictCount", { count: conflicts.size })}</span> : null}
                        </div>
                    </div>
                </section>
                <section className="flex min-h-0 flex-col app-panel">
                    <div className="app-panel-heading mb-3" data-fixed-title>
                        <div>
                            <h2 className="app-section-title">{t("digitalHumanWorkshop.shots")}</h2>
                            <p className="mt-0.5 text-xs text-stone-500">{t("digitalHumanWorkshop.shotsHint")}</p>
                        </div>
                        <div className="flex items-center gap-2 text-xs">
                            <Tag color="blue">{t("digitalHumanWorkshop.selected", { count: selectedCount })}</Tag>
                            <span className="text-stone-500">{t("digitalHumanWorkshop.selectedDuration", { seconds: selectedSeconds })}</span>
                        </div>
                    </div>
                    <div className="app-scroll-body thin-scrollbar" data-scroll-body>
                    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-stone-500">
                        <Tag color="blue">{t("digitalHumanWorkshop.closeUpRule")}</Tag>
                        <Tag color={conflicts.size ? "red" : "default"}>{t("digitalHumanWorkshop.cameraRule", { count: CAMERA_REPEAT_WINDOW })}</Tag>
                        {conflicts.size ? (
                            <span className="text-red-500">{t("digitalHumanWorkshop.conflictCount", { count: conflicts.size })}</span>
                        ) : (
                            <span className="flex items-center gap-1 text-emerald-600">
                                <Check className="size-3.5" />
                                {t("digitalHumanWorkshop.rulesPassed")}
                            </span>
                        )}
                    </div>
                    <div className="thin-scrollbar min-h-0 flex-1 overflow-auto rounded-lg border border-stone-200 dark:border-stone-800">
                        {!segments.length ? (
                            <div className="flex h-full min-h-64 items-center justify-center">
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("digitalHumanWorkshop.noSegments")} />
                            </div>
                        ) : (
                            <table className="w-full border-collapse text-xs">
                                <thead className="sticky top-0 z-10 bg-card">
                                    <tr className="border-b border-stone-200 text-left text-stone-500 dark:border-stone-800">
                                        <th className="w-8 p-2" />
                                        <th className="w-12 p-2">#</th>
                                        <th className="w-28 p-2">{t("digitalHumanWorkshop.range")}</th>
                                        <th className="p-2">{t("digitalHumanWorkshop.dialogue")}</th>
                                        <th className="w-32 p-2">{t("digitalHumanWorkshop.camera")}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {segments.map((segment, index) => {
                                        const conflict = conflicts.get(segment.id);
                                        return (
                                            <tr key={segment.id} className="align-top border-b border-stone-100 dark:border-stone-900">
                                                <td className="p-2">
                                                    <input
                                                        type="checkbox"
                                                        checked={selected.has(segment.id)}
                                                        onChange={(event) =>
                                                            setSelected((items) => {
                                                                const next = new Set(items);
                                                                event.target.checked ? next.add(segment.id) : next.delete(segment.id);
                                                                return next;
                                                            })
                                                        }
                                                    />
                                                </td>
                                                <td className="p-2">{index + 1}</td>
                                                <td className="p-2 text-stone-500">
                                                    {segment.start.toFixed(1)}–{segment.end.toFixed(1)}s
                                                </td>
                                                <td className="p-2">
                                                    <Input size="small" value={segment.text} placeholder={t("digitalHumanWorkshop.dialoguePlaceholder")} onChange={(event) => patchSegment(segment.id, { text: event.target.value })} />
                                                </td>
                                                <td className="p-2">
                                                    <Select
                                                        size="small"
                                                        className="w-full"
                                                        status={conflict ? "error" : undefined}
                                                        value={segment.camera}
                                                        options={CAMERA_MOVES.map((move) => ({ value: move, label: move }))}
                                                        onChange={(value) => patchSegment(segment.id, { camera: value as CameraMove })}
                                                    />
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-stone-200 pt-3 dark:border-stone-800">
                        <span className="flex items-center gap-1.5 text-xs text-stone-500">
                            <Clock3 className="size-3.5" />
                            {t("digitalHumanWorkshop.summary", { count: segments.length, seconds: totalSeconds })}
                        </span>
                        <span className="text-xs text-stone-400">{activeLog ? t("digitalHumanWorkshop.runId", { id: activeLog.id }) : t("digitalHumanWorkshop.runHint")}</span>
                        <div className="flex-1" />
                    </div>
                    {activeLog?.error ? <div role="status" className="mt-2 text-sm text-amber-700 dark:text-amber-300">{activeLog.error}</div> : null}
                    {activeLog?.resumeAvailable ? <Button onClick={() => void runDigitalHumanGeneration(activeLog, effectiveConfig, true)}>继续查询原任务</Button> : null}
                    <p className="mt-2 text-xs text-stone-500">后台执行全部已提交分镜；刷新只续查。空闲刷新显示空白，历史记录仍可查看。</p>
                    {displayedResults.length ? (
                        <div className="mt-4 border-t border-stone-200 pt-3 dark:border-stone-800">
                            <div className="mb-3 flex items-center justify-between">
                                <h3 className="font-medium">{t("digitalHumanWorkshop.results")}</h3>
                                <Button type="text" size="small" onClick={() => setShowResults((value) => !value)}>
                                    {showResults ? t("digitalHumanWorkshop.collapseResults") : t("digitalHumanWorkshop.expandResults")}
                                </Button>
                            </div>
                            {showResults ? (
                                <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                                    {displayedResults.map((result, index) => {
                                        const segment = activeLog?.segments.find((item) => item.id === result.segmentId);
                                        const prompt = activeLog ? promptForResult(activeLog, result) : "";
                                        return (
                                            <div key={result.id} className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                                                <div className="mb-2 flex items-center justify-between gap-2 text-sm">
                                                    <span>{t("digitalHumanWorkshop.resultN", { n: index + 1 })}</span>
                                                    <Tag color={result.status === "success" ? "green" : result.status === "failed" || result.status === "cancelled" ? "red" : "blue"}>{t(`digitalHumanWorkshop.status.${result.status}`)}</Tag>
                                                </div>
                                                {result.video?.url ? (
                                                    <video controls src={result.video.url} className="aspect-video w-full rounded bg-black object-contain" />
                                                ) : result.error ? (
                                                    <div className="min-h-24 rounded bg-red-50 p-2 text-sm text-red-500 dark:bg-red-950/30">{result.error}</div>
                                                ) : (
                                                    <div className="flex min-h-24 items-center gap-2 text-sm text-stone-500">
                                                        <LoaderCircle className="size-4 animate-spin" />
                                                        {t("digitalHumanWorkshop.generating")}
                                                    </div>
                                                )}
                                                {segment ? (
                                                    <details className="mt-2 text-xs">
                                                        <summary className="cursor-pointer text-stone-500">{t("digitalHumanWorkshop.viewPrompt")}</summary>
                                                        <pre className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap rounded bg-stone-50 p-2 font-sans text-stone-600 dark:bg-stone-900 dark:text-stone-300">{prompt}</pre>
                                                    </details>
                                                ) : null}
                                                {result.status === "success" ? (
                                                    <div className="mt-2 flex items-center gap-1 text-xs text-green-600">
                                                        <CheckCircle2 className="size-3.5" />
                                                        {t("digitalHumanWorkshop.savedToAssets")}
                                                    </div>
                                                ) : null}
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                    </div>
                </section>
            </main>
            {assetPickerKind ? <AssetPickerModal key={assetPickerKind} open kinds={[assetPickerKind]} onInsert={insertAsset} onClose={() => setAssetPickerKind(null)} /> : null}
            <Modal title={t("digitalHumanWorkshop.previewAudio", { defaultValue: "播放预览" })} open={audioPreviewOpen} onCancel={closeAudioPreview} afterClose={() => previewAudio.current?.pause()} footer={null} width={720} destroyOnHidden>
                <div className="space-y-4 py-5">
                    <AudioLines className="mx-auto size-12 text-violet-500" />
                    <div className="break-words text-center font-medium">{audio?.name}</div>
                    <audio
                        ref={previewAudio}
                        controls
                        preload="metadata"
                        src={audio?.url || undefined}
                        className="w-full"
                        onPlay={() => inlineAudio.current?.pause()}
                        onError={() => message.error(t("digitalHumanWorkshop.audioUnavailable", { defaultValue: "音频无法播放，素材可能已丢失或格式不支持，请重新上传。" }))}
                    />
                </div>
            </Modal>
            <Drawer
                title={t("digitalHumanWorkshop.history")}
                open={historyOpen}
                onClose={() => {
                    setHistoryOpen(false);
                    setHistoryQuery("");
                }}
                width={Math.min(640, typeof window === "undefined" ? 640 : window.innerWidth - 24)}
            >
                <div className="mb-3 rounded-lg bg-stone-50 p-2 dark:bg-stone-900">
                    <Input allowClear prefix={<Search className="size-4 text-stone-400" />} placeholder={t("digitalHumanWorkshop.searchHistory")} value={historyQuery} onChange={(event) => setHistoryQuery(event.target.value)} />
                </div>
                {!filteredHistory.length ? (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={historyQuery ? t("digitalHumanWorkshop.noMatchingHistory") : t("digitalHumanWorkshop.noHistory")} />
                ) : (
                    <div className="space-y-3">
                        {filteredHistory.map((log) => (
                            <div key={log.id} className="rounded-xl border border-stone-200 p-3 dark:border-stone-800">
                                <div className="flex items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <div className="truncate font-medium">{log.title}</div>
                                            <Tag color={log.status === "success" ? "green" : log.status === "failed" ? "red" : log.status === "cancelled" ? "default" : "blue"}>
                                                {t(`digitalHumanWorkshop.runStatus.${log.status}`, { defaultValue: t(`digitalHumanWorkshop.status.${log.status}`, { defaultValue: log.status }) })}
                                            </Tag>
                                        </div>
                                        <div className="mt-1 text-xs text-stone-500">
                                            {new Date(log.createdAt).toLocaleString()} · {log.ratio} · {log.resolution}p · {outputSizeForLog(log)}
                                        </div>
                                    </div>
                                    <Button size="small" onClick={() => loadHistoryLog(log)}>
                                        {t("digitalHumanWorkshop.viewHistory")}
                                    </Button>
                                </div>
                                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-stone-500">
                                    <span>{t("digitalHumanWorkshop.historySummary", { success: log.successCount, failed: log.failCount, count: log.results.length })}</span>
                                    <span>{t("digitalHumanWorkshop.historyDuration", { seconds: log.audioDuration })}</span>
                                </div>
                                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                                    {log.results.map((result, index) => {
                                        const prompt = promptForResult(log, result);
                                        return (
                                            <div key={result.id} className="rounded-lg bg-stone-50 p-2 dark:bg-stone-900">
                                                <div className="flex items-center justify-between gap-2 text-xs">
                                                    <span>{t("digitalHumanWorkshop.resultN", { n: index + 1 })}</span>
                                                    <Tag color={result.status === "success" ? "green" : result.status === "failed" || result.status === "cancelled" ? "red" : "blue"}>{t(`digitalHumanWorkshop.status.${result.status}`)}</Tag>
                                                </div>
                                                {result.video?.url ? (
                                                    <video controls src={result.video.url} className="mt-2 aspect-video w-full rounded bg-black object-contain" />
                                                ) : result.error ? (
                                                    <div className="mt-2 break-words text-xs text-red-500">{result.error}</div>
                                                ) : null}
                                                <details className="mt-1 text-xs">
                                                    <summary className="cursor-pointer text-stone-500">{t("digitalHumanWorkshop.viewPrompt")}</summary>
                                                    <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-sans text-stone-600 dark:text-stone-300">{prompt}</pre>
                                                </details>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </Drawer>
        </div>
    );
}
