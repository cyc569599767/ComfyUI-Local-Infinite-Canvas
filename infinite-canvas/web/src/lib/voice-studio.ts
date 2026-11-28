import localforage from "localforage";
import { nanoid } from "nanoid";
import { createGenerationLogController, generationIsActive, type GenerationLogBase } from "@/lib/generation-log";
import { archiveGenerationOutput } from "@/lib/generation-log-assets";
import { cancelVoiceTask, downloadVoiceAudio, fetchVoiceCapabilities, submitVoiceTask, VoiceTaskError, waitForVoiceTask, type VoiceTask } from "@/services/api/voice-studio";
import { deleteStoredMedia, getMediaBlob, readAudioMeta, resolveMediaUrl, setMediaBlob, type UploadedFile } from "@/services/file-storage";
import { invalidateDeletedMedia, isMediaDeleted as isMediaExplicitlyDeleted, markMediaDeleted, publishMediaDeletion, subscribeMediaDeletion } from "@/services/media-deletion-state";
import type { ReferenceAudio as MediaReferenceAudio } from "@/types/media";

export type ReferenceAudio = MediaReferenceAudio & { bytes?: number; artifactDeleted?: boolean };
export type VoiceDraft = {
    activeLogId: string | null;
    mode: "design" | "clone";
    text: string;
    voiceDescription: string;
    referenceText: string;
    transcriptMode: "auto" | "manual" | "x-vector";
    language: string;
    seed: string;
    maxNewTokens: number;
    temperature: number;
    topP: number;
    repetitionPenalty: number;
    consent: boolean;
    audio?: ReferenceAudio;
};
export interface VoiceLog extends GenerationLogBase {
    input: VoiceDraft;
    task: { id: string };
    audio?: UploadedFile & { artifactDeleted?: boolean };
    progress?: number;
    phase?: string;
    resumeAvailable?: boolean;
    cancelRequested?: boolean;
    outputStorageKey: string;
    submissionAttempted?: boolean;
    remoteCompleted?: boolean;
    completedAt?: number;
    artifactDeleted?: boolean;
}
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const AUDIO_EXTENSIONS: Record<string, string> = {
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
    "audio/vnd.wave": "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/ogg": "ogg",
    "audio/flac": "flac",
    "audio/x-flac": "flac",
};
export function newVoiceDraft(): VoiceDraft {
    return { activeLogId: null, mode: "design", text: "", voiceDescription: "", referenceText: "", transcriptMode: "auto", language: "Auto", seed: "", maxNewTokens: 2048, temperature: 1, topP: 0.8, repetitionPenalty: 1.1, consent: false };
}
export function voiceError(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}
function validateAudio(blob: Pick<Blob, "type" | "size">, durationMs?: number) {
    if (!Object.hasOwn(AUDIO_EXTENSIONS, blob.type.toLowerCase())) throw new Error("请选择 WAV/MP3/FLAC/M4A/OGG 音频文件，不支持空 MIME 或其他格式");
    if (!Number.isFinite(blob.size) || blob.size <= 0 || blob.size > MAX_AUDIO_BYTES) throw new Error("参考音频不能为空且不能超过 32 MiB");
    if (durationMs !== undefined && (!Number.isFinite(durationMs) || durationMs < 500 || durationMs > 30000)) throw new Error("参考音频时长应为 0.5–30 秒，请先裁剪，不会自动截断");
}
function voiceParams(draft: VoiceDraft) {
    const seed = draft.seed.trim() ? Number(draft.seed) : undefined;
    if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0)) throw new Error("种子应为非负安全整数，留空使用随机种子");
    if (!Number.isInteger(draft.maxNewTokens) || draft.maxNewTokens < 1 || draft.maxNewTokens > 8192) throw new Error("最大生成 token 应为 1–8192 的整数");
    if (!Number.isFinite(draft.temperature) || draft.temperature < 0.1 || draft.temperature > 2) throw new Error("temperature 应在 0.1–2 之间");
    if (!Number.isFinite(draft.topP) || draft.topP < 0.1 || draft.topP > 1) throw new Error("top_p 应在 0.1–1 之间");
    if (!Number.isFinite(draft.repetitionPenalty) || draft.repetitionPenalty < 1 || draft.repetitionPenalty > 2) throw new Error("repetition_penalty 应在 1–2 之间");
    return { ...(seed === undefined ? {} : { seed }), max_new_tokens: draft.maxNewTokens, temperature: draft.temperature, top_p: draft.topP, repetition_penalty: draft.repetitionPenalty };
}
function validateDraft(draft: VoiceDraft) {
    if (!["design", "clone"].includes(draft.mode)) throw new Error("请选择音色设计或音色克隆");
    if (!draft.text.trim() || [...draft.text.trim()].length > 2000 || draft.text.includes("\0")) throw new Error("请输入 1–2000 字的合成文本");
    if ([draft.voiceDescription, draft.referenceText].some((text) => [...text.trim()].length > 2000 || text.includes("\0"))) throw new Error("音色描述或参考原文不能超过 2000 字且不能包含空字符");
    if (!draft.language.trim()) throw new Error("请选择语言");
    if (!["auto", "manual", "x-vector"].includes(draft.transcriptMode)) throw new Error("请选择有效的参考文本模式");
    voiceParams(draft);
    if (draft.mode === "design" && !draft.voiceDescription.trim()) throw new Error("请填写音色描述");
    if (draft.mode === "clone") {
        if (!draft.consent) throw new Error("请确认拥有参考音频及声音的使用授权");
        if (!draft.audio?.storageKey || draft.audio.artifactDeleted) throw new Error("请先上传或选择可用的参考音频");
        if (draft.audio.durationMs === undefined) throw new Error("无法读取参考音频时长，请重新选择音频");
        validateAudio({ type: draft.audio.type, size: draft.audio.bytes ?? 1 }, draft.audio.durationMs);
        if (draft.transcriptMode === "manual" && !draft.referenceText.trim()) throw new Error("手动模式需要填写参考音频原文");
    }
}
export function createVoiceLog(draft: VoiceDraft): VoiceLog {
    validateDraft(draft);
    const id = nanoid();
    return { id, createdAt: Date.now(), status: "queued", input: { ...draft, audio: draft.audio ? { ...draft.audio } : undefined, activeLogId: id }, task: { id: `audio_${nanoid()}` }, outputStorageKey: `audio:voice-studio-${id}` };
}
export async function checkVoiceDependencies(mode?: VoiceDraft["mode"], transcriptMode: VoiceDraft["transcriptMode"] = "auto") {
    const capabilities = await fetchVoiceCapabilities();
    if (mode) {
        const dependency = capabilities[mode];
        if (!dependency.available) throw new Error(dependency.problems.join("；") || `${mode === "design" ? "音色设计" : "音色克隆"}模型尚不可用，请检查本地依赖`);
        if (mode === "clone" && transcriptMode === "auto" && !capabilities.asr.available) throw new Error(capabilities.asr.problems.join("；") || "自动识别参考文本需要本地 ASR；请安装依赖或选择手动原文 / x-vector 模式");
    }
    return capabilities;
}
function serializeAudio<T extends { url: string; storageKey?: string }>(audio: T): T {
    return { ...audio, url: audio.storageKey || audio.url.startsWith("blob:") ? "" : audio.url };
}
export function serializeVoiceDraft(draft: VoiceDraft): VoiceDraft {
    return { ...draft, audio: draft.audio ? serializeAudio(draft.audio) : undefined };
}
export function serializeVoiceLog(log: VoiceLog): VoiceLog {
    return { ...log, input: serializeVoiceDraft(log.input), audio: log.audio ? serializeAudio(log.audio) : undefined };
}
async function normalizeAudio<T extends { url: string; storageKey?: string; artifactDeleted?: boolean }>(audio: T): Promise<T> {
    if (audio.artifactDeleted || (await isMediaExplicitlyDeleted(audio.storageKey))) return { ...audio, url: "", artifactDeleted: true };
    const url = await resolveMediaUrl(audio.storageKey, "");
    if (await isMediaExplicitlyDeleted(audio.storageKey)) return { ...audio, url: "", artifactDeleted: true };
    return { ...audio, url };
}
export async function normalizeVoiceDraft(draft: VoiceDraft): Promise<VoiceDraft> {
    return { ...draft, audio: draft.audio ? await normalizeAudio(draft.audio) : undefined };
}
async function normalizeVoiceLog(log: VoiceLog): Promise<VoiceLog> {
    const deleted = log.artifactDeleted || (await isMediaExplicitlyDeleted(log.outputStorageKey));
    return { ...log, input: await normalizeVoiceDraft(log.input), audio: log.audio ? await normalizeAudio(deleted ? { ...log.audio, artifactDeleted: true } : log.audio) : undefined, ...(deleted ? { artifactDeleted: true, resumeAvailable: false } : {}) };
}
const logStore = localforage.createInstance({ name: "infinite-canvas", storeName: "voice_studio_generation_logs" });
const draftStore = localforage.createInstance({ name: "infinite-canvas", storeName: "voice_studio_drafts" });
export const voiceGenerationLogs = createGenerationLogController<VoiceLog>({
    read: async () => {
        const logs: VoiceLog[] = [];
        await logStore.iterate<VoiceLog, void>((value) => {
            logs.push(value);
        });
        return Promise.all(logs.map(normalizeVoiceLog));
    },
    write: (log) => logStore.setItem(log.id, serializeVoiceLog(log)),
    remove: (id) => logStore.removeItem(id),
});
export function createVoiceDraftController(storage: { read: () => Promise<VoiceDraft | null>; write: (draft: VoiceDraft) => Promise<unknown> }) {
    let snapshot = { draft: newVoiceDraft(), ready: false, error: "" };
    let loading: Promise<void> | undefined;
    let writes: Promise<unknown> = Promise.resolve();
    let revision = 0;
    const listeners = new Set<() => void>();
    const publish = (patch: Partial<typeof snapshot>) => {
        snapshot = { ...snapshot, ...patch };
        listeners.forEach((listener) => listener());
    };
    return {
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        getSnapshot: () => snapshot,
        load(logs: VoiceLog[]) {
            if (snapshot.ready) return Promise.resolve();
            if (loading) return loading;
            const started = revision;
            loading = storage
                .read()
                .then((saved) => {
                    const latest = logs.find(generationIsActive) || logs.find((log) => log.resumeAvailable) || logs[0];
                    if (revision === started) publish({ draft: saved || (latest ? { ...latest.input, activeLogId: latest.id } : newVoiceDraft()), ready: true, error: "" });
                    else publish({ ready: true });
                })
                .catch((error) => {
                    publish({ error: voiceError(error) });
                    throw error;
                })
                .finally(() => {
                    loading = undefined;
                });
            return loading;
        },
        save(input: VoiceDraft) {
            const draft = { ...input, audio: input.audio ? { ...input.audio } : undefined };
            revision++;
            publish({ draft });
            const write = writes
                .then(() => storage.write(draft))
                .then(
                    () => {
                        publish({ error: "" });
                    },
                    (error) => {
                        publish({ error: voiceError(error) });
                        throw error;
                    },
                );
            writes = write.catch(() => undefined);
            return write;
        },
    };
}
export const voiceDrafts = createVoiceDraftController({
    read: async () => {
        const saved = await draftStore.getItem<VoiceDraft>("current");
        return saved ? normalizeVoiceDraft(saved) : null;
    },
    write: async (draft) => draftStore.setItem("current", serializeVoiceDraft(await normalizeVoiceDraft(draft))),
});
subscribeMediaDeletion((keys) => {
    const deleted = new Set(keys);
    const draft = voiceDrafts.getSnapshot().draft;
    if (draft.audio?.storageKey && deleted.has(draft.audio.storageKey)) void voiceDrafts.save(invalidateDeletedMedia(draft, deleted)).catch(() => undefined);
    for (const log of voiceGenerationLogs.getSnapshot().logs) {
        if (deleted.has(log.outputStorageKey)) void voiceGenerationLogs.update(log.id, { artifactDeleted: true, resumeAvailable: false, audio: log.audio ? { ...log.audio, url: "", artifactDeleted: true } : undefined }).catch(() => undefined);
    }
});
export function createVoiceAudioGuard() {
    let version = 0;
    return {
        invalidate() {
            version++;
        },
        begin() {
            const current = ++version;
            return () => current === version;
        },
    };
}
export async function prepareVoiceAudio(input: File | { name: string; url: string; storageKey?: string }): Promise<ReferenceAudio> {
    const file = input instanceof File;
    const storageKey = !file ? input.storageKey : undefined;
    if (await isMediaExplicitlyDeleted(storageKey)) throw new Error("参考音频已删除，请重新选择");
    let blob: Blob | null;
    if (file) blob = input;
    else if (storageKey) blob = await getMediaBlob(storageKey);
    else {
        const response = await fetch(input.url);
        if (!response.ok) throw new Error("参考音频读取失败");
        const bytes = Number(response.headers.get("content-length"));
        if (bytes > MAX_AUDIO_BYTES) throw new Error("参考音频不能超过 32 MiB");
        blob = await response.blob();
    }
    if (!blob) throw new Error("参考音频的本地文件不可用，请重新上传");
    validateAudio(blob);
    const temporaryUrl = URL.createObjectURL(blob);
    let durationMs: number | undefined;
    try {
        ({ durationMs } = await readAudioMeta(temporaryUrl));
    } finally {
        URL.revokeObjectURL(temporaryUrl);
    }
    if (durationMs === undefined) throw new Error("无法读取参考音频时长，请换一个可播放的音频文件");
    validateAudio(blob, durationMs);
    if (await isMediaExplicitlyDeleted(storageKey)) throw new Error("参考音频已删除，请重新选择");
    const key = storageKey || `audio:voice-reference-${nanoid()}`;
    const url = storageKey ? await resolveMediaUrl(key, "") : await setMediaBlob(key, blob);
    if (!url || (await isMediaExplicitlyDeleted(key))) throw new Error("参考音频已删除或无法保存，请检查本地存储");
    return { id: nanoid(), name: input.name, storageKey: key, url, type: blob.type, bytes: blob.size, durationMs };
}
async function createTaskBody(log: VoiceLog) {
    const draft = log.input;
    validateDraft(draft);
    const body = new FormData();
    body.set("task_id", log.task.id);
    body.set("mode", draft.mode);
    body.set("input", draft.text.trim());
    if (draft.mode === "design") body.set("voice_description", draft.voiceDescription.trim());
    else {
        body.set("ref_text", draft.transcriptMode === "manual" ? draft.referenceText.trim() : "");
        body.set("transcript_mode", draft.transcriptMode);
    }
    body.set("language", draft.language);
    body.set("params", JSON.stringify(voiceParams(draft)));
    if (draft.mode === "clone") {
        const reference = await prepareVoiceAudio(draft.audio!);
        const blob = await getMediaBlob(reference.storageKey!);
        if (!blob || (await isMediaExplicitlyDeleted(reference.storageKey))) throw new Error("参考音频已删除或不可用，请重新选择");
        validateAudio(blob, reference.durationMs);
        const name = /\.(wav|mp3|flac|m4a|ogg)$/i.test(reference.name) ? reference.name : `${reference.name || "reference"}.${AUDIO_EXTENSIONS[blob.type.toLowerCase()]}`;
        body.set("consent", "true");
        body.set("audios", blob, name);
    }
    return body;
}
const polling = new Map<string, AbortController>();
const cancelling = new Map<string, Promise<void>>();
async function outputDeleted(log: VoiceLog) {
    if (!voiceGenerationLogs.get(log.id)?.artifactDeleted && !(await isMediaExplicitlyDeleted(log.outputStorageKey))) return false;
    await deleteStoredMedia([log.outputStorageKey]);
    publishMediaDeletion([log.outputStorageKey]);
    const current = voiceGenerationLogs.get(log.id) || log;
    await voiceGenerationLogs.update(log.id, {
        artifactDeleted: true,
        audio: current.audio ? { ...current.audio, url: "", artifactDeleted: true } : undefined,
        status: current.status === "cancelled" ? "cancelled" : "success",
        resumeAvailable: false,
        error: "生成音频已删除，不会重新下载或生成。",
    });
    return true;
}
export function runVoiceGeneration(initial: VoiceLog, resume = false) {
    return voiceGenerationLogs.run(initial.id, async () => {
        let current = voiceGenerationLogs.get(initial.id) || initial;
        if (["cancelled", "failed"].includes(current.status)) return;
        const recover = resume || Boolean(current.submissionAttempted) || current.status === "success";
        if (recover) current = { ...current, submissionAttempted: true };
        const controller = new AbortController();
        polling.set(current.id, controller);
        let attempted = recover;
        try {
            // 预分配 ID、输出 key、输入和当前草稿必须全部落盘成功，才允许提交。
            await Promise.all([voiceGenerationLogs.save(current), ...(!recover ? [voiceDrafts.save(current.input)] : [])]);
            if (await outputDeleted(current)) return;
            if (!recover) {
                const capabilities = await checkVoiceDependencies(current.input.mode, current.input.transcriptMode);
                if ([...current.input.text.trim()].length > capabilities.limits.maxTextLength) throw new Error(`文本不能超过 ${capabilities.limits.maxTextLength} 字`);
                if (!capabilities.languages.includes(current.input.language)) throw new Error("所选语言不受本地模型支持");
                const body = await createTaskBody(current);
                if (voiceGenerationLogs.get(current.id)?.cancelRequested || ["cancelled", "failed"].includes(voiceGenerationLogs.get(current.id)?.status || "")) return;
                await voiceGenerationLogs.update(current.id, { submissionAttempted: true, error: undefined });
                if (voiceGenerationLogs.get(current.id)?.cancelRequested || ["cancelled", "failed"].includes(voiceGenerationLogs.get(current.id)?.status || "")) return;
                if (await outputDeleted(current)) return;
                attempted = true;
                // 回包丢失只保留原 ID；恢复入口绝不重新 POST。
                await submitVoiceTask(current.task.id, body);
            }
            current = voiceGenerationLogs.get(current.id)!;
            if (["cancelled", "failed"].includes(current.status) || (await outputDeleted(current))) return;
            let audio = current.audio;
            if (!audio?.storageKey || !(await getMediaBlob(audio.storageKey))) {
                await voiceGenerationLogs.update(current.id, { status: "running", resumeAvailable: true, error: undefined });
                const result = await waitForVoiceTask(current.task.id, {
                    signal: controller.signal,
                    onProgress: async (task) => {
                        if (!["cancelled", "failed"].includes(voiceGenerationLogs.get(current.id)?.status || "")) await voiceGenerationLogs.update(current.id, { progress: task.progress, phase: task.phase });
                    },
                });
                if (["cancelled", "failed"].includes(voiceGenerationLogs.get(current.id)?.status || "")) return;
                if (result.artifactDeleted || result.result?.artifactDeleted) await markMediaDeleted(current.outputStorageKey);
                if (await outputDeleted(current)) return;
                await voiceGenerationLogs.update(current.id, { remoteCompleted: true });
                const blob = await downloadVoiceAudio(result, controller.signal);
                if (["cancelled", "failed"].includes(voiceGenerationLogs.get(current.id)?.status || "") || (await outputDeleted(current))) return;
                const url = await setMediaBlob(current.outputStorageKey, blob);
                if (await outputDeleted(current)) return;
                audio = { url, storageKey: current.outputStorageKey, bytes: blob.size, mimeType: blob.type, ...(await readAudioMeta(url)) };
                if (await outputDeleted(current)) return;
                await voiceGenerationLogs.update(current.id, { audio });
            } else audio = { ...audio, url: await resolveMediaUrl(audio.storageKey, "") };
            if (["cancelled", "failed"].includes(voiceGenerationLogs.get(current.id)?.status || "") || (await outputDeleted(current))) return;
            await archiveGenerationOutput(current.id, current.outputStorageKey, {
                kind: "audio",
                title: `${current.input.mode === "design" ? "音色设计" : "音色克隆"} · ${current.input.text.slice(0, 24)}`,
                coverUrl: "",
                tags: ["音工坊", current.input.mode === "design" ? "音色设计" : "音色克隆"],
                source: "音工坊",
                data: audio,
                metadata: {
                    source: "voice-studio",
                    generationId: current.id,
                    outputId: current.outputStorageKey,
                    taskId: current.task.id,
                    model: current.input.mode === "design" ? "qwen3-tts-voice-design" : "qwen3-tts-voice-clone",
                    prompt: current.input.text,
                    mode: current.input.mode,
                },
            });
            if (await outputDeleted(current)) return;
            await voiceGenerationLogs.update(current.id, { audio, status: "success", remoteCompleted: true, completedAt: Date.now(), progress: 100, resumeAvailable: false, cancelRequested: false, error: undefined });
        } catch (error) {
            if (["cancelled", "failed"].includes(voiceGenerationLogs.get(current.id)?.status || "")) return;
            if (error instanceof VoiceTaskError && error.status === "deleted") {
                await markMediaDeleted(current.outputStorageKey);
                await outputDeleted(current);
                return;
            }
            const terminal = !attempted || (error instanceof VoiceTaskError && error.terminal);
            await voiceGenerationLogs.update(current.id, { status: terminal ? (error instanceof VoiceTaskError && error.status === "cancelled" ? "cancelled" : "failed") : "interrupted", resumeAvailable: !terminal, error: voiceError(error) });
        } finally {
            polling.delete(current.id);
        }
    });
}
export function cancelVoiceGeneration(id: string): Promise<void> {
    const existing = cancelling.get(id);
    if (existing) return existing;
    const pending = (async () => {
        const log = voiceGenerationLogs.get(id);
        if (!log || ["success", "failed", "cancelled"].includes(log.status)) return;
        await voiceGenerationLogs.update(id, { cancelRequested: true });
        if (!log.submissionAttempted) {
            await voiceGenerationLogs.update(id, { status: "cancelled", resumeAvailable: false, cancelRequested: false, error: undefined });
            return;
        }
        try {
            const result: VoiceTask = await cancelVoiceTask(log.task.id);
            if (voiceGenerationLogs.get(id)?.status === "success") return;
            if (result.status === "cancelled" || result.status === "failed") {
                await voiceGenerationLogs.update(id, { status: result.status, resumeAvailable: false, cancelRequested: false, error: result.status === "failed" ? (typeof result.error === "string" ? result.error : result.error?.message) : undefined });
                polling.get(id)?.abort("confirmed-cancel");
            } else {
                await voiceGenerationLogs.update(id, { cancelRequested: result.status !== "completed", resumeAvailable: true, error: result.status === "completed" ? undefined : "已请求停止，等待网关确认；任务仍可继续查询。" });
                void runVoiceGeneration(voiceGenerationLogs.get(id)!, true).catch(() => undefined);
            }
        } catch (error) {
            const latest = voiceGenerationLogs.get(id);
            if (latest && !["success", "cancelled", "failed"].includes(latest.status)) await voiceGenerationLogs.update(id, { cancelRequested: false, resumeAvailable: true, error: `停止失败：${voiceError(error)}。已保留原任务，可继续查询。` });
            throw error;
        }
    })().finally(() => {
        cancelling.delete(id);
    });
    cancelling.set(id, pending);
    return pending;
}
