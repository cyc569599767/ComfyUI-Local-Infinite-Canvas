import { ArrowLeft, ArrowRight, BookOpen, CheckSquare, ClipboardPaste, Download, FolderPlus, Fullscreen, History, LoaderCircle, Maximize2, Plus, SlidersHorizontal, Sparkles, Trash2, Upload, VideoIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { App, Button, Checkbox, Drawer, Empty, Image, Input, Modal, Tag, Typography } from "antd";
import localforage from "localforage";
import { nanoid } from "nanoid";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";

import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { createGenerationLogController, generationIsActive, generationStatusKey, recoverGenerationStatus, type GenerationStatus } from "@/lib/generation-log";
import { archiveGenerationOutput } from "@/lib/generation-log-assets";
import { LOCAL_ONLY } from "@/constant/app-mode";
import { BaseModelPicker, WorkflowModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { VideoSettingsPanel, normalizeVideoResolutionValue, normalizeVideoSizeValue, videoModeLabel, videoSizeLabel } from "@/components/video-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { videoModelForWorkflow, videoModelModePatch, videoWorkflowId, isNoVdnWorkflowId } from "@/lib/canvas/video-model-mode";
import { clampVideoSeconds, isCustomVideoSize } from "@/lib/media-size";
import { formatBytes, formatDuration } from "@/lib/image-utils";
import { resolveMediaUrl } from "@/services/file-storage";
import { resolveImageUrl, ensureImagePreview, getImagePreviewRevision, previewUrlFor, subscribeImagePreviews, uploadImage } from "@/services/image-storage";
import { cancelVideoGenerationTask, createVideoGenerationTask, pollVideoGenerationTask, readVideoTaskResumeInfo, storeGeneratedVideo, type VideoGenerationTask } from "@/services/api/video";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import { boolConfig, modelOptionLabel, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import type { ReferenceImage } from "@/types/image";
import i18n from "@/i18n";
import { MediaDeleteDialog } from "@/components/media-delete-dialog";
import type { MediaDeleteTarget } from "@/services/media-deletion";
import { isMediaDeleted } from "@/services/media-deletion-state";

type GeneratedVideo = {
    id: string;
    url: string;
    storageKey: string;
    durationMs: number;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

type GenerationResult = {
    id: string;
    status: "pending" | "success" | "failed";
    video?: GeneratedVideo;
    error?: string;
};

type GenerationLog = {
    id: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    size: string;
    resolution: string;
    seconds: string;
    status: GenerationStatus;
    task?: VideoGenerationTask;
    agentTaskId?: string;
    resumeAvailable?: boolean;
    cancelRequested?: boolean;
    video?: GeneratedVideo;
    error?: string;
};

type GenerationLogConfig = Pick<AiConfig, "model" | "videoModel" | "size" | "vquality" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark" | "videoMode">;

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;

const logStore = localforage.createInstance({ name: "infinite-canvas", storeName: "video_generation_logs" });
export const videoGenerationLogs = createGenerationLogController<GenerationLog>({
    read: readStoredLogs,
    write: (log) => logStore.setItem(log.id, serializeLog(log)),
    remove: (id) => logStore.removeItem(id),
});

export default function VideoPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const dragDepthRef = useRef(0);
    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [prompt, setPrompt] = useState("");
    const [references, setReferences] = useState<ReferenceImage[]>([]);
    const [referencePreview, setReferencePreview] = useState<ReferenceImage | null>(null);
    const [frameModeOverride, setFrameModeOverride] = useState<"first" | "last" | "both" | undefined>(undefined);
    const frameMode = frameModeOverride || (references.length >= 2 ? "both" : "first");
    const [results, setResults] = useState<GenerationResult[]>([]);
    const [recoveringVideo, setRecoveringVideo] = useState(false);
    const { logs, ready: logsReady, error: logStorageError } = useSyncExternalStore(videoGenerationLogs.subscribe, videoGenerationLogs.getSnapshot);
    const running = logs.some(generationIsActive);
    const [logsOpen, setLogsOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const startedAt = logs.find(generationIsActive)?.createdAt || 0;
    const [elapsedMs, setElapsedMs] = useState(0);
    const [selectedLogIds, setSelectedLogIds] = useState<string[]>([]);
    const [activeLogId, setActiveLogId] = useState<string | undefined>();
    const previewLog = logs.find((log) => log.id === activeLogId);
    const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const [referenceDragTarget, setReferenceDragTarget] = useState(false);
    const [autoRunToken, setAutoRunToken] = useState(0);
    const videoCommand = useWorkbenchAgentStore((state) => state.videoCommand);
    const clearVideoCommand = useWorkbenchAgentStore((state) => state.clearVideoCommand);
    const updateAgentTask = useWorkbenchAgentStore((state) => state.updateTask);
    const processedCommandRef = useRef(0);
    const agentTaskIdRef = useRef<string | undefined>(undefined);

    const model = effectiveConfig.videoModel || effectiveConfig.model;
    const canGenerate = Boolean(prompt.trim());

    useEffect(() => {
        if (!running || !startedAt) return;
        const timer = window.setInterval(() => setElapsedMs(Date.now() - startedAt), 1000);
        return () => window.clearInterval(timer);
    }, [running, startedAt]);

    useEffect(() => {
        void videoGenerationLogs
            .load()
            .then(async () => {
                for (const log of videoGenerationLogs.getSnapshot().logs) {
                    if (await isMediaDeleted(log.video?.storageKey)) continue;
                    const missingCompletedVideo = log.status === "success" && Boolean(log.video && !log.video.url && log.task && log.task.provider !== "plugin");
                    if (videoGenerationLogs.isRunning(log.id) || (!generationIsActive(log) && !missingCompletedVideo)) continue;
                    if (generationIsActive(log) && recoverGenerationStatus(log, Boolean(log.task && log.task.provider !== "plugin"), false) === "interrupted") {
                        await videoGenerationLogs.update(log.id, { status: "interrupted", error: i18n.t("workbench.videoInterrupted", { defaultValue: "页面刷新前未保存可恢复的视频任务 ID，无法确认远端结果；未自动重新提交。" }) });
                    } else {
                        void runVideoGeneration(log, buildVideoConfig({ ...effectiveConfig, ...log.config }, log.task?.model || log.model), true);
                    }
                }
                setActiveLogId(
                    (value) =>
                        value ||
                        videoGenerationLogs.getSnapshot().logs.find((log) => generationIsActive(log) || (log.status === "success" && log.video && !log.video.url && log.task && log.task.provider !== "plugin"))?.id ||
                        videoGenerationLogs.getSnapshot().logs[0]?.id,
                );
            })
            .catch(() => undefined);
    }, []);

    useEffect(() => {
        if (previewLog) setResults(videoLogResults(previewLog));
    }, [previewLog]);

    const addReferences = async (files?: FileList | null) => {
        const selectedFiles = Array.from(files || []);
        const unsupported = selectedFiles.filter((file) => !file.type.startsWith("image/"));
        if (unsupported.length) message.warning(t("videoWorkbench.unsupportedFiles"));
        const imageFiles = selectedFiles.filter((file) => file.type.startsWith("image/")).slice(0, 7 - references.length);
        const nextReferences = await Promise.all(
            imageFiles.map(async (file) => {
                const image = await uploadImage(file);
                return { id: nanoid(), name: file.name, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey };
            }),
        );
        setReferences((value) => [...value, ...nextReferences].slice(0, 7));
    };

    const handleReferenceDragEnter = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        dragDepthRef.current += 1;
        if (event.dataTransfer.types.includes("Files")) setReferenceDragTarget(true);
    };

    const handleReferenceDragLeave = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (!dragDepthRef.current) setReferenceDragTarget(false);
    };

    const handleReferenceDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        dragDepthRef.current = 0;
        setReferenceDragTarget(false);
        void addReferences(event.dataTransfer.files);
    };

    const addReferencesFromClipboard = async () => {
        try {
            const items = await navigator.clipboard.read();
            const blobs = await Promise.all(items.flatMap((item) => item.types.filter((type) => type.startsWith("image/")).map((type) => item.getType(type))));
            if (!blobs.length) {
                message.error(t("videoWorkbench.clipboardEmpty"));
                return;
            }
            const nextReferences = await Promise.all(
                blobs.slice(0, 7 - references.length).map(async (blob, index) => {
                    const image = await uploadImage(blob);
                    return { id: nanoid(), name: `clipboard-${index + 1}.png`, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey };
                }),
            );
            setReferences((value) => [...value, ...nextReferences].slice(0, 7));
            message.success(t("videoWorkbench.clipboardAdded", { count: nextReferences.length }));
        } catch {
            message.error(t("videoWorkbench.clipboardEmpty"));
        }
    };
    const generate = async () => {
        const agentTaskId = agentTaskIdRef.current;
        agentTaskIdRef.current = undefined;
        const snapshot = buildRequestSnapshot();
        if (!snapshot) {
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: t("videoWorkbench.invalidParams") });
            return;
        }
        if (!logsReady || videoGenerationLogs.getSnapshot().logs.some(generationIsActive)) return;
        setElapsedMs(0);
        const log = buildLog({ prompt: snapshot.text, model, config: snapshot.config, references: snapshot.references, durationMs: 0, status: "queued" });
        log.agentTaskId = agentTaskId;
        setActiveLogId(log.id);
        await runVideoGeneration(log, snapshot.config);
    };

    // Handle video-generation commands from the Agent panel by setting the prompt and optionally starting generation.
    useEffect(() => {
        if (!videoCommand || videoCommand.nonce === processedCommandRef.current) return;
        processedCommandRef.current = videoCommand.nonce;
        clearVideoCommand();
        if (typeof videoCommand.prompt === "string") setPrompt(videoCommand.prompt);
        if (videoCommand.run && running) {
            if (videoCommand.taskId) updateAgentTask(videoCommand.taskId, { status: "failed", error: t("videoWorkbench.busy") });
            return;
        }
        if (videoCommand.run) {
            agentTaskIdRef.current = videoCommand.taskId;
            setAutoRunToken((value) => value + 1);
        }
    }, [videoCommand, clearVideoCommand, running, updateAgentTask]);

    useEffect(() => {
        if (!autoRunToken) return;
        void generate();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoRunToken]);

    const buildRequestSnapshot = () => {
        const text = prompt.trim();
        if (!text) {
            message.error(t("videoWorkbench.promptRequired"));
            return null;
        }
        if (!isAiConfigReady(effectiveConfig, model)) {
            message.warning(t("workbench.configFirst"));
            openConfigDialog(true);
            return null;
        }
        return { text, config: buildVideoConfig(effectiveConfig, model, frameMode), references: [...references] };
    };

    const retryResult = () => {
        if (previewLog?.resumeAvailable && previewLog.task) {
            void runVideoGeneration(previewLog, buildVideoConfig({ ...effectiveConfig, ...previewLog.config }, previewLog.task.model), true);
        } else void generate();
    };

    const recoverMissingVideo = async () => {
        if (await isMediaDeleted(previewLog?.video?.storageKey)) {
            message.warning("此素材文件已被明确删除，不能重新取回；如需恢复请从备份手动导入。");
            return;
        }
        if (!previewLog?.task || previewLog.task.provider === "plugin") {
            message.error(t("videoWorkbench.videoMissingNoTask", { defaultValue: "这条结果没有可查询的视频任务 ID，无法重新取回。" }));
            return;
        }
        setRecoveringVideo(true);
        try {
            await runVideoGeneration(previewLog, buildVideoConfig({ ...effectiveConfig, ...previewLog.config }, previewLog.task.model), true);
            const latest = videoGenerationLogs.get(previewLog.id);
            if (!latest?.video?.url) throw new Error(latest?.error || t("videoWorkbench.videoMissingNotReady", { defaultValue: "视频任务尚未返回可读取的结果，请稍后再试。" }));
            message.success(t("videoWorkbench.videoRecovered", { defaultValue: "已重新取回视频，未重新生成。" }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setRecoveringVideo(false);
        }
    };

    const downloadVideo = (video: GeneratedVideo) => {
        saveAs(video.url, "video.mp4");
    };

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        if (payload.kind === "text") {
            setPrompt(payload.content);
        } else if (payload.kind === "image") {
            const stored = await uploadImage(payload.dataUrl);
            setReferences((value) => [...value, { id: nanoid(), name: payload.title, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey }].slice(0, 7));
        }
        setAssetPickerOpen(false);
    };

    const createSession = () => {
        setPrompt("");
        setReferences([]);
        setResults([]);
        setElapsedMs(0);
        setSelectedLogIds([]);
        setActiveLogId(undefined);
    };

    const deletionLogs = logs.filter(log => selectedLogIds.includes(log.id));
    const deletionTargets: MediaDeleteTarget[] | null = deleteConfirmOpen ? deletionLogs.flatMap(log => log.video ? [{ kind: "video" as const, storageKey: log.video.storageKey, url: log.video.url, label: log.title, taskId: log.task?.provider === "openai" ? log.task.id : undefined }] : []) : null;
    const checkDeletion = () => {
        if (deletionLogs.some(log => generationIsActive(log) || videoGenerationLogs.isRunning(log.id) || log.resumeAvailable)) throw new Error("生成或恢复中的记录不能删除，请先停止任务。");
    };
    const deleteSelectedLogs = async () => {
        await videoGenerationLogs.remove(selectedLogIds);
        if (previewLog && selectedLogIds.includes(previewLog.id)) {
            setActiveLogId(undefined);
            setResults([]);
        }
        setSelectedLogIds([]);
        setDeleteConfirmOpen(false);
    };

    const previewGenerationLog = (log: GenerationLog) => {
        setActiveLogId(log.id);
        setLogsOpen(false);
        setPrompt(log.prompt);
        setReferences(log.references || []);
        if (log.config.videoModel || log.model) updateConfig("videoModel", log.config.videoModel || log.model);
        if (log.config.size) updateConfig("size", log.config.size);
        if (log.config.vquality) updateConfig("vquality", log.config.vquality);
        if (log.config.videoSeconds) updateConfig("videoSeconds", log.config.videoSeconds);
        if (log.config.videoGenerateAudio) updateConfig("videoGenerateAudio", log.config.videoGenerateAudio);
        if (log.config.videoWatermark) updateConfig("videoWatermark", log.config.videoWatermark);
        if (log.config.videoMode) updateConfig("videoMode", log.config.videoMode);
        setResults(videoLogResults(log));
    };

    return (
        <div className="flex h-full flex-col overflow-hidden app-page">
            <main className="grid min-h-0 flex-1 grid-cols-1 gap-2 overflow-hidden p-2 lg:grid-cols-[240px_minmax(0,1fr)] xl:grid-cols-[280px_minmax(0,1fr)]">
                <aside className="app-panel hidden min-h-0 overflow-hidden lg:flex lg:flex-col">
                    <LogPanel
                        logs={logs}
                        selectedLogIds={selectedLogIds}
                        activeLogId={previewLog?.id}
                        onSelectedLogIdsChange={setSelectedLogIds}
                        onCreateSession={createSession}
                        onDeleteSelected={() => setDeleteConfirmOpen(true)}
                        onPreviewLog={previewGenerationLog}
                    />
                </aside>

                <section className="app-workbench-columns">
                    <div className="app-panel app-workbench-panel">
                        <div className="app-panel-heading" data-fixed-title>
                            <h1 className="app-page-title">{t("videoWorkbench.title")}</h1>
                            <div className="app-header-actions">
                                {previewLog && generationIsActive(previewLog) ? <Button danger size="small" disabled={previewLog.cancelRequested} onClick={() => void videoGenerationLogs.update(previewLog.id, { cancelRequested: true }).catch(() => undefined)}>{t("common.cancel")}</Button> : null}
                                <Button data-execute-action type="primary" size="small" icon={<Sparkles className="size-4" />} loading={running} disabled={!canGenerate || running || !logsReady || Boolean(logStorageError)} onClick={() => void generate()}>{t("workbench.generate")}</Button>
                                <div className="flex gap-1 lg:hidden">
                                <Button icon={<History className="size-4" />} onClick={() => setLogsOpen(true)}>
                                    {t("workbench.logs")}
                                </Button>
                                <Button icon={<SlidersHorizontal className="size-4" />} onClick={() => setSettingsOpen(true)}>
                                    {t("workbench.settings")}
                                </Button>
                                </div>
                            </div>
                        </div>

                        <div className="app-scroll-body thin-scrollbar space-y-2.5" data-scroll-body>
                            <div>
                                <div className="mb-2 flex items-center justify-between gap-3">
                                    <span className="text-base font-semibold">{t("workbench.prompt")}</span>
                                    <div className="flex gap-2">
                                        {!LOCAL_ONLY ? (
                                            <Button size="small" icon={<BookOpen className="size-3.5" />} onClick={() => setPromptDialogOpen(true)}>
                                                {t("workbench.viewPrompts")}
                                            </Button>
                                        ) : null}
                                        <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => setAssetPickerOpen(true)}>
                                            {t("workbench.viewAssets")}
                                        </Button>
                                    </div>
                                </div>
                                <Input.TextArea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={5} placeholder={t("videoWorkbench.promptPlaceholder")} />
                            </div>

                            <div className="min-w-0">
                                <div className="mb-2 flex items-center justify-between gap-3">
                                    <span className="text-sm font-semibold">{t("videoWorkbench.references")}</span>
                                    <div className="flex gap-2">
                                        <Button size="small" icon={<ClipboardPaste className="size-3.5" />} onClick={() => void addReferencesFromClipboard()}>
                                            {t("workbench.clipboard")}
                                        </Button>
                                        <Button size="small" icon={<Upload className="size-3.5" />} onClick={() => fileInputRef.current?.click()}>
                                            {t("workbench.upload")}
                                        </Button>
                                    </div>
                                </div>
                                <div
                                    className={`hover-scrollbar hover-scrollbar-hint flex min-h-20 w-full min-w-0 max-w-full gap-1.5 overflow-x-scroll overflow-y-hidden rounded-lg border border-dashed p-1.5 pb-2 overscroll-x-contain transition-colors ${referenceDragTarget ? "border-stone-900 bg-stone-100/80 dark:border-stone-100 dark:bg-stone-900/80" : "border-stone-300 dark:border-stone-700"}`}
                                    onDragEnter={handleReferenceDragEnter}
                                    onDragOver={(event) => {
                                        event.preventDefault();
                                        event.dataTransfer.dropEffect = "copy";
                                    }}
                                    onDragLeave={handleReferenceDragLeave}
                                    onDrop={handleReferenceDrop}
                                >
                                    {references.map((item, index) => (
                                        <div key={item.id} className="group relative size-16 shrink-0 overflow-hidden rounded-md border border-stone-200 dark:border-stone-800">
                                            <button
                                                type="button"
                                                className="block size-full cursor-zoom-in focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-500"
                                                aria-label={t("workbench.previewReference", { defaultValue: "放大查看素材：{{name}}", name: item.name })}
                                                onClick={() => setReferencePreview(item)}
                                            >
                                                <img src={previewUrlFor(item.storageKey) || item.dataUrl} alt={item.name} draggable={false} className="size-full object-cover" />
                                            </button>
                                            <span className="pointer-events-none absolute left-1 top-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white">{index + 1}</span>
                                            <ReferenceOrderButtons index={index} total={references.length} onMove={(offset) => setReferences((value) => moveListItem(value, index, offset))} />
                                            <button
                                                type="button"
                                                className="absolute right-1 top-1 hidden size-6 items-center justify-center rounded bg-black/60 text-white group-hover:flex"
                                                onClick={() => setReferences((value) => value.filter((ref) => ref.id !== item.id))}
                                                aria-label={t("videoWorkbench.removeImage")}
                                            >
                                                <Trash2 className="size-3.5" />
                                            </button>
                                        </div>
                                    ))}
                                    {!references.length ? <div className="flex min-w-full items-center justify-center text-sm text-stone-500">{referenceDragTarget ? t("videoWorkbench.dropReferences") : t("videoWorkbench.noImages")}</div> : null}
                                </div>
                            </div>

                            <div className="flex items-center justify-between rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-sm dark:border-stone-800 dark:bg-stone-900 sm:hidden">
                                <span className="truncate text-stone-500 dark:text-stone-400">
                                    {modelOptionLabel(effectiveConfig, model)} ·{" "}
                                    {isCustomVideoSize(effectiveConfig.size || "auto", effectiveConfig.vquality)
                                        ? `${t("settingsPanels.video.customSize")} ${videoSizeLabel(effectiveConfig.size, effectiveConfig.vquality)}`
                                        : `${normalizeResolution(effectiveConfig.vquality)}p · ${videoSizeLabel(effectiveConfig.size, effectiveConfig.vquality)}`}{" "}
                                    · {normalizeVideoSeconds(effectiveConfig.videoSeconds)}s · {videoModeLabel(effectiveConfig.videoMode)}
                                </span>
                                <Button size="small" type="text" icon={<SlidersHorizontal className="size-4" />} onClick={() => setSettingsOpen(true)}>
                                    {t("workbench.adjust")}
                                </Button>
                            </div>

                            <div className="hidden gap-2 sm:grid sm:grid-cols-2">
                                <GenerationSettings config={effectiveConfig} model={model} updateConfig={updateConfig} openConfigDialog={openConfigDialog} frameMode={frameMode} onFrameModeChange={setFrameModeOverride} />
                            </div>
                        </div>

                    </div>

                    <div className="app-panel app-workbench-panel">
                        <div className="app-panel-heading" data-fixed-title>
                            <h2 className="app-section-title">{t("workbench.results")}</h2>
                            {running ? <Tag className="m-0 px-2 py-1">{t("workbench.waiting", { time: formatDuration(elapsedMs) })}</Tag> : null}
                        </div>
                        <div className="app-scroll-body thin-scrollbar" data-scroll-body>
                        {logStorageError ? <Typography.Paragraph type="danger">{logStorageError}</Typography.Paragraph> : null}
                        {previewLog ? (
                            <div className="mb-3 flex flex-wrap items-center gap-2">
                                <Tag>{t(generationStatusKey(previewLog.status))}</Tag>
                                {previewLog.error ? (
                                    <Typography.Paragraph className="!mb-0" type="danger">
                                        {previewLog.error}
                                    </Typography.Paragraph>
                                ) : null}
                                {previewLog.resumeAvailable ? (
                                    <Button size="small" onClick={retryResult}>
                                        {t("workbench.resumeTask", { defaultValue: "继续查询原任务" })}
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}
                        {results.length ? (
                            <div className="grid gap-3">
                                {results.map((result) =>
                                    result.status === "success" ? (
                                        result.video?.url ? (
                                            <ResultVideoCard key={result.id} video={result.video} onDownload={downloadVideo} />
                                        ) : (
                                            <MissingVideoCard key={result.id} error={result.error} recovering={recoveringVideo} onRecover={() => void recoverMissingVideo()} />
                                        )
                                    ) : result.status === "failed" ? (
                                        <FailedVideoCard key={result.id} error={result.error || t("workbench.generationFailed")} onRetry={retryResult} />
                                    ) : (
                                        <PendingVideoCard key={result.id} />
                                    ),
                                )}
                            </div>
                        ) : (
                            <div className="flex min-h-[240px] flex-col items-center justify-center rounded-lg border border-dashed border-border text-center">
                                <VideoIcon className="mb-4 size-11 text-stone-400" />
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("videoWorkbench.empty")} />
                            </div>
                        )}
                        </div>
                    </div>
                </section>
            </main>
            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(event) => {
                    void addReferences(event.target.files);
                    event.target.value = "";
                }}
            />
            <Drawer title={t("workbench.logs")} placement="bottom" size="large" open={logsOpen} onClose={() => setLogsOpen(false)} styles={{ body: { display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden" } }}>
                <LogPanel
                    logs={logs}
                    selectedLogIds={selectedLogIds}
                    activeLogId={previewLog?.id}
                    onSelectedLogIdsChange={setSelectedLogIds}
                    onCreateSession={createSession}
                    onDeleteSelected={() => setDeleteConfirmOpen(true)}
                    onPreviewLog={previewGenerationLog}
                />
            </Drawer>
            <Drawer title={t("workbench.settings")} placement="bottom" height="82vh" open={settingsOpen} onClose={() => setSettingsOpen(false)}>
                <div className="grid grid-cols-2 gap-3 pb-4">
                    <GenerationSettings config={effectiveConfig} model={model} updateConfig={updateConfig} openConfigDialog={openConfigDialog} frameMode={frameMode} onFrameModeChange={setFrameModeOverride} />
                </div>
            </Drawer>
            {referencePreview ? (
                <Image
                    style={{ display: "none" }}
                    src={referencePreview.dataUrl}
                    alt={referencePreview.name}
                    preview={{
                        open: true,
                        src: referencePreview.dataUrl,
                        onOpenChange: (open) => {
                            if (!open) setReferencePreview(null);
                        },
                    }}
                />
            ) : null}
            <PromptSelectDialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen} onSelect={setPrompt} />
            <AssetPickerModal open={assetPickerOpen} defaultTab="my-assets" kinds={["text", "image"]} onInsert={(payload) => void insertPickedAsset(payload)} onClose={() => setAssetPickerOpen(false)} />
            <MediaDeleteDialog targets={deletionTargets} beforeDelete={checkDeletion} onCancel={() => setDeleteConfirmOpen(false)} onDeleted={deleteSelectedLogs} />
        </div>
    );
}

function GenerationSettings({
    config,
    model,
    updateConfig,
    openConfigDialog,
    frameMode,
    onFrameModeChange,
}: {
    config: AiConfig;
    model: string;
    updateConfig: UpdateAiConfig;
    openConfigDialog: (shouldPromptContinue?: boolean) => void;
    frameMode: "first" | "last" | "both";
    onFrameModeChange: (value: "first" | "last" | "both") => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();

    return (
        <>
            <div className="col-span-2 min-w-0">
                <span className="mb-1.5 block text-sm font-semibold sm:mb-2 sm:text-base">{t("workbench.model")}</span>
                <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
                    <div className="min-w-0 flex-1">
                        <WorkflowModelPicker
                            config={config}
                            value={model}
                            onChange={(value) => {
                                updateConfig("videoModel", value);
                                const videoMode = videoModelModePatch(config, value).videoMode;
                                if (videoMode) updateConfig("videoMode", videoMode);
                            }}
                            capability="video"
                            fullWidth
                            onMissingConfig={() => openConfigDialog(false)}
                        />
                    </div>
                    <div className="min-w-0 flex-1">
                        <BaseModelPicker config={config} value={model} onChange={(value) => updateConfig("videoModel", value)} fullWidth />
                    </div>
                </div>
            </div>
            <div className="col-span-2">
                <VideoSettingsPanel
                    config={{ ...config, model }}
                    onConfigChange={(key, value) => updateConfig(key, value)}
                    onModeChange={(value) => {
                        updateConfig("videoMode", value);
                        if (videoWorkflowId(config, model) === "video-h3-fast") return;
                        const baseId = value === "reference" ? "video-h3-ref2va" : value === "frames" ? "video-h3-frames" : "video-h3-t2v";
                        const nextModel = videoModelForWorkflow(config, baseId, { noVdn: isNoVdnWorkflowId(videoWorkflowId(config, model)) });
                        if (nextModel) updateConfig("videoModel", nextModel);
                    }}
                    frameMode={frameMode}
                    onFrameModeChange={onFrameModeChange}
                    theme={theme}
                    showTitle={false}
                    className="space-y-4"
                />
            </div>
        </>
    );
}

function ResultVideoCard({ video, onDownload }: { video: GeneratedVideo; onDownload: (video: GeneratedVideo) => void }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [previewOpen, setPreviewOpen] = useState(false);
    const [playbackFailed, setPlaybackFailed] = useState(false);
    const inlineVideo = useRef<HTMLVideoElement>(null);
    const previewVideo = useRef<HTMLVideoElement>(null);
    const playbackPosition = useRef(0);
    const enlargeLabel = t("videoWorkbench.enlarge", { defaultValue: "放大播放" });
    const fullscreenLabel = t("videoWorkbench.fullscreen", { defaultValue: "全屏播放" });
    const requestFullscreen = (element: HTMLVideoElement | null) => {
        if (!element) return;
        // Request synchronously from the click, preserving browser user activation.
        const native = element as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
        try {
            if (element.requestFullscreen) void element.requestFullscreen().catch(() => message.warning(t("videoWorkbench.fullscreenFailed", { defaultValue: "无法进入全屏，请使用播放器的全屏按钮或放大播放。" })));
            else if (native.webkitEnterFullscreen) native.webkitEnterFullscreen();
            else message.warning(t("videoWorkbench.fullscreenUnsupported", { defaultValue: "当前环境不支持全屏，可使用放大播放。" }));
        } catch {
            message.warning(t("videoWorkbench.fullscreenFailed", { defaultValue: "无法进入全屏，请使用播放器的全屏按钮或放大播放。" }));
        }
    };
    const openPreview = () => {
        const element = inlineVideo.current;
        playbackPosition.current = element?.currentTime || 0;
        element?.pause();
        setPreviewOpen(true);
    };
    const closePreview = () => {
        const element = previewVideo.current;
        if (element) {
            playbackPosition.current = element.currentTime;
            element.pause();
            if (document.fullscreenElement === element) void document.exitFullscreen().catch(() => undefined);
        }
        if (inlineVideo.current && Number.isFinite(playbackPosition.current)) inlineVideo.current.currentTime = playbackPosition.current;
        setPreviewOpen(false);
    };
    useEffect(() => {
        setPreviewOpen(false);
        setPlaybackFailed(false);
        playbackPosition.current = 0;
        const inline = inlineVideo.current;
        return () => {
            inline?.pause();
            previewVideo.current?.pause();
        };
    }, [video.url]);
    return (
        <div className="overflow-hidden rounded-lg border border-stone-200 bg-background dark:border-stone-800">
            <video
                ref={inlineVideo}
                src={video.url}
                controls
                playsInline
                preload="metadata"
                onDoubleClick={openPreview}
                onPlay={() => previewVideo.current?.pause()}
                onError={() => setPlaybackFailed(true)}
                className="aspect-video w-full bg-black object-contain"
            />
            {playbackFailed ? (
                <p role="status" className="px-3 text-sm text-red-500">
                    {t("videoWorkbench.playbackFailed", { defaultValue: "视频暂时无法播放，请检查文件或尝试下载后播放。" })}
                </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-stone-200 px-3 py-2.5 dark:border-stone-800">
                <div className="flex min-w-0 flex-wrap gap-x-2 gap-y-1 text-xs text-stone-500 dark:text-stone-400">
                    <span>
                        {video.width}x{video.height}
                    </span>
                    <span>{formatBytes(video.bytes)}</span>
                    <span>{formatDuration(video.durationMs)}</span>
                </div>
                <div className="flex min-w-0 flex-wrap gap-1">
                    <Button size="small" icon={<Maximize2 className="size-3.5" />} onClick={openPreview}>
                        {enlargeLabel}
                    </Button>
                    <Button size="small" icon={<Fullscreen className="size-3.5" />} onClick={() => requestFullscreen(inlineVideo.current)}>
                        {fullscreenLabel}
                    </Button>
                    <Button size="small" icon={<Download className="size-3.5" />} onClick={() => onDownload(video)}>
                        {t("common.download")}
                    </Button>
                </div>
            </div>
            <Modal open={previewOpen} title={t("videoWorkbench.resultTitle")} onCancel={closePreview} footer={null} width={1100} centered keyboard mask={{ closable: true }} destroyOnHidden styles={{ body: { minHeight: 0 } }}>
                <div className="mb-2 flex justify-end">
                    <Button size="small" icon={<Fullscreen className="size-3.5" />} onClick={() => requestFullscreen(previewVideo.current)}>
                        {fullscreenLabel}
                    </Button>
                </div>
                <video
                    ref={previewVideo}
                    src={video.url}
                    controls
                    playsInline
                    preload="metadata"
                    onPlay={() => inlineVideo.current?.pause()}
                    onLoadedMetadata={(event) => {
                        event.currentTarget.currentTime = Math.min(playbackPosition.current, Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : playbackPosition.current);
                    }}
                    onError={() => setPlaybackFailed(true)}
                    className="max-h-[calc(85dvh-160px)] w-full rounded bg-black object-contain fullscreen:h-screen fullscreen:max-h-none fullscreen:w-screen"
                />
                {playbackFailed ? (
                    <p role="status" className="mt-2 text-sm text-red-500">
                        {t("videoWorkbench.playbackFailed", { defaultValue: "视频暂时无法播放，请检查文件或尝试下载后播放。" })}
                    </p>
                ) : null}
            </Modal>
        </div>
    );
}

function PendingVideoCard() {
    const { t } = useTranslation();
    return (
        <div className="relative aspect-video overflow-hidden rounded-lg border border-dashed border-stone-300 bg-stone-50 dark:border-stone-700 dark:bg-stone-900">
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-stone-500 dark:text-stone-400">
                <LoaderCircle className="size-6 animate-spin" />
                <span>{t("workbench.generating")}</span>
            </div>
        </div>
    );
}

function MissingVideoCard({ error, recovering, onRecover }: { error?: string; recovering: boolean; onRecover: () => void }) {
    const { t } = useTranslation();
    return (
        <div className="overflow-hidden rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-950 dark:bg-amber-950/20">
            <div className="flex aspect-video flex-col items-center justify-center gap-3 p-5 text-center">
                <div className="text-sm font-medium text-amber-700 dark:text-amber-300">{t("videoWorkbench.videoMissing", { defaultValue: "视频已完成，但本地副本读不到" })}</div>
                <Typography.Paragraph ellipsis={{ rows: 3 }} className="!mb-0 !text-xs !text-amber-600 dark:!text-amber-300">
                    {error || t("videoWorkbench.videoMissingHint", { defaultValue: "结果仍可按原任务 ID查询，不会重新生成。" })}
                </Typography.Paragraph>
            </div>
            <div className="flex justify-end border-t border-amber-200 p-3 dark:border-amber-950">
                <Button size="small" loading={recovering} onClick={onRecover}>
                    {t("videoWorkbench.recoverVideo", { defaultValue: "重新取回" })}
                </Button>
            </div>
        </div>
    );
}

function FailedVideoCard({ error, onRetry }: { error: string; onRetry: () => void }) {
    const { t } = useTranslation();
    return (
        <div className="overflow-hidden rounded-lg border border-red-200 bg-red-50 dark:border-red-950 dark:bg-red-950/20">
            <div className="flex aspect-video flex-col items-center justify-center gap-3 p-5 text-center">
                <div className="text-sm font-medium text-red-600 dark:text-red-300">{t("workbench.failed")}</div>
                <Typography.Paragraph ellipsis={{ rows: 4 }} className="!mb-0 !text-xs !text-red-500 dark:!text-red-300">
                    {error}
                </Typography.Paragraph>
            </div>
            <div className="flex justify-end border-t border-red-200 p-3 dark:border-red-950">
                <Button size="small" danger onClick={onRetry}>
                    {t("workbench.retry")}
                </Button>
            </div>
        </div>
    );
}

function LogPanel({
    logs,
    selectedLogIds,
    activeLogId,
    onSelectedLogIdsChange,
    onCreateSession,
    onDeleteSelected,
    onPreviewLog,
}: {
    logs: GenerationLog[];
    selectedLogIds: string[];
    activeLogId?: string;
    onSelectedLogIdsChange: (ids: string[]) => void;
    onCreateSession: () => void;
    onDeleteSelected: () => void;
    onPreviewLog: (log: GenerationLog) => void;
}) {
    const { t } = useTranslation();
    const selectable = logs.filter((log) => !generationIsActive(log));
    const allSelected = Boolean(selectable.length) && selectable.every((log) => selectedLogIds.includes(log.id));
    const toggleAll = () => onSelectedLogIdsChange(allSelected ? [] : selectable.map((log) => log.id));

    return (
        <>
            <div className="app-panel-heading mb-3" data-fixed-title>
                <h2 className="text-base font-semibold">{t("workbench.logs")}</h2>
                <Tag className="m-0">{logs.length}</Tag>
            </div>
            <div className="mb-4 flex flex-wrap gap-2">
                <Button size="small" icon={<Plus className="size-3.5" />} onClick={onCreateSession}>
                    {t("workbench.new")}
                </Button>
                <Button size="small" icon={<CheckSquare className="size-3.5" />} disabled={!logs.length} onClick={toggleAll}>
                    {allSelected ? t("common.cancel") : t("workbench.selectAll")}
                </Button>
                <Button size="small" danger icon={<Trash2 className="size-3.5" />} disabled={!selectedLogIds.length} onClick={onDeleteSelected}>
                    {t("common.delete")}
                </Button>
            </div>
            <div className="app-scroll-body thin-scrollbar space-y-3" data-scroll-body>
                {logs.map((log) => (
                    <LogCard
                        key={log.id}
                        log={log}
                        selected={selectedLogIds.includes(log.id)}
                        active={activeLogId === log.id}
                        onSelectedChange={(checked) => onSelectedLogIdsChange(checked ? [...selectedLogIds, log.id] : selectedLogIds.filter((id) => id !== log.id))}
                        onClick={() => onPreviewLog(log)}
                    />
                ))}
                {!logs.length ? <div className="flex min-h-48 items-center justify-center rounded-lg border border-dashed border-stone-300 text-center text-sm text-stone-500 dark:border-stone-700">{t("workbench.noLogs")}</div> : null}
            </div>
        </>
    );
}

function LogCard({ log, selected, active, onSelectedChange, onClick }: { log: GenerationLog; selected: boolean; active: boolean; onSelectedChange: (checked: boolean) => void; onClick: () => void }) {
    const { t } = useTranslation();
    return (
        <article className="generation-log-card" data-active={active} data-selected={selected} data-log-id={log.id}>
            <Checkbox
                aria-label={`${t("workbench.selectLog", { defaultValue: "选择记录" })} · ${log.title}`}
                disabled={generationIsActive(log)}
                className="generation-log-checkbox"
                checked={selected}
                onChange={(event) => onSelectedChange(event.target.checked)}
            />
            <button type="button" className="generation-log-open" aria-label={log.title} aria-pressed={active} onClick={onClick}>
                <div className="generation-log-title" title={log.title}>{log.title}</div>
                <div className="generation-log-summary">
                    <Tag className="!m-0" color={log.status === "success" ? "success" : generationIsActive(log) ? "processing" : log.status === "failed" ? "error" : "default"}>
                        {t(generationStatusKey(log.status))}
                    </Tag>
                    <span>{log.size}</span>
                    <span>{log.resolution}p</span>
                    <span>{log.seconds}s</span>
                </div>
                {log.video?.url ? <video src={log.video.url} muted preload="metadata" playsInline className="generation-log-video" /> : null}
                {log.error ? <div className="generation-log-error">{log.error}</div> : null}
                <div className="generation-log-footer">
                    <span>{log.time}</span>
                    <span>{formatDuration(log.durationMs)}</span>
                </div>
            </button>
        </article>
    );
}

async function readStoredLogs() {
    if (typeof window === "undefined") return [];
    const logs: GenerationLog[] = [];
    await logStore.iterate<GenerationLog, void>((value) => {
        logs.push(value);
    });
    return (await Promise.all(logs.map(normalizeLog))).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

async function normalizeLog(log: Partial<GenerationLog>): Promise<GenerationLog> {
    const video = log.video?.storageKey ? { ...log.video, url: await resolveMediaUrl(log.video.storageKey, log.video.url) } : log.video;
    const references = await Promise.all(
        (log.references || []).map(async (item) => {
            void ensureImagePreview(item.storageKey);
            return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) };
        }),
    );
    const config = normalizeLogConfig(log);
    return {
        id: log.id || nanoid(),
        createdAt: log.createdAt || Date.now(),
        title: log.title || log.model || i18n.t("workbench.untitled"),
        prompt: log.prompt || "",
        time: log.time || new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model: log.model || config.videoModel || "",
        config,
        references,
        durationMs: log.durationMs || 0,
        size: log.size || config.size || "",
        resolution: normalizeResolution(log.resolution || config.vquality || ""),
        seconds: log.seconds || config.videoSeconds || "",
        status: log.status || "success",
        task: log.task,
        agentTaskId: log.agentTaskId,
        resumeAvailable: log.resumeAvailable,
        cancelRequested: log.cancelRequested,
        video,
        error: log.error,
    };
}

function serializeLog(log: GenerationLog): GenerationLog {
    return {
        ...log,
        references: log.references.map((item) => ({ ...item, dataUrl: item.storageKey ? "" : item.dataUrl })),
        video: log.video?.storageKey ? { ...log.video, url: "" } : log.video,
    };
}

function moveListItem<T>(items: T[], index: number, offset: number) {
    const targetIndex = index + offset;
    if (targetIndex < 0 || targetIndex >= items.length) return items;
    const next = [...items];
    [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
    return next;
}

function ReferenceOrderButtons({ index, total, onMove }: { index: number; total: number; onMove: (offset: number) => void }) {
    if (total <= 1) return null;
    return (
        <div className="absolute inset-x-1 bottom-1 flex justify-between">
            <Button size="small" className="!h-6 !w-6 !min-w-6 !rounded-full !bg-white/85 !p-0 !shadow-sm" icon={<ArrowLeft className="size-3" />} disabled={index <= 0} onClick={() => onMove(-1)} />
            <Button size="small" className="!h-6 !w-6 !min-w-6 !rounded-full !bg-white/85 !p-0 !shadow-sm" icon={<ArrowRight className="size-3" />} disabled={index >= total - 1} onClick={() => onMove(1)} />
        </div>
    );
}

function normalizeLogConfig(log: Partial<GenerationLog>): GenerationLogConfig {
    return {
        model: log.config?.model || log.model || "",
        videoModel: log.config?.videoModel || log.model || "",
        size: log.config?.size || log.size || "",
        vquality: normalizeResolution(log.config?.vquality || log.resolution || ""),
        videoSeconds: log.config?.videoSeconds || log.seconds || "",
        videoGenerateAudio: log.config?.videoGenerateAudio || "true",
        videoWatermark: log.config?.videoWatermark || "false",
        videoMode: log.config?.videoMode === "reference" || log.config?.videoMode === "text" ? log.config.videoMode : "frames",
    };
}

function buildLog({
    prompt,
    model,
    config,
    references,
    durationMs,
    status,
    task,
    video,
    error,
}: {
    prompt: string;
    model: string;
    config: AiConfig;
    references: ReferenceImage[];
    durationMs: number;
    status: GenerationLog["status"];
    task?: VideoGenerationTask;
    video?: GeneratedVideo;
    error?: string;
}): GenerationLog {
    const logConfig = {
        model: config.model,
        videoModel: config.videoModel,
        size: config.size,
        vquality: normalizeResolution(config.vquality),
        videoSeconds: config.videoSeconds,
        videoGenerateAudio: config.videoGenerateAudio,
        videoWatermark: config.videoWatermark,
        videoMode: config.videoMode === "reference" || config.videoMode === "text" ? config.videoMode : "frames",
    };
    return {
        id: nanoid(),
        createdAt: Date.now(),
        title: prompt.slice(0, 12) || i18n.t("workbench.untitled"),
        prompt,
        time: new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model,
        config: logConfig,
        references,
        durationMs,
        size: logConfig.size,
        resolution: logConfig.vquality,
        seconds: logConfig.videoSeconds,
        status,
        task,
        video,
        error,
    };
}

function buildVideoConfig(config: AiConfig, model: string, frameMode?: "first" | "last" | "both"): AiConfig {
    return {
        ...config,
        model,
        videoModel: model,
        size: normalizeVideoSize(config.size),
        videoSeconds: normalizeVideoSeconds(config.videoSeconds),
        vquality: normalizeResolution(config.vquality),
        videoGenerateAudio: String(boolConfig(config.videoGenerateAudio, true)),
        videoWatermark: String(boolConfig(config.videoWatermark, false)),
        videoMode: config.videoMode === "reference" || config.videoMode === "text" ? config.videoMode : "frames",
        frameMode,
    };
}

function normalizeVideoSeconds(value: string) {
    if (String(value).trim() === "-1") return "-1";
    return clampVideoSeconds(value);
}

function normalizeVideoSize(value: string) {
    return normalizeVideoSizeValue(value);
}

function normalizeResolution(value: string) {
    return normalizeVideoResolutionValue(value);
}

export function videoLogResults(log: GenerationLog): GenerationResult[] {
    if (log.video?.url) return [{ id: log.video.id, status: "success", video: log.video }];
    if (log.status === "success") return [{ id: log.video?.id || `${log.id}:video`, status: "success", video: log.video, error: log.error }];
    return [{ id: log.id, status: generationIsActive(log) ? "pending" : "failed", error: log.error || i18n.t("workbench.generationFailed") }];
}

export function runVideoGeneration(log: GenerationLog, config: AiConfig, resume = false) {
    return videoGenerationLogs.run(log.id, async () => {
        const updateAgent = useWorkbenchAgentStore.getState().updateTask;
        let task = log.task;
        let terminalFailure = false;
        let cancelSent = false;
        try {
            if (!resume) await videoGenerationLogs.save(log);
            else await videoGenerationLogs.update(log.id, { status: "queued", error: undefined, resumeAvailable: false });
            if (log.agentTaskId) updateAgent(log.agentTaskId, { status: "running", error: undefined });
            if (!task && resume) throw new Error(i18n.t("workbench.videoInterrupted", { defaultValue: "未保存视频任务 ID，不会自动重新提交。" }));
            if (!task) {
                // 不中断创建请求：迟到的 ID 必须先保存，再按用户指令取消远端。
                task = await createVideoGenerationTask(config, log.prompt, log.references);
                await videoGenerationLogs.update(log.id, { task });
            }
            for (;;) {
                let current = videoGenerationLogs.get(log.id)!;
                if (current.video?.url) {
                    await archiveGenerationOutput(log.id, current.video.id, {
                        kind: "video",
                        title: log.title,
                        coverUrl: "",
                        source: i18n.t("videoWorkbench.source"),
                        tags: [],
                        data: current.video,
                        metadata: { source: "video-page", prompt: log.prompt, model: log.model },
                    });
                    await videoGenerationLogs.update(log.id, { status: "success", error: undefined, resumeAvailable: false, cancelRequested: false });
                    if (log.agentTaskId) updateAgent(log.agentTaskId, { status: "succeeded", successCount: 1, failCount: 0, error: undefined });
                    return;
                }
                if (current.cancelRequested && !cancelSent) {
                    if (task.provider !== "openai") throw new Error(i18n.t("workbench.cancelUnsupported", { defaultValue: "此视频通道不支持远端取消，任务可能仍在执行，可继续查询原任务。" }));
                    try {
                        await cancelVideoGenerationTask(config, task);
                    } catch (error) {
                        throw new Error(`${i18n.t("workbench.cancelUnconfirmed", { defaultValue: "远端取消未确认" })}：${error instanceof Error ? error.message : String(error)}`);
                    }
                    cancelSent = true;
                }
                const info = await readVideoTaskResumeInfo(config, task);
                if (info?.status === "cancelled" || info?.status === "canceled") {
                    await videoGenerationLogs.update(log.id, { status: "cancelled", error: i18n.t("workbench.cancelled", { defaultValue: "已取消" }), resumeAvailable: false, durationMs: Date.now() - log.createdAt });
                    if (log.agentTaskId) updateAgent(log.agentTaskId, { status: "failed", error: i18n.t("workbench.cancelled", { defaultValue: "已取消" }) });
                    return;
                }
                if (info && !["completed", "succeeded", "success", "failed"].includes(info.status)) {
                    await videoGenerationLogs.update(log.id, { status: ["queued", "pending"].includes(info.status) ? "queued" : "running", durationMs: Date.now() - log.createdAt });
                    await delay(2500);
                    continue;
                }
                const state = await pollVideoGenerationTask(config, task);
                if (state.status === "failed") {
                    terminalFailure = true;
                    throw new Error(state.error);
                }
                if (state.status === "completed") {
                    const stored = await storeGeneratedVideo(state.result);
                    const video: GeneratedVideo = {
                        id: `${log.id}:video`,
                        url: stored.url,
                        storageKey: stored.storageKey,
                        durationMs: Date.now() - log.createdAt,
                        width: stored.width || 1280,
                        height: stored.height || 720,
                        bytes: stored.bytes,
                        mimeType: stored.mimeType,
                    };
                    await videoGenerationLogs.update(log.id, { video, durationMs: video.durationMs });
                    continue;
                }
                current = videoGenerationLogs.get(log.id)!;
                await videoGenerationLogs.update(log.id, { status: "running", durationMs: Date.now() - log.createdAt, cancelRequested: current.cancelRequested });
                await delay(2500);
            }
        } catch (error) {
            const detail = error instanceof Error ? error.message : i18n.t("workbench.generationFailed");
            const resumeAvailable = Boolean(task && task.provider !== "plugin" && !terminalFailure);
            await videoGenerationLogs.update(log.id, { task, status: resumeAvailable ? "interrupted" : "failed", error: detail, resumeAvailable, cancelRequested: false, durationMs: Date.now() - log.createdAt }).catch(() => undefined);
            if (log.agentTaskId) updateAgent(log.agentTaskId, { status: "failed", error: detail });
        }
    });
}

function delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
