import { useCallback, useEffect, useRef, useState } from "react";
import { App } from "antd";

import { useDramaDraft } from "@/lib/drama/use-drama-draft";
import { useEffectiveConfig, useConfigStore, activePromptCloudApi, type AiConfig } from "@/stores/use-config-store";
import { isDramaNotFound } from "@/lib/drama/navigation";
import { dramaCloudMissingMessage, getDrama, saveDrama, type DramaAsset, type DramaAssetKind, type DramaEngine, type DramaGenerateInput, type DramaGenerateResult, type DramaProject, type DramaShot } from "@/services/api/drama";
import { collectShotReferences, generateShotVideo, pendingShotVideoTask, shotVideoTaskConfig } from "@/lib/drama/generation";
import { cancelVideoGenerationTask, isVideoTaskFailed, VideoTaskError } from "@/services/api/video";
import { deleteStoredImages } from "@/services/image-storage";
import { deleteStoredMedia } from "@/services/file-storage";
import { needsAutomaticDramaModel, needsDramaModel, type DramaPipelineStages } from "@/lib/drama/pipeline";
import { dramaActivityKey, emptyDramaActivity, interruptDramaActivity, readDramaActivity, saveDramaActivity, type DramaActivity, type DramaGenerationState } from "@/lib/drama/generation-progress";
import {
    canResumeDramaJob, cancelDramaJob, clearDramaJobReceipt, createDramaJob, DRAMA_BACKGROUND_UPGRADE, DramaJobRequestError,
    dramaJobStatusLabel, ensureDramaJobSupport, getDramaJob, isActiveDramaJob, listDramaJobs, migrateDramaJobMedia,
    prepareDramaJob, readDramaJobReceipt, resumeDramaJob, saveDramaJobReceipt,
    type DramaJob, type DramaJobInputs, type DramaJobKind, type DramaJobReceipt,
} from "@/services/api/drama-jobs";

/** 只在明确删除或旧视频结果成功替换后清理浏览器媒体；迁移不删除原文件。 */
function dropOldMedia(keys: Array<string | undefined>) {
    const live = keys.filter((key): key is string => Boolean(key));
    const images = live.filter((key) => key.startsWith("image:"));
    const media = live.filter((key) => !key.startsWith("image:"));
    if (images.length) void deleteStoredImages(images).catch(() => undefined);
    if (media.length) void deleteStoredMedia(media).catch(() => undefined);
}
export type DramaMediaMode = { image: boolean; video: boolean };
export type DramaPipelineInput = {
    idea: string; chapterCount: number; targetWords: number; targetShotCount: number;
    automatic?: boolean; stages?: DramaPipelineStages; shotSettings: { imageModel: string; videoModel: string }; engine: DramaEngine;
};
export type DramaController = ReturnType<typeof useDramaProject>;
const textLabels = { novel: "生成故事设定与章节", chapters: "重排章节", write: "写正文", assets: "抽取素材", h3plan: "生成 H3 草案", locks: "生成锁定表", storyboard: "生成分镜", h3: "编译 H3 提示词" };
const jobLabel = (job: Pick<DramaJob, "kind" | "input">) => job.kind === "text" ? textLabels[(job.input as DramaGenerateInput).step] : ({ "shot-media": "镜头媒体生成", "asset-media": "素材媒体生成", merge: "成片合成", pipeline: "Agent 创作流水线" })[job.kind];

