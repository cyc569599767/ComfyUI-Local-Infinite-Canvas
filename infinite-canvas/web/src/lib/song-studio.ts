import localforage from "localforage";
import { nanoid } from "nanoid";
import { createGenerationLogController, generationIsActive, type GenerationLogBase } from "@/lib/generation-log";
import { archiveGenerationOutput } from "@/lib/generation-log-assets";
import { analyzeSongAudioBlob, createSongHeadroomWav, type SongQualityReport } from "@/lib/song-quality";
import { cancelSongTask, downloadSongOutput, getSongCapabilities, songTaskBaseUrl, submitSongTask, SongTaskError, waitForSongTask, type SongParams, type SongTask, type SongTaskRef, type SongTaskRequest } from "@/services/api/song-studio";
import { deleteStoredMedia, getMediaBlob, readAudioMeta, resolveMediaUrl, setMediaBlob, type UploadedFile } from "@/services/file-storage";
import { isMediaDeleted, markMediaDeleted, publishMediaDeletion, subscribeMediaDeletion } from "@/services/media-deletion-state";

export type SongDraft = {
    title: string;
    caption: string;
    lyrics: string;
    seed: string;
    params: SongParams;
    activeLogId?: string | null;
};
export const DEFAULT_SONG_DRAFT: SongDraft = {
    title: "", caption: "", lyrics: "", seed: "", activeLogId: null,
    params: { max_duration: 60, cfg_scale: 1.7, top_k: 50, steps: 30, cfg: 1.7, sampler_name: "euler", scheduler: "simple", denoise: 1, tiled: true, tile_size: 1536, overlap: 64, format: "mp3", quality: "V0" },
};
export interface SongLog extends GenerationLogBase {
    draft: SongDraft;
    task: SongTaskRef;
    request: SongTaskRequest;
    outputStorageKey: string;
    audio?: UploadedFile & { artifactDeleted?: boolean };
    quality?: SongQualityReport;
    progress?: number;
    phase?: string;
    steps?: SongTask["steps"];
    promptId?: string;
    resumeAvailable?: boolean;
    cancelRequested?: boolean;
    cancelIntent?: boolean;
    submissionAttempted?: boolean;
    remoteCompleted?: boolean;
    completedAt?: number;
    artifactDeleted?: boolean;
}
export function newSongDraft(): SongDraft { return { ...DEFAULT_SONG_DRAFT, params: { ...DEFAULT_SONG_DRAFT.params } }; }
export function songError(error: unknown) { return error instanceof Error ? error.message : String(error); }
function copyDraft(draft: SongDraft): SongDraft { return { ...draft, params: { ...draft.params } }; }
function validateDraft(draft: SongDraft, maxTextLength = 20000) {
    for (const text of [draft.title, draft.caption, draft.lyrics]) {
        if (typeof text !== "string" || [...text].length > maxTextLength || text.includes("\0")) throw new Error(`标题、描述和歌词不能超过 ${maxTextLength} 字且不能含空字符`);
    }
    if (!draft.caption.trim()) throw new Error("请填写歌曲风格描述");
    const seed = draft.seed.trim() ? Number(draft.seed) : undefined;
    if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0)) throw new Error("种子应为非负安全整数，留空使用随机种子");
    const p = draft.params;
    if (!Number.isFinite(p.max_duration) || p.max_duration <= 0) throw new Error("歌曲时长应大于 0");
    if (![p.cfg_scale, p.cfg].every((value) => Number.isFinite(value) && value >= 0)) throw new Error("引导强度应为非负数");
    if (![p.top_k, p.steps, p.tile_size].every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error("top_k、步数和分块大小应为正整数");
    if (!Number.isFinite(p.denoise) || p.denoise < 0 || p.denoise > 1) throw new Error("降噪强度应在 0–1 之间");
    if (typeof p.tiled !== "boolean" || !Number.isSafeInteger(p.overlap) || p.overlap < 0 || p.overlap >= p.tile_size) throw new Error("请填写有效的分块和重叠参数");
    if (![p.sampler_name, p.scheduler].every((value) => typeof value === "string" && value.trim()) || !["mp3", "flac", "opus"].includes(p.format) || typeof p.quality !== "string" || (p.format === "flac" ? p.quality !== "" : !p.quality.trim())) throw new Error("请选择有效的采样器、调度器与音频格式参数");
}
const freshLogs = new Set<string>();
const submitted = new Set<string>();
export function createSongGenerationLog(input: SongDraft): SongLog {
    if (songGenerationLogs.getSnapshot().logs.some((log) => generationIsActive(log) || songGenerationLogs.isRunning(log.id))) throw new Error("已有歌曲任务正在执行，请勿重复提交");
    validateDraft(input);
    const id = nanoid();
    const draft = copyDraft(input);
    draft.seed = draft.seed.trim() || String(crypto.getRandomValues(new Uint32Array(1))[0]);
    draft.activeLogId = id;
    const task = { id: `audio_${nanoid()}`, baseUrl: songTaskBaseUrl() };
    const request = { task_id: task.id, title: draft.title, caption: draft.caption, lyrics: draft.lyrics, params: { ...draft.params, seed: Number(draft.seed) } };
    freshLogs.add(id);
    return { id, createdAt: Date.now(), status: "queued", draft, task, request, outputStorageKey: `audio:song-studio-${id}` };
}
export function serializeSongLog(log: SongLog): SongLog {
    return { ...log, draft: copyDraft(log.draft), request: { ...log.request, params: { ...log.request.params } }, audio: log.audio ? { ...log.audio, url: "" } : undefined };
}
export async function hydrateSongGenerationOutputs(log: SongLog): Promise<SongLog> {
    let deleted = log.artifactDeleted || log.audio?.artifactDeleted || await isMediaDeleted(log.outputStorageKey);
    const url = !deleted && log.audio ? await resolveMediaUrl(log.audio.storageKey, "") : "";
    deleted = deleted || await isMediaDeleted(log.outputStorageKey);
    return { ...log, audio: log.audio ? { ...log.audio, url: deleted ? "" : url, ...(deleted ? { artifactDeleted: true } : {}) } : undefined, ...(deleted ? { artifactDeleted: true, resumeAvailable: false, quality: undefined } : {}) };
}
const logStore = localforage.createInstance({ name: "infinite-canvas", storeName: "song_studio_generation_logs" });
const draftStore = localforage.createInstance({ name: "infinite-canvas", storeName: "song_studio_drafts" });
export const songGenerationLogs = createGenerationLogController<SongLog>({
    read: async () => {
        const logs: SongLog[] = [];
        await logStore.iterate<SongLog, void>((log) => { logs.push(log); });
        return Promise.all(logs.map(hydrateSongGenerationOutputs));
    },
    write: (log) => logStore.setItem(log.id, serializeSongLog(log)),
    remove: (id) => logStore.removeItem(id),
});
export function createSongDraftController(storage: { read: () => Promise<SongDraft | null>; write: (draft: SongDraft) => Promise<unknown> }) {
    let snapshot = { draft: newSongDraft(), ready: false, error: "" };
    let loading: Promise<void> | undefined;
    let writes: Promise<unknown> = Promise.resolve();
    let revision = 0;
    const listeners = new Set<() => void>();
    const publish = (patch: Partial<typeof snapshot>) => { snapshot = { ...snapshot, ...patch }; listeners.forEach((listener) => listener()); };
    return {
        subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        getSnapshot: () => snapshot,
        load(logs: SongLog[] = []) {
            if (snapshot.ready) return Promise.resolve();
            if (loading) return loading;
            const started = revision;
            loading = storage.read().then((saved) => {
                const latest = logs.find(generationIsActive) || logs.find((log) => log.resumeAvailable) || logs[0];
                if (started === revision) publish({ draft: copyDraft(saved || latest?.draft || newSongDraft()), ready: true, error: "" });
                else publish({ ready: true });
            }).catch((error) => { publish({ error: songError(error) }); throw error; }).finally(() => { loading = undefined; });
            return loading;
        },
        save(input: SongDraft) {
            const draft = copyDraft(input);
            revision++;
            publish({ draft });
            const write = writes.then(() => storage.write(draft)).then(() => { publish({ error: "" }); }, (error) => { publish({ error: songError(error) }); throw error; });
            writes = write.catch(() => undefined);
            return write;
        },
    };
}
export const songDrafts = createSongDraftController({ read: () => draftStore.getItem<SongDraft>("current"), write: (draft) => draftStore.setItem("current", draft) });
export async function loadSongDraft(): Promise<SongDraft> {
    await songDrafts.load(songGenerationLogs.getSnapshot().logs);
    return copyDraft(songDrafts.getSnapshot().draft);
}
export function saveSongDraft(draft: SongDraft): Promise<void> { return songDrafts.save(draft); }
subscribeMediaDeletion((keys) => {
    const deleted = new Set(keys);
    for (const log of songGenerationLogs.getSnapshot().logs) {
        if (deleted.has(log.outputStorageKey)) void songGenerationLogs.update(log.id, { artifactDeleted: true, resumeAvailable: false, quality: undefined, audio: log.audio ? { ...log.audio, url: "", artifactDeleted: true } : undefined }).catch(() => undefined);
    }
});
const polling = new Map<string, AbortController>();
const cancelling = new Map<string, Promise<void>>();
const deleting = new Set<string>();
let qualityOperationId: string | undefined;
function requireSongQualityLog(id: string, outputStorageKey?: string, signal?: AbortSignal): SongLog {
    signal?.throwIfAborted();
    const log = songGenerationLogs.get(id);
    if (!log) throw new Error("歌曲记录已删除或不存在");
    if (outputStorageKey !== undefined && log.outputStorageKey !== outputStorageKey) throw new Error("歌曲音频已变更，请重新检查");
    if (log.artifactDeleted || log.audio?.artifactDeleted) throw new Error("歌曲音频已删除，不能检查或导出");
    if (log.status !== "success" || songGenerationLogs.isRunning(id) || deleting.has(id)) throw new Error("请等待歌曲任务完成或删除结束后再检查或导出");
    return log;
}
async function runSongQualityOperation<T>(id: string, work: (blob: Blob, maxDuration: number, signal?: AbortSignal) => Promise<T>, signal?: AbortSignal, reportOf?: (result: T) => SongQualityReport): Promise<T> {
    if (qualityOperationId !== undefined) throw new Error("已有歌曲质量检查或导出正在执行，请稍后重试");
    qualityOperationId = id;
    let publishedReport: SongQualityReport | undefined;
    try {
        const initial = requireSongQualityLog(id, undefined, signal);
        const key = initial.outputStorageKey;
        const current = () => requireSongQualityLog(id, key, signal);
        const check = async () => {
            current();
            const deleted = await isMediaDeleted(key);
            current();
            if (deleted) throw new Error("歌曲音频已删除，不能检查或导出");
        };
        const checked = async <R>(operation: () => Promise<R>): Promise<R> => {
            await check();
            current();
            const result = await operation();
            await check();
            current();
            return result;
        };
        const blob = await checked(() => getMediaBlob(key));
        if (!blob) throw new Error("本地歌曲音频不存在，不会自动下载或重新生成");
        const result = await checked(() => work(blob, initial.request.params.max_duration, signal));
        if (reportOf) {
            const report = reportOf(result);
            await checked(async () => {
                publishedReport = report;
                try { await songGenerationLogs.update(id, { quality: report }); }
                catch (error) { throw new Error(`歌曲质量报告保存失败：${songError(error)}`); }
            });
        }
        current();
        return result;
    } catch (error) {
        // 控制器先发布再落盘；失败或删除竞态只撤回本次报告，不覆盖业务终态及停止标记。
        if (publishedReport && songGenerationLogs.get(id)?.quality === publishedReport) {
            await songGenerationLogs.update(id, { quality: undefined }).catch(() => undefined);
        }
        throw error;
    } finally { qualityOperationId = undefined; }
}
export function inspectSongQuality(id: string, signal?: AbortSignal): Promise<SongQualityReport> {
    return runSongQualityOperation(id, analyzeSongAudioBlob, signal, (report) => report);
}
export function exportSongHeadroom(id: string, signal?: AbortSignal): Promise<{ blob: Blob; report: SongQualityReport; gainDb: number }> {
    // WAV 报告描述副本，不覆盖原始歌曲的检查报告。
    return runSongQualityOperation(id, createSongHeadroomWav, signal);
}
function stopped(id: string) { return ["cancelled", "failed"].includes(songGenerationLogs.get(id)?.status || ""); }
async function outputDeleted(log: SongLog) {
    if (!songGenerationLogs.get(log.id)?.artifactDeleted && !log.artifactDeleted && !(await isMediaDeleted(log.outputStorageKey))) return false;
    await deleteStoredMedia([log.outputStorageKey]);
    publishMediaDeletion([log.outputStorageKey]);
    const current = songGenerationLogs.get(log.id) || log;
    await songGenerationLogs.update(log.id, { artifactDeleted: true, quality: undefined, audio: current.audio ? { ...current.audio, url: "", artifactDeleted: true } : undefined, status: ["cancelled", "failed"].includes(current.status) ? current.status : "success", resumeAvailable: false, error: "生成音频已删除，不会重新下载或生成。" });
    return true;
}
export function runSongGeneration(initial: SongLog, resume = false): Promise<void> {
    if (deleting.has(initial.id)) return Promise.reject(new Error("记录正在删除，不能恢复任务"));
    const known = songGenerationLogs.get(initial.id) || initial;
    const recover = resume || !freshLogs.has(initial.id) || Boolean(known.submissionAttempted) || known.status === "success";
    if (!recover && songGenerationLogs.getSnapshot().logs.some((log) => log.id !== initial.id && (generationIsActive(log) || songGenerationLogs.isRunning(log.id)))) return Promise.reject(new Error("已有歌曲任务正在执行，请勿重复提交"));
    return songGenerationLogs.run(initial.id, async () => {
        let current = songGenerationLogs.get(initial.id) || initial;
        if (stopped(current.id) || ["failed", "cancelled"].includes(current.status)) return;
        if (recover) current = { ...current, submissionAttempted: true };
        const controller = new AbortController();
        polling.set(current.id, controller);
        let attempted = recover;
        try {
            // 完整请求、固定网关、任务 ID、输出键及草稿落盘后才允许 POST。
            await Promise.all([songGenerationLogs.save(current), ...(!recover ? [saveSongDraft(current.draft)] : [])]);
            if (stopped(current.id) || await outputDeleted(current) || stopped(current.id)) return;
            if (!recover) {
                const capabilities = await getSongCapabilities(current.task.baseUrl);
                if (stopped(current.id)) return;
                if (!capabilities.available) throw new Error(capabilities.problems.join("；") || "歌曲生成模型尚不可用，请检查本地依赖");
                validateDraft(current.draft, capabilities.limits.maxTextLength);
                const p = current.draft.params;
                if (!capabilities.options.samplers.includes(p.sampler_name) || !capabilities.options.schedulers.includes(p.scheduler) || (p.format === "flac" ? p.quality !== "" : !capabilities.options.formats[p.format]?.includes(p.quality))) throw new Error("所选采样器、调度器或音频质量不受网关支持");
                for (const [key, range] of Object.entries(capabilities.numericLimits || {})) {
                    const value = current.request.params[key as keyof typeof current.request.params];
                    if (!range || typeof value !== "number" || !Number.isFinite(value) || value < range.min || value > range.max || (range.step && Math.abs((value - range.min) / range.step - Math.round((value - range.min) / range.step)) > 1e-7)) throw new Error(`歌曲参数 ${key} 超出当前节点范围或步长`);
                }
                if (stopped(current.id)) return;
                if (songGenerationLogs.get(current.id)?.cancelRequested) await cancelling.get(current.id);
                if (stopped(current.id)) return;
                await songGenerationLogs.update(current.id, { submissionAttempted: true, error: undefined });
                if (stopped(current.id) || await outputDeleted(current) || stopped(current.id)) return;
                if (songGenerationLogs.get(current.id)?.cancelRequested) await cancelling.get(current.id);
                if (stopped(current.id)) return;
                attempted = true;
                submitted.add(current.id);
                // 提交响应丢失不重发；后续恢复始终查询同一 ID。
                await submitSongTask(current.task, current.request);
            }
            current = songGenerationLogs.get(current.id)!;
            if (stopped(current.id) || await outputDeleted(current) || stopped(current.id)) return;
            let audio = current.audio;
            // 即使媒体保存成功后的日志写回失败，也优先用预分配键找回同一个 Blob。
            let blob = await getMediaBlob(current.outputStorageKey);
            // 异步读取期间可能已确认终态，不能再写 running 或继续处理产物。
            if (stopped(current.id)) return;
            if (!blob) {
                await songGenerationLogs.update(current.id, { status: "running", resumeAvailable: true, error: undefined });
                if (stopped(current.id)) return;
                const result = await waitForSongTask(current.task, {
                    signal: controller.signal,
                    onProgress: async (task) => {
                        if (!stopped(current.id)) await songGenerationLogs.update(current.id, { progress: task.progress, phase: task.phase, steps: task.steps, promptId: task.promptId });
                        // 取消先于 POST 受理/回包时可能 404；持久化意图在首次确认原任务后再定向取消。
                        if (["queued", "running"].includes(task.status) && songGenerationLogs.get(current.id)?.cancelIntent && !cancelling.has(current.id)) {
                            await cancelSongGeneration(current.id).catch(() => undefined);
                        }
                    },
                });
                if (stopped(current.id)) return;
                if (result.artifactDeleted || result.result?.artifactDeleted) await markMediaDeleted(current.outputStorageKey);
                if (stopped(current.id) || await outputDeleted(current) || stopped(current.id)) return;
                await songGenerationLogs.update(current.id, { remoteCompleted: true });
                if (stopped(current.id)) return;
                blob = await downloadSongOutput(result, current.task.baseUrl, controller.signal);
                if (stopped(current.id) || await outputDeleted(current) || stopped(current.id)) return;
                const url = await setMediaBlob(current.outputStorageKey, blob);
                if (stopped(current.id) || await outputDeleted(current) || stopped(current.id)) return;
                audio = { url, storageKey: current.outputStorageKey, bytes: blob.size, mimeType: blob.type, ...(await readAudioMeta(url)) };
            } else {
                const url = await resolveMediaUrl(current.outputStorageKey, "");
                if (stopped(current.id)) return;
                audio = { ...audio, url, storageKey: current.outputStorageKey, bytes: blob.size, mimeType: blob.type, ...(!audio ? await readAudioMeta(url) : {}) };
            }
            if (stopped(current.id) || await outputDeleted(current) || stopped(current.id)) return;
            await songGenerationLogs.update(current.id, { audio });
            if (stopped(current.id) || await outputDeleted(current) || stopped(current.id)) return;
            await archiveGenerationOutput(current.id, current.outputStorageKey, {
                kind: "audio", title: current.draft.title.trim() || `歌曲 · ${current.draft.caption.slice(0, 24)}`, coverUrl: "", tags: ["音工坊", "歌曲生成"], source: "音工坊", data: audio,
                metadata: { source: "song-studio", generationId: current.id, outputId: current.outputStorageKey, taskId: current.task.id, model: "minimax-music3", prompt: current.draft.caption, lyrics: current.draft.lyrics, params: current.request.params },
            });
            if (stopped(current.id) || await outputDeleted(current) || stopped(current.id)) return;
            await songGenerationLogs.update(current.id, { audio, status: "success", remoteCompleted: true, completedAt: current.completedAt || Date.now(), progress: 1, resumeAvailable: false, cancelRequested: false, cancelIntent: false, error: undefined });
        } catch (error) {
            if (stopped(current.id)) return;
            if (error instanceof SongTaskError && error.status === "deleted") {
                await markMediaDeleted(current.outputStorageKey);
                await outputDeleted(current);
                return;
            }
            const terminal = !attempted || (error instanceof SongTaskError && error.terminal);
            await songGenerationLogs.update(current.id, { status: terminal ? (error instanceof SongTaskError && error.status === "cancelled" ? "cancelled" : "failed") : "interrupted", resumeAvailable: !terminal, ...(terminal ? { cancelIntent: false, cancelRequested: false } : {}), error: songError(error) });
        } finally {
            polling.delete(current.id);
            freshLogs.delete(current.id);
            submitted.delete(current.id);
        }
    });
}
export function cancelSongGeneration(input: SongLog | string): Promise<void> {
    const id = typeof input === "string" ? input : input.id;
    const existing = cancelling.get(id);
    if (existing) return existing;
    const pending = (async () => {
        const log = songGenerationLogs.get(id);
        if (!log || ["success", "failed", "cancelled"].includes(log.status)) return;
        try { await songGenerationLogs.update(id, { cancelRequested: true, cancelIntent: true }); }
        catch (error) {
            // 日志控制器先发布后落盘；撤销未能持久化的标记，避免准备期直接退出后永久 queued。
            await songGenerationLogs.update(id, { cancelRequested: false, cancelIntent: false, error: `停止意图未保存，任务未确认停止：${songError(error)}` }).catch(() => undefined);
            throw error;
        }
        // 只有当前会话中确知尚未 POST 的新任务才可本地取消；刷新记录必须询问原网关。
        if (freshLogs.has(id) && !submitted.has(id)) {
            await songGenerationLogs.update(id, { status: "cancelled", resumeAvailable: false, cancelRequested: false, cancelIntent: false, error: undefined });
            return;
        }
        try {
            const result = await cancelSongTask(log.task);
            if (["success", "failed", "cancelled"].includes(songGenerationLogs.get(id)?.status || "")) return;
            if (result.status === "cancelled" || result.status === "failed") {
                await songGenerationLogs.update(id, { status: result.status, resumeAvailable: false, cancelRequested: false, cancelIntent: false, error: result.status === "failed" ? (typeof result.error === "string" ? result.error : result.error?.message) : undefined });
                polling.get(id)?.abort("confirmed-cancel");
            } else {
                await songGenerationLogs.update(id, { cancelRequested: result.status !== "completed", cancelIntent: !["completed", "cancelling"].includes(result.status), resumeAvailable: true, error: result.status === "completed" ? undefined : "已请求停止，等待网关确认；任务仍可继续查询。" });
                void runSongGeneration(songGenerationLogs.get(id)!, true).catch(() => undefined);
            }
        } catch (error) {
            const latest = songGenerationLogs.get(id);
            if (latest && !["success", "cancelled", "failed"].includes(latest.status)) await songGenerationLogs.update(id, { cancelRequested: false, resumeAvailable: true, error: `停止失败：${songError(error)}。已保留原任务，可继续查询。` });
            throw error;
        }
    })().finally(() => { cancelling.delete(id); });
    cancelling.set(id, pending);
    return pending;
}
export function guardSongDeletion(input: SongLog | string): void {
    const id = typeof input === "string" ? input : input.id;
    const log = songGenerationLogs.get(id) || (typeof input === "string" ? undefined : input);
    if (qualityOperationId === id) throw new Error("歌曲质量检查或导出正在执行，请等待结束或取消后再删除");
    if (log && (generationIsActive(log) || songGenerationLogs.isRunning(id) || log.resumeAvailable || log.cancelRequested || cancelling.has(id))) throw new Error("请先等待任务结束或确认停止后再删除");
}
export async function deleteSongGenerationLog(input: SongLog | string): Promise<void> {
    const id = typeof input === "string" ? input : input.id;
    guardSongDeletion(input);
    if (deleting.has(id)) return;
    deleting.add(id);
    try {
        // 媒体实际删除交由 MediaDeleteDialog；删除记录不破坏仍被资产引用的文件。
        await songGenerationLogs.remove([id]);
        if (songDrafts.getSnapshot().draft.activeLogId === id) await saveSongDraft({ ...songDrafts.getSnapshot().draft, activeLogId: null });
    } finally { deleting.delete(id); freshLogs.delete(id); }
}