/** 页面只负责提交与订阅；只有历史单镜 videoTask 仍由兼容续查器保存结果。 */
export function useDramaProject(projectId: string) {
    const config = useEffectiveConfig();
    const { message } = App.useApp();
    const [project, setProject] = useState<DramaProject | null>(null);
    const [loading, setLoading] = useState(true);
    const [notFound, setNotFound] = useState(false);
    const [error, setErrorState] = useState("");
    const [busy, setBusy] = useState("");
    const [running, setRunningState] = useState(false);
    const [progress, setProgressState] = useState("");
    const [log, setLog] = useState<string[]>([]);
    const [generation, setGenerationState] = useState<DramaGenerationState | null>(null);
    const [lastJob, setLastJob] = useState<DramaJob | null>(null);
    const [jobHistory, setJobHistory] = useState<DramaJob[]>([]);
    const [activeJob, setActiveJob] = useState<DramaJob | null>(null);
    const [submission, setSubmission] = useState<DramaJobReceipt | null>(null);
    const [preparing, setPreparing] = useState(false);
    const [jobsReady, setJobsReady] = useState(false);
    const [stopping, setStopping] = useState(false);
    const [unsavedPatch, setUnsavedPatch] = useDramaDraft<Partial<DramaProject>>(projectId, "pending.patch", {});
    const activityKey = dramaActivityKey(config.baseUrl, projectId);
    const activityRef = useRef<{ key: string; data: DramaActivity }>({ key: activityKey, data: emptyDramaActivity() });
    const projectRef = useRef<DramaProject | null>(null);
    const scopeRef = useRef({ id: projectId, key: activityKey, active: true });
    const abortRef = useRef<AbortController | null>(null);
    const pollAbortRef = useRef<AbortController | null>(null);
    const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pollRevision = useRef(0);
    const loadRevision = useRef(0);
    const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
    const revision = useRef(0);
    const pendingSaves = useRef(0);
    const activeJobRef = useRef<DramaJob | null>(null);
    const lastJobRef = useRef<DramaJob | null>(null);
    const receiptRef = useRef<DramaJobReceipt | null>(null);
    const preparingRef = useRef(false);
    const jobsReadyRef = useRef(false);
    const runningRef = useRef(false);
    const stoppingRef = useRef(false);
    const resumedVideoTasks = useRef(new Set<string>());
    const currentScope = useCallback(() => scopeRef.current.active && scopeRef.current.key === activityKey, [activityKey]);

    const recordActivity = useCallback((patch: Partial<DramaActivity>) => {
        if (!currentScope()) return;
        const data = { ...activityRef.current.data, ...patch, updatedAt: Date.now() };
        data.active = runningRef.current;
        activityRef.current.data = data;
        // 后台日志以 job.logs 为准，不写入会裁剪到 200 条的旧页面活动缓存。
        if (!lastJobRef.current && !receiptRef.current) saveDramaActivity(activityKey, data);
    }, [activityKey, currentScope]);
    const setProgress = useCallback((value: string) => { if (currentScope()) { recordActivity({ progress: value }); setProgressState(value); } }, [currentScope, recordActivity]);
    const setError = useCallback((value: string) => { if (currentScope()) { recordActivity({ error: value }); setErrorState(value); } }, [currentScope, recordActivity]);
    const setRunning = useCallback((value: boolean) => { if (currentScope()) { runningRef.current = value; setRunningState(value); recordActivity({}); } }, [currentScope, recordActivity]);
    const appendLog = useCallback((line: string, at = new Date().toISOString()) => {
        if (!currentScope()) return;
        const stamp = new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
        const lines = [...activityRef.current.data.log, `[${stamp}] ${line}`];
        recordActivity({ log: lines }); setLog(lines);
    }, [currentScope, recordActivity]);
    const apply = useCallback((next: DramaProject) => {
        if (!currentScope() || next.id !== projectId) return;
        const previous = projectRef.current;
        // version 是文档格式版本；结果新旧由服务端 updatedAt 判定。
        if (previous && Date.parse(next.updatedAt) < Date.parse(previous.updatedAt)) return;
        projectRef.current = next; setProject(next);
    }, [currentScope, projectId]);
    const rememberReceipt = useCallback((value: DramaJobReceipt | null) => {
        if (!currentScope()) return;
        receiptRef.current = value; setSubmission(value);
    }, [currentScope]);
    const applyJob = useCallback((job: DramaJob) => {
        if (!currentScope() || job.projectId !== projectId) return;
        const previous = lastJobRef.current;
        if (previous?.id === job.id && Date.parse(job.updatedAt) < Date.parse(previous.updatedAt)) return;
        const active = isActiveDramaJob(job);
        lastJobRef.current = job; activeJobRef.current = active ? job : null;
        setLastJob(job); setActiveJob(active ? job : null);
        setRunning(active); setBusy(active && job.kind === "text" ? jobLabel(job) : "");
        setProgress(`${dramaJobStatusLabel(job.status)} · ${job.message || job.phase}${job.progress.total ? ` · ${job.progress.completed}/${job.progress.total}` : ""}`);
        const lines = job.logs.map((entry) => `[${new Date(entry.at).toLocaleTimeString("zh-CN", { hour12: false })}] ${entry.message}`);
        activityRef.current.data.log = lines; setLog(lines);
        setGenerationState(job.kind === "text" ? {
            engine: (job.input as DramaGenerateInput).engine || projectRef.current?.settings.engine || "local",
            step: (job.input as DramaGenerateInput).step, label: jobLabel(job), phase: job.phase, message: job.message,
            startedAt: Date.parse(job.createdAt), elapsedMs: Math.max(0, Date.parse(job.updatedAt) - Date.parse(job.createdAt)),
            status: active ? "running" : job.status === "completed" ? "succeeded" : job.status === "cancelled" ? "stopped" : "failed",
        } : null);
        setError(job.error || "");
        const saved = readDramaJobReceipt(config, projectId);
        if (saved?.id === job.id) {
            if (active) {
                const accepted = { ...saved, stage: "accepted" as const };
                try { saveDramaJobReceipt(config, projectId, accepted); } catch { /* 已接受的任务仍可从服务端列表恢复。 */ }
                rememberReceipt(accepted);
            } else { clearDramaJobReceipt(config, projectId, job.id); rememberReceipt(null); }
        }
    }, [currentScope, projectId, config, rememberReceipt, setRunning, setProgress, setError]);

    const refreshJobs = useCallback(async (signal?: AbortSignal) => {
        const scope = scopeRef.current;
        const request = ++pollRevision.current;
        const rev = revision.current;
        const current = () => scope.active && scopeRef.current === scope && currentScope() && request === pollRevision.current && !signal?.aborted;
        const listed = await listDramaJobs(config, projectId, signal);
        if (!current() || preparingRef.current) return;
        jobsReadyRef.current = true; setJobsReady(true);
        setJobHistory([...listed.jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
        // 正在排队保存的本地编辑由保存响应回灌，不能被轮询的整项目覆盖。
        if (revision.current === rev && !pendingSaves.current && !preparingRef.current) apply(listed.project);
        const receipt = readDramaJobReceipt(config, projectId);
        const pending = receipt && receipt.stage !== "preparing" ? receipt : null;
        const known = pending ? listed.jobs.find((job) => job.id === pending.id) : undefined;
        const newest = [...listed.jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        if (listed.active) applyJob(listed.active);
        else if (known || newest) applyJob((known || newest)!);
        else if (!pending) {
            activeJobRef.current = null; setActiveJob(null);
            if (lastJobRef.current) { lastJobRef.current = null; setLastJob(null); setRunning(false); setBusy(""); }
        }
        if (pending && !known && listed.active?.id !== pending.id) {
            rememberReceipt(pending);
            try {
                const result = await getDramaJob(config, projectId, pending.id, signal);
                if (!current()) return;
                if (revision.current === rev && !pendingSaves.current && !preparingRef.current) apply(result.project);
                if (!listed.active || listed.active.id === result.job.id) applyJob(result.job);
                else if (!isActiveDramaJob(result.job)) { clearDramaJobReceipt(config, projectId, pending.id); rememberReceipt(null); }
            } catch (cause) {
                if (!current()) return;
                const text = cause instanceof DramaJobRequestError && cause.status === 404
                    ? `尚未查到任务 ${pending.id}；提交结果未知，仅继续 GET 查询，不会重新提交`
                    : `任务状态待确认：${cause instanceof Error ? cause.message : String(cause)}；不会重新提交`;
                setError(text);
                if (!listed.active) setProgress(text);
            }
        }
    }, [config, projectId, currentScope, apply, applyJob, rememberReceipt, setRunning, setProgress, setError]);

    const startPolling = useCallback(() => {
        if (pollTimer.current) clearTimeout(pollTimer.current);
        pollAbortRef.current?.abort();
        const controller = new AbortController();
        pollAbortRef.current = controller;
        const scope = scopeRef.current;
        const tick = async () => {
            if (!scope.active || scopeRef.current !== scope || controller.signal.aborted) return;
            try { await refreshJobs(controller.signal); }
            catch (cause) { if (!controller.signal.aborted && scope.active && scopeRef.current === scope) setError(`后台状态暂不可用：${cause instanceof Error ? cause.message : String(cause)}；后台任务不会因离线停止`); }
            if (!controller.signal.aborted && scope.active && scopeRef.current === scope) pollTimer.current = setTimeout(() => void tick(), 2000);
        };
        pollTimer.current = setTimeout(() => void tick(), 2000);
    }, [refreshJobs, setError]);
    const load = useCallback(async () => {
        const scope = scopeRef.current;
        const request = ++loadRevision.current;
        const rev = revision.current;
        const current = () => scope.active && scopeRef.current === scope && currentScope() && request === loadRevision.current;
        if (!current()) return;
        setLoading(true); setNotFound(false);
        try {
            const next = await getDrama(config, projectId);
            if (!current()) return;
            if (revision.current === rev && !pendingSaves.current && !preparingRef.current) apply(next);
            resumedVideoTasks.current.clear();
            try {
                await ensureDramaJobSupport(config);
                if (!current()) return;
                await refreshJobs();
                if (current()) startPolling();
            } catch (cause) {
                if (!current()) return;
                // 旧网关仍可续查已有 videoTask，但新任务明确要求升级，绝不回退旧生成链。
                if (cause instanceof Error && cause.message === DRAMA_BACKGROUND_UPGRADE) { jobsReadyRef.current = true; setJobsReady(true); }
                setError(cause instanceof Error ? cause.message : String(cause));
            }
        } catch (cause) {
            if (current()) { setNotFound(isDramaNotFound(cause)); setError(cause instanceof Error ? cause.message : String(cause)); }
        } finally { if (current()) setLoading(false); }
    }, [config, projectId, currentScope, apply, refreshJobs, startPolling, setError]);

    useEffect(() => {
        const scope = { id: projectId, key: activityKey, active: true };
        scopeRef.current = scope;
        projectRef.current = null; saveQueue.current = Promise.resolve(); revision.current = 0; pendingSaves.current = 0;
        resumedVideoTasks.current.clear(); stoppingRef.current = false; preparingRef.current = false;
        activeJobRef.current = null; lastJobRef.current = null; jobsReadyRef.current = false;
        const saved = readDramaJobReceipt(config, projectId);
        const restored = saved ? emptyDramaActivity() : readDramaActivity(activityKey);
        activityRef.current = { key: activityKey, data: restored };
        receiptRef.current = saved; runningRef.current = false;
        setProject(null); setNotFound(false); setBusy(""); setRunningState(false); setLastJob(null); setJobHistory([]); setActiveJob(null);
        setPreparing(false); setStopping(false); setJobsReady(false); setSubmission(saved);
        setProgressState(saved?.stage === "preparing" ? "上次媒体准备未完成，后台任务尚未提交；请重新点击生成" : saved ? "正在查询原任务 ID，尚未确认后台状态" : restored.progress);
        setGenerationState(restored.generation); setLog(restored.log); setErrorState(restored.error);
        if (projectId) void load();
        const leave = () => {
            if (!scope.active) return;
            if (!lastJobRef.current && !receiptRef.current) {
                const snapshot = interruptDramaActivity(activityRef.current.data);
                if (projectRef.current?.shots.some((shot) => pendingShotVideoTask(shot))) snapshot.progress = "视频任务 ID 已保留；重新进入项目后只续查";
                saveDramaActivity(activityKey, snapshot);
            }
            scope.active = false;
            abortRef.current?.abort("page-leave"); abortRef.current = null;
            pollAbortRef.current?.abort("page-leave"); pollAbortRef.current = null;
            if (pollTimer.current) clearTimeout(pollTimer.current);
            pollTimer.current = null;
        };
        const pageShow = (event: PageTransitionEvent) => {
            if (!event.persisted) return;
            scope.active = true; preparingRef.current = false; setPreparing(false);
            runningRef.current = false; setRunningState(false); setBusy("");
            rememberReceipt(readDramaJobReceipt(config, projectId));
            void load();
        };
        window.addEventListener("pagehide", leave); window.addEventListener("pageshow", pageShow);
        return () => { window.removeEventListener("pagehide", leave); window.removeEventListener("pageshow", pageShow); leave(); };
        // 同一网关的模型设置变化不重置当前订阅；切换端点或项目则隔离旧请求。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activityKey]);

    const serverMutationBlocked = useCallback(() => Boolean(activeJobRef.current || (receiptRef.current && receiptRef.current.stage !== "preparing")), []);
    const patch = useCallback((partial: Partial<DramaProject>) => {
        const base = projectRef.current;
        const scope = scopeRef.current;
        if (!base || !currentScope()) return Promise.reject(new Error("项目已离开，编辑草稿保留，未确认保存"));
        setUnsavedPatch((saved) => ({ ...saved, ...partial }));
        if (!jobsReadyRef.current || preparingRef.current || serverMutationBlocked()) {
            const cause = new Error("后台任务进行中或提交状态待确认，暂不保存服务端修改；请保留本地草稿并等待任务结束");
            setError(cause.message);
            const rejected = Promise.reject<DramaProject>(cause); void rejected.catch(() => undefined); return rejected;
        }
        const current = () => scope.active && scopeRef.current === scope;
        const rev = ++revision.current;
        pendingSaves.current++;
        apply({ ...base, ...partial });
        const saving = saveQueue.current.catch(() => undefined).then(() => {
            if (!current()) throw new Error("项目已离开，编辑草稿保留，尚未提交保存");
            if (serverMutationBlocked()) throw new Error("后台任务已启动，已阻止过期编辑覆盖后台结果");
            return saveDrama(config, projectId, partial);
        }).then((saved) => {
            if (!current()) throw new Error("项目已离开，保存结果需重新查询；编辑草稿保留");
            if (saved) {
                if (revision.current === rev) apply(saved);
                setUnsavedPatch((draft) => {
                    const next = { ...draft };
                    for (const key of Object.keys(partial) as Array<keyof DramaProject>) if (JSON.stringify(next[key]) === JSON.stringify(partial[key])) delete next[key];
                    return next;
                });
            }
            return saved;
        })
            .finally(() => { if (scopeRef.current === scope) pendingSaves.current--; });
        saveQueue.current = saving;
        void saving.catch((cause) => { if (current()) setError(cause instanceof Error ? cause.message : String(cause)); });
        return saving;
    }, [apply, config, projectId, currentScope, serverMutationBlocked, setError]);
    const updateShot = useCallback((shotId: string, shotPatch: Partial<DramaShot>) => {
        const base = projectRef.current;
        return base ? patch({ shots: base.shots.map((shot) => shot.id === shotId ? { ...shot, ...shotPatch } : shot) }) : Promise.resolve();
    }, [patch]);

    const submit = useCallback(async <K extends DramaJobKind>(kind: K, input: DramaJobInputs[K], signal?: AbortSignal) => {
        const scope = scopeRef.current;
        const current = () => scope.active && scopeRef.current === scope && currentScope();
        if (!projectRef.current || !current()) return;
        if (preparingRef.current || runningRef.current || abortRef.current || serverMutationBlocked()) { setError("已有后台任务或待确认提交，请先查询原任务状态"); return; }
        preparingRef.current = true; pollRevision.current++; setPreparing(true); setError(""); setProgress("准备后台任务（尚未提交）");
        const controller = new AbortController(); abortRef.current = controller;
        const onAbort = () => controller.abort("stop-waiting");
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
        const check = () => { if (!current() || controller.signal.aborted) throw new DOMException("准备已停止", "AbortError"); };
        let receipt: DramaJobReceipt | null = null;
        try {
            await saveQueue.current; check();
            const automatic = kind === "pipeline" && (input as DramaPipelineInput).automatic === true;
            await ensureDramaJobSupport(config, controller.signal, automatic); check();
            const listed = await listDramaJobs(config, projectId, controller.signal); check();
            jobsReadyRef.current = true; setJobsReady(true); apply(listed.project);
            if (listed.active) { applyJob(listed.active); throw new Error("网关已有后台任务，请先等待或停止该任务"); }
            const stored = readDramaJobReceipt(config, projectId);
            if (stored && stored.stage !== "preparing") { rememberReceipt(stored); throw new Error("提交状态待确认，请先查询原任务 ID"); }
            if (automatic) {
                const history = [...listed.jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
                const latestAutomatic = history.find((job) => job.kind === "pipeline" && (job.input as DramaPipelineInput).automatic === true);
                const interrupted = history.find((job) => {
                    const checkpoint = job.checkpoint as { media?: { started?: boolean; patch?: unknown } } | undefined;
                    return canResumeDramaJob(job) && checkpoint?.media?.started;
                }) || (canResumeDramaJob(latestAutomatic) ? latestAutomatic : undefined);
                if (interrupted) {
                    receipt = { id: interrupted.id, kind: interrupted.kind, input: interrupted.input, stage: "submitting" };
                    saveDramaJobReceipt(config, projectId, receipt); rememberReceipt(receipt);
                    setProgress("检测到未完成任务，按原任务 ID 继续，不重新生成已有结果");
                    const result = await resumeDramaJob(config, projectId, interrupted, controller.signal);
                    if (current()) { apply(result.project); applyJob(result.job); startPolling(); }
                    return result;
                }
            }
            receipt = prepareDramaJob(config, projectId, kind, input); rememberReceipt(receipt);
            await migrateDramaJobMedia(config, projectRef.current!, receipt, { signal: controller.signal, onProject: (value) => { if (current()) apply(value); }, onProgress: (value) => { if (current()) setProgress(value); } }); check();
            setProgress("正在提交后台任务，等待网关确认接收");
            rememberReceipt({ ...receipt, stage: "submitting" });
            const result = await createDramaJob(config, projectId, receipt, controller.signal);
            if (current()) { apply(result.project); applyJob(result.job); startPolling(); }
            return result;
        } catch (cause) {
            if (current()) {
                if (receipt && cause instanceof DramaJobRequestError && !cause.unknownOutcome) clearDramaJobReceipt(config, projectId, receipt.id);
                const saved = readDramaJobReceipt(config, projectId); rememberReceipt(saved);
                const uncertain = saved && saved.stage !== "preparing";
                setError(cause instanceof Error ? cause.message : String(cause));
                if (!activeJobRef.current) setProgress(uncertain ? "提交结果未知，仅查询原 ID，不会重新提交" : "后台任务尚未提交；已完成的媒体上传保留");
                if (uncertain || activeJobRef.current) startPolling();
            }
            return undefined;
        } finally {
            signal?.removeEventListener("abort", onAbort);
            if (current()) { preparingRef.current = false; setPreparing(false); }
            if (abortRef.current === controller) abortRef.current = null;
        }
    }, [config, projectId, currentScope, serverMutationBlocked, apply, applyJob, rememberReceipt, setError, setProgress, startPolling]);
    const generate = useCallback(async (input: DramaGenerateInput, options: { signal?: AbortSignal } = {}): Promise<DramaGenerateResult | undefined> => {
        const engine = input.engine || projectRef.current?.settings.engine || "local";
        const localStoryboard = input.step === "storyboard" && !input.legacy;
        const cloud = activePromptCloudApi(config);
        if (!localStoryboard && engine === "cloud" && !(cloud?.baseUrl?.trim() && cloud.apiKey?.trim() && cloud.model?.trim())) { setError(dramaCloudMissingMessage(config)); return; }
        const result = await submit("text", { ...input, engine }, options.signal);
        // 返回的是接收快照，不伪装成任务已完成；完成结果由后台 GET 同步。
        return result ? { project: result.project } : undefined;
    }, [config, setError, submit]);
    const runShotMedia = useCallback((shotIds: string[], mode: DramaMediaMode, options: { imageModel?: string; videoModel?: string; force?: boolean; signal?: AbortSignal } = {}) => {
        if (!shotIds.length) { message.warning("没有可生成的镜头"); return Promise.resolve(undefined); }
        return submit("shot-media", { shotIds: [...new Set(shotIds)], mode, imageModel: options.imageModel, videoModel: options.videoModel, force: options.force }, options.signal);
    }, [submit, message]);
    const runAssetMedia = useCallback((kind: DramaAssetKind, assetIds: string[], options: { force?: boolean; signal?: AbortSignal } = {}) => submit("asset-media", { kind, assetIds, force: options.force }, options.signal), [submit]);
    const mergeFilm = useCallback((chapterIds: string[], title?: string, options: { signal?: AbortSignal; fullClips?: boolean } = {}) => submit("merge", { chapterIds, title, fullClips: options.fullClips }, options.signal), [submit]);

    /** 兼容器只接管已保存的 videoTask，绝不生成新图片或新视频 ID。 */
    const resumeLegacyShotMedia = useCallback(async (shotIds: string[]) => {
        const scope = scopeRef.current;
        const current = () => scope.active && scopeRef.current === scope;
        if (!current() || abortRef.current || serverMutationBlocked() || preparingRef.current) return;
        const controller = new AbortController(); abortRef.current = controller; setRunning(true);
        try {
            for (const shotId of shotIds) {
                if (!current() || controller.signal.aborted || serverMutationBlocked()) break;
                const shot = projectRef.current?.shots.find((item) => item.id === shotId);
                const task = shot && pendingShotVideoTask(shot);
                if (!shot || !task) continue;
                try {
                    const video = await generateShotVideo(config, shot, { signal: controller.signal, onProgress: (text) => { if (current()) setProgress(`旧单镜视频续查 · ${shot.title} · ${text}`); } });
                    if (!current() || controller.signal.aborted) break;
                    const latest = projectRef.current?.shots.find((item) => item.id === shotId);
                    if (!latest || latest.videoTask?.id !== task.id || latest.videoTask.status === "cancelling") continue;
                    await updateShot(shotId, { videoStorageKey: video.storageKey, videoUrl: video.url, videoTask: { ...task, status: "completed", error: "" }, status: "done", error: "" });
                    if (latest.videoStorageKey !== video.storageKey) dropOldMedia([latest.videoStorageKey]);
                    appendLog(`${shot.title}：旧视频任务已完成`);
                } catch (cause) {
                    if (!current() || controller.signal.aborted) break;
                    const cancelled = (cause instanceof VideoTaskError && cause.status === "cancelled") || (task.status === "cancelling" && cause instanceof DOMException && cause.name === "AbortError");
                    const text = cause instanceof Error ? cause.message : String(cause);
                    await updateShot(shotId, { status: cancelled ? "cancelled" : "failed", error: text, videoTask: { ...task, status: cancelled ? "cancelled" : isVideoTaskFailed(cause) ? "failed" : task.status, error: text } }).catch(() => undefined);
                    appendLog(`${shot.title}：${text}（原任务 ID 保留，不会重发）`);
                }
            }
        } finally {
            if (abortRef.current === controller) abortRef.current = null;
            if (current() && !activeJobRef.current) { setRunning(false); setProgress("旧视频续查已结束；不自动继续其他阶段"); }
        }
    }, [config, serverMutationBlocked, updateShot, appendLog, setRunning, setProgress]);
    useEffect(() => {
        if (loading || !jobsReady || !project || project.id !== projectId || running || preparing || stoppingRef.current || abortRef.current || serverMutationBlocked()) return;
        const shots = project.shots.filter((shot) => { const task = pendingShotVideoTask(shot); return task && !resumedVideoTasks.current.has(task.id); });
        if (!shots.length) return;
        for (const shot of shots) resumedVideoTasks.current.add(shot.videoTask!.id);
        appendLog(`续查 ${shots.length} 个已保存的单镜视频任务；不重新提交，不恢复旧页面流水线`);
        void resumeLegacyShotMedia(shots.map((shot) => shot.id));
    }, [loading, jobsReady, project, projectId, running, preparing, serverMutationBlocked, resumeLegacyShotMedia, appendLog]);

    const stop = useCallback(async () => {
        if (stoppingRef.current || !currentScope()) return;
        const scope = scopeRef.current;
        const current = () => scope.active && scopeRef.current === scope;
        const jobId = activeJobRef.current?.id || (receiptRef.current?.stage !== "preparing" ? receiptRef.current?.id : undefined);
        stoppingRef.current = true; setStopping(true);
        try {
            if (jobId) {
                setProgress("正在请求停止，等待网关确认");
                const result = await cancelDramaJob(config, projectId, jobId);
                if (current()) { applyJob(result.job); startPolling(); }
                return;
            }
            // 未提交阶段只停止上传等待；不得把准备记录当成已运行的后台 job。
            abortRef.current?.abort("user-stop");
            if (preparingRef.current) { setProgress("已停止媒体准备，后台任务尚未提交"); return; }
            const pending = projectRef.current?.shots.filter((shot) => pendingShotVideoTask(shot)) || [];
            for (const shot of pending) {
                if (!current()) break;
                const task = shot.videoTask!;
                await updateShot(shot.id, { videoTask: { ...task, status: "cancelling" }, status: "running", error: "正在取消视频任务" });
                if (!current()) break;
                const result = await cancelVideoGenerationTask(shotVideoTaskConfig(task), task);
                if (!current()) break;
                const confirmed = ["cancelled", "completed", "failed"].includes(result.status);
                await updateShot(shot.id, { videoTask: { ...task, status: confirmed ? "cancelled" : "cancelling" }, status: confirmed ? "cancelled" : "running", error: confirmed ? "用户已停止视频任务" : "网关正在取消视频任务" });
            }
        } catch (cause) { if (current()) setError(`停止尚未确认：${cause instanceof Error ? cause.message : String(cause)}；保留原任务状态，可再次停止或查询`); }
        finally { if (current()) { stoppingRef.current = false; setStopping(false); } }
    }, [config, projectId, currentScope, applyJob, startPolling, setProgress, setError, updateShot]);
    const resume = useCallback(async () => {
        const job = lastJobRef.current;
        const scope = scopeRef.current;
        const current = () => scope.active && scopeRef.current === scope;
        if (!current() || !job || !canResumeDramaJob(job) || serverMutationBlocked() || preparingRef.current || abortRef.current) return;
        preparingRef.current = true; pollRevision.current++; setPreparing(true); setError("");
        const controller = new AbortController(); abortRef.current = controller;
        try {
            await saveQueue.current;
            if (!current() || controller.signal.aborted) return;
            await ensureDramaJobSupport(config, controller.signal);
            if (!current() || controller.signal.aborted) return;
            // 恢复请求也先保存原 ID，失联后只 GET，不自动再发 resume。
            const receipt: DramaJobReceipt = { id: job.id, kind: job.kind, input: job.input, stage: "submitting" };
            saveDramaJobReceipt(config, projectId, receipt); rememberReceipt(receipt);
            const result = await resumeDramaJob(config, projectId, job, controller.signal);
            if (current()) { apply(result.project); applyJob(result.job); startPolling(); }
        } catch (cause) {
            if (current()) {
                if (cause instanceof DramaJobRequestError && !cause.unknownOutcome) { clearDramaJobReceipt(config, projectId, job.id); rememberReceipt(null); }
                setError(`恢复请求未确认：${cause instanceof Error ? cause.message : String(cause)}`); startPolling();
            }
        } finally {
            if (current()) { preparingRef.current = false; setPreparing(false); }
            if (abortRef.current === controller) abortRef.current = null;
        }
    }, [config, projectId, serverMutationBlocked, rememberReceipt, apply, applyJob, startPolling, setError]);

    const runPipeline = useCallback((input: DramaPipelineInput) => {
        const cloud = activePromptCloudApi(config);
        const current = projectRef.current;
        const needsModel = current && (input.automatic ? needsAutomaticDramaModel(current) : input.stages && needsDramaModel(current, input.stages));
        if (input.engine === "cloud" && needsModel && !(cloud?.baseUrl?.trim() && cloud.apiKey?.trim() && cloud.model?.trim())) { setError(dramaCloudMissingMessage(config)); return Promise.resolve(undefined); }
        return submit("pipeline", input);
    }, [config, setError, submit]);

    const saveAssets = useCallback((kind: DramaAssetKind, list: DramaAsset[]) => {
        const base = projectRef.current; return base ? patch({ assets: { ...base.assets, [kind]: list } }) : Promise.resolve();
    }, [patch]);
    const clearAssetMedia = useCallback(async (kind: DramaAssetKind, assetId: string) => {
        const base = projectRef.current; const asset = base?.assets[kind].find((item) => item.id === assetId);
        if (!base || !asset) return;
        await patch({ assets: { ...base.assets, [kind]: base.assets[kind].map((item) => item.id === assetId ? { ...item, url: "", storageKey: "", status: "idle" as const, updatedAt: new Date().toISOString() } : item) } });
        dropOldMedia([asset.storageKey]);
    }, [patch]);
    const setEngine = useCallback((engine: DramaEngine) => {
        const base = projectRef.current; return base && base.settings.engine !== engine ? patch({ settings: { ...base.settings, engine } }) : Promise.resolve();
    }, [patch]);
    const openCloudSettings = useCallback(() => { useConfigStore.getState().openConfigDialog(false, "cloud-api"); }, []);
    const cloudApi = activePromptCloudApi(config);
    const cloudConfigured = Boolean(cloudApi?.baseUrl?.trim() && cloudApi.apiKey?.trim() && cloudApi.model?.trim());
    const mutationBlocked = !jobsReady || preparing || Boolean(activeJob) || Boolean(submission && submission.stage !== "preparing");
    return {
        config: config as AiConfig, effectiveConfig: config, project, loading, notFound, error,
        busy: busy || (preparing ? "准备后台任务" : ""), running, progress, log, generation,
        lastJob, jobHistory, activeJob, active: activeJob, submission, preparing, stopping, mutationBlocked,
        unsavedPatch, retryUnsaved: () => patch(unsavedPatch), discardUnsaved: () => setUnsavedPatch({}),
        load, refreshJobs, patch, updateShot, generate, runShotMedia, runAssetMedia, saveAssets, clearAssetMedia, mergeFilm, runPipeline,
        stop, resume, canResume: canResumeDramaJob(lastJob) && !mutationBlocked, setError, appendLog,
        cloudApi, cloudConfigured, setEngine, openCloudSettings,
        referencesFor: (shot: DramaShot) => projectRef.current ? collectShotReferences(projectRef.current, shot) : Promise.resolve([]),
    };
}
