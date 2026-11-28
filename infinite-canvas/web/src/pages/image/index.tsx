import { ArrowLeft, ArrowRight, BookOpen, CheckSquare, ClipboardPaste, Download, FolderPlus, History, ImagePlus, LoaderCircle, PenLine, Plus, SlidersHorizontal, Sparkles, Trash2, Upload } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { App, Button, Checkbox, Drawer, Empty, Image, Input, Modal, Tag, Tooltip, Typography } from "antd";
import localforage from "localforage";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";

import { AnimeSettings } from "./anime-settings";
import { ANIME_TO_REAL_LOCAL6_WORKFLOW, ANIME_TO_REAL_PROMPT, ANIME_TO_REAL_NEGATIVE_PROMPT, animeToRealPromptDefaults, animeToRealConfig, isAnimeToRealModel } from "@/lib/anime-to-real";
import { LOCAL_GATEWAY_BASE_URL } from "@/constant/app-mode";
import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { BaseModelPicker, WorkflowModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { createGenerationLogController, generationIsActive, generationStatusKey, recoverGenerationStatus, type GenerationStatus } from "@/lib/generation-log";
import { archiveGenerationOutput } from "@/lib/generation-log-assets";
import { canvasThemes } from "@/lib/canvas-theme";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { modelOptionLabel, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { nanoid } from "nanoid";
import { formatBytes, formatDuration } from "@/lib/image-utils";
import { imageTaskBaseUrl, requestEdit, requestGeneration } from "@/services/api/image";
import { cancelImageTask, createImageTaskId, ensureImageTaskSupport, ImageTaskError, readImageTask, waitForImageTask, type ImageTaskReference, type ImageTask } from "@/services/api/image-task";
import { ensureImagePreview, getImagePreviewRevision, previewUrlFor, resolveImageUrl, subscribeImagePreviews, uploadImage } from "@/services/image-storage";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import type { ReferenceImage } from "@/types/image";
import i18n from "@/i18n";
import { MediaDeleteDialog } from "@/components/media-delete-dialog";
import type { MediaDeleteTarget } from "@/services/media-deletion";
import { isMediaDeleted } from "@/services/media-deletion-state";

type GeneratedImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    durationMs: number;
    width: number;
    height: number;
    bytes: number;
    mimeType?: string;
};

type GenerationResult = {
    id: string;
    status: "pending" | "success" | "failed";
    image?: GeneratedImage;
    task?: ImageTaskReference;
    taskStatus?: ImageTask["status"];
    steps?: ImageTask["steps"];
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
    successCount: number;
    failCount: number;
    imageCount: number;
    size: string;
    quality: string;
    status: GenerationStatus;
    cancelRequested?: boolean;
    resumeAvailable?: boolean;
    error?: string;
    results?: GenerationResult[];
    images: GeneratedImage[];
};

type GenerationLogConfig = Pick<AiConfig, "model" | "imageModel" | "quality" | "size" | "count" | "params">;

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;

const RESULT_ACTION_BUTTON_CLASS = "!h-auto min-h-8 min-w-0 !px-2 !py-1.5 [&_.ant-btn-icon]:shrink-0 [&>span:last-child]:whitespace-normal [&>span:last-child]:break-words";
const logStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_generation_logs" });
export const imageGenerationLogs = createGenerationLogController<GenerationLog>({
    read: readStoredLogs,
    write: (log) => logStore.setItem(log.id, serializeLog(log)),
    remove: (id) => logStore.removeItem(id),
});
const imageControllers = new Map<string, AbortController>();

export default function ImagePage({ workshop }: { workshop?: "anime-to-real" } = {}) {
    const animeMode = workshop === "anime-to-real";
    const [animeReadyModel, setAnimeReadyModel] = useState("");
    const [animeSettings, setAnimeSettings] = useState<Partial<AiConfig>>(() => ({ model: ANIME_TO_REAL_LOCAL6_WORKFLOW, size: "auto", count: "1", params: animeToRealPromptDefaults({ steps: 6, cfg: 1, realismStrength: 1 }).params }));
    const { message } = App.useApp();
    const { t } = useTranslation();
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const dragDepthRef = useRef(0);
    const storedConfig = useConfigStore((state) => state.config);
    const baseEffectiveConfig = useEffectiveConfig();
    const updateStoredConfig = useConfigStore((state) => state.updateConfig);
    const effectiveConfig = animeMode
        ? animeToRealConfig(baseEffectiveConfig, LOCAL_GATEWAY_BASE_URL, { model: animeSettings.model, size: animeSettings.size || "auto", count: animeSettings.count || "1", params: animeSettings.params })
        : baseEffectiveConfig;
    const config = animeMode ? effectiveConfig : storedConfig;
    const updateConfig: UpdateAiConfig = (key, value) => {
        if (animeMode) setAnimeSettings((settings) => ({ ...settings, [key]: value }));
        else updateStoredConfig(key, value);
    };
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [prompt, setPrompt] = useState(animeMode ? ANIME_TO_REAL_PROMPT : "");
    const [references, setReferences] = useState<ReferenceImage[]>([]);
    const [referencePreview, setReferencePreview] = useState<ReferenceImage | null>(null);
    const [results, setResults] = useState<GenerationResult[]>([]);
    const [recoveringResultIds, setRecoveringResultIds] = useState<Set<string>>(() => new Set());
    const { logs: allLogs, ready: logsReady, error: logStorageError } = useSyncExternalStore(imageGenerationLogs.subscribe, imageGenerationLogs.getSnapshot);
    const logs = allLogs.filter((log) => isAnimeToRealModel(log.model) === animeMode);
    const hasActiveLog = () => imageGenerationLogs.getSnapshot().logs.some((log) => isAnimeToRealModel(log.model) === animeMode && generationIsActive(log));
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
    const [deletingResult, setDeletingResult] = useState<{ logId: string; resultId: string } | null>(null);
    const [isReferenceDragActive, setIsReferenceDragActive] = useState(false);
    const [autoRunToken, setAutoRunToken] = useState(0);
    const imageCommand = useWorkbenchAgentStore((state) => state.imageCommand);
    const clearImageCommand = useWorkbenchAgentStore((state) => state.clearImageCommand);
    const updateAgentTask = useWorkbenchAgentStore((state) => state.updateTask);
    const processedCommandRef = useRef(0);
    const agentTaskIdRef = useRef<string | undefined>(undefined);

    const model = effectiveConfig.imageModel || effectiveConfig.model;
    const animeReady = animeReadyModel === model;
    const canGenerate = Boolean(prompt.trim()) && (!animeMode || (references.length === 1 && animeReady));
    const generationCount = Math.max(1, Math.min(10, Number(config.count) || 1));

    useEffect(() => {
        if (!running || !startedAt) return;
        const timer = window.setInterval(() => setElapsedMs(Date.now() - startedAt), 1000);
        return () => window.clearInterval(timer);
    }, [running, startedAt]);

    useEffect(() => {
        void imageGenerationLogs
            .load()
            .then(async () => {
                for (const log of imageGenerationLogs.getSnapshot().logs) {
                    if (log.results?.some((item) => item.task && item.status === "pending")) {
                        void runAsyncImageGeneration(log, effectiveConfig, true);
                        continue;
                    }
                    // 没有 task 的 pending 槽位无法查询，刷新后必须收敛成中断，
                    // 否则记录会永远停在「生成中」，而远端其实早就结束了。
                    if (generationIsActive(log) && log.results?.some((item) => item.status === "pending")) {
                        const error = i18n.t("workbench.imageInterrupted", { defaultValue: "页面刷新中断了同步图片请求，无法继续获取结果；远端可能仍在处理。未自动重新生成。" });
                        const results = log.results.map((item) => (item.status === "pending" ? { ...item, status: "failed" as const, error } : item));
                        await imageGenerationLogs.update(log.id, { status: "interrupted", error, results, failCount: results.filter((item) => item.status === "failed").length });
                        continue;
                    }
                    if (recoverGenerationStatus(log, false, imageGenerationLogs.isRunning(log.id)) !== "interrupted" || log.status === "interrupted") continue;
                    const error = i18n.t("workbench.imageInterrupted", { defaultValue: "页面刷新中断了同步图片请求，无法继续获取结果；远端可能仍在处理。未自动重新生成。" });
                    const results = imageLogResults(log).map((item) => (item.status === "pending" ? { ...item, status: "failed" as const, error } : item));
                    await imageGenerationLogs.update(log.id, { status: "interrupted", error, results, failCount: results.filter((item) => item.status === "failed").length });
                }
                // 刷新后恢复视图：优先进行中的记录，否则回到最近一条，避免结果区空白。
                const scopedLogs = imageGenerationLogs.getSnapshot().logs.filter((log) => isAnimeToRealModel(log.model) === animeMode);
                const restoredLog = scopedLogs.find(generationIsActive) || scopedLogs[0];
                setActiveLogId((value) => value || restoredLog?.id);
                if (animeMode && restoredLog) {
                    setPrompt(restoredLog.prompt);
                    setReferences(restoredLog.references);
                    setAnimeSettings({ size: restoredLog.config.size, model: restoredLog.model, count: restoredLog.config.count, params: restoredLog.config.params || { steps: 8, cfg: 1 } });
                }
            })
            .catch(() => undefined);
    }, []);

    useEffect(() => {
        if (!previewLog) return;
        setResults(imageLogResults(previewLog));
    }, [previewLog]);

    const addReferences = async (files?: FileList | null) => {
        const imageFiles = Array.from(files || []).filter((file) => file.type.startsWith("image/"));
        if (animeMode && imageFiles.length !== 1) {
            message.warning(t("animeWorkshop.singleImage"));
            return;
        }
        const nextReferences = await Promise.all(
            imageFiles.map(async (file) => {
                const image = await uploadImage(file);
                return { id: nanoid(), name: file.name, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey };
            }),
        );
        setReferences((value) => (animeMode ? nextReferences.slice(0, 1) : [...value, ...nextReferences]));
    };

    const addReferencesFromClipboard = async () => {
        try {
            const items = await navigator.clipboard.read();
            const blobs = await Promise.all(items.flatMap((item) => item.types.filter((type) => type.startsWith("image/")).map((type) => item.getType(type))));
            if (!blobs.length) {
                message.error(t("imageWorkbench.clipboardEmpty"));
                return;
            }
            if (animeMode && blobs.length !== 1) {
                message.warning(t("animeWorkshop.singleImage"));
                return;
            }
            const nextReferences = await Promise.all(
                blobs.map(async (blob, index) => {
                    const image = await uploadImage(blob);
                    return { id: nanoid(), name: `clipboard-${index + 1}.png`, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey };
                }),
            );
            setReferences((value) => (animeMode ? nextReferences.slice(0, 1) : [...value, ...nextReferences]));
            message.success(t("imageWorkbench.clipboardAdded", { count: nextReferences.length }));
        } catch {
            message.error(t("imageWorkbench.clipboardEmpty"));
        }
    };

    const generate = async () => {
        const agentTaskId = agentTaskIdRef.current;
        agentTaskIdRef.current = undefined;
        const text = prompt.trim();
        if (!text) {
            message.error(t("imageWorkbench.promptRequired"));
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: t("imageWorkbench.promptRequired") });
            return;
        }
        if (!animeMode && !isAiConfigReady(effectiveConfig, model)) {
            message.warning(t("workbench.configFirst"));
            openConfigDialog(true);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: t("imageWorkbench.configIncomplete") });
            return;
        }

        const snapshot = buildRequestSnapshot();
        if (!snapshot) {
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: t("imageWorkbench.invalidParams") });
            return;
        }

        if (!logsReady || hasActiveLog()) return;
        setElapsedMs(0);
        const log = buildLog({ prompt: text, model, config: { ...snapshot.config, count: String(generationCount) }, references: snapshot.references, durationMs: 0, successCount: 0, failCount: 0, status: "queued", images: [] });
        log.results = Array.from({ length: generationCount }, () => ({ id: nanoid(), status: "pending" }));
        setActiveLogId(log.id);
        await runImageGeneration(log, snapshot.config, agentTaskId);
    };

    // Handle image-generation commands from the Agent panel by setting the prompt and optionally starting generation.
    useEffect(() => {
        if (animeMode || !imageCommand || imageCommand.nonce === processedCommandRef.current) return;
        processedCommandRef.current = imageCommand.nonce;
        clearImageCommand();
        if (typeof imageCommand.prompt === "string") setPrompt(imageCommand.prompt);
        if (imageCommand.run && running) {
            if (imageCommand.taskId) updateAgentTask(imageCommand.taskId, { status: "failed", error: t("imageWorkbench.busy") });
            return;
        }
        if (imageCommand.run) {
            agentTaskIdRef.current = imageCommand.taskId;
            setAutoRunToken((value) => value + 1);
        }
    }, [imageCommand, clearImageCommand, running, updateAgentTask]);

    useEffect(() => {
        if (!autoRunToken) return;
        void generate();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoRunToken]);

    const downloadImage = (image: GeneratedImage, index: number) => {
        saveAs(image.dataUrl, `image-${index + 1}.png`);
    };

    const addResultToReferences = async (image: GeneratedImage, index: number) => {
        const stored = await uploadImage(image.dataUrl);
        setReferences((value) => [...(animeMode ? [] : value), { id: nanoid(), name: `result-${index + 1}.png`, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey }]);
        message.success(t("imageWorkbench.addedReference"));
    };

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        if (payload.kind === "text") {
            setPrompt(payload.content);
        } else if (payload.kind === "image") {
            const stored = await uploadImage(payload.dataUrl);
            setReferences((value) => [...(animeMode ? [] : value), { id: nanoid(), name: payload.title, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey }]);
        } else {
            message.warning(t("imageWorkbench.unsupportedAsset"));
        }
        setAssetPickerOpen(false);
    };

    const restoreAnimePrompts = () => {
        setPrompt(ANIME_TO_REAL_PROMPT);
        setAnimeSettings((settings) => ({ ...settings, params: animeToRealPromptDefaults(settings.params).params }));
    };

    const createSession = () => {
        if (animeMode) restoreAnimePrompts();
        else setPrompt("");
        setReferences([]);
        setResults([]);
        setElapsedMs(0);
        setSelectedLogIds([]);
        setActiveLogId(undefined);
    };

    const deletionLogs = deletingResult ? logs.filter(log => log.id === deletingResult.logId) : logs.filter(log => selectedLogIds.includes(log.id));
    const deletionTargets: MediaDeleteTarget[] | null = deleteConfirmOpen || deletingResult ? deletionLogs.flatMap(log => imageLogResults(log).filter(result => !deletingResult || result.id === deletingResult.resultId).flatMap(result => result.image ? [{ kind: "image" as const, storageKey: result.image.storageKey, url: result.image.dataUrl, label: `${log.title} / ${result.id}`, taskId: result.task?.id, outputIndex: Number(result.id.match(/:output:(\d+)$/)?.[1] || 0) }] : [])) : null;
    const checkDeletion = () => {
        if (deletionLogs.some(log => generationIsActive(log) || imageGenerationLogs.isRunning(log.id) || log.resumeAvailable)) throw new Error("生成或恢复中的记录不能删除，请先停止任务。");
    };
    const deleteSelectedLogs = async () => {
        if (deletingResult) {
            await deleteImageResult(deletingResult.logId, deletingResult.resultId);
            setDeletingResult(null);
            return;
        }
        await imageGenerationLogs.remove(deletionLogs.map(log => log.id));
        if (previewLog && selectedLogIds.includes(previewLog.id)) {
            setActiveLogId(undefined);
            setResults([]);
        }
        setSelectedLogIds([]);
        setDeleteConfirmOpen(false);
    };

    const previewGenerationLog = async (log: GenerationLog) => {
        setActiveLogId(log.id);
        setLogsOpen(false);
        setPrompt(log.prompt);
        setReferences(log.references || []);
        if (animeMode) {
            updateConfig("model", log.model);
            updateConfig("params", log.config.params || { steps: 8, cfg: 1 });
        }
        if (log.config.imageModel || log.model) updateConfig("imageModel", log.config.imageModel || log.model);
        if (log.config.quality) updateConfig("quality", log.config.quality);
        if (log.config.size) updateConfig("size", log.config.size);
        if (log.config.count) updateConfig("count", log.config.count);
        setResults(imageLogResults(log));
    };

    const buildRequestSnapshot = () => {
        const text = prompt.trim();
        if (!text) {
            message.error(t("imageWorkbench.promptRequired"));
            return null;
        }
        if (!animeMode && !isAiConfigReady(effectiveConfig, model)) {
            message.warning(t("workbench.configFirst"));
            openConfigDialog(true);
            return null;
        }
        if (animeMode && (references.length !== 1 || !animeReady)) {
            message.warning(t(references.length !== 1 ? "animeWorkshop.singleImage" : "animeWorkshop.notReady"));
            return null;
        }
        return { text, config: { ...effectiveConfig, model, count: "1" }, references: [...references] };
    };

    const retryResult = async () => {
        const snapshot = buildRequestSnapshot();
        if (!snapshot || hasActiveLog()) return;
        const log = buildLog({ prompt: snapshot.text, model, config: { ...snapshot.config, count: "1" }, references: snapshot.references, durationMs: 0, successCount: 0, failCount: 0, status: "queued", images: [] });
        log.results = [{ id: nanoid(), status: "pending" }];
        setActiveLogId(log.id);
        await runImageGeneration(log, snapshot.config);
    };

    // 本地副本丢失时按已存的 task.id 回网关取图：只查一次 GET，绝不重新采样。
    const recoverMissingImage = async (result: GenerationResult) => {
        if (await isMediaDeleted(result.image?.storageKey)) {
            message.warning("此素材文件已被明确删除，不能重新取回；如需恢复请从备份手动导入。");
            return;
        }
        if (!previewLog || !result.task) {
            message.error(t("imageWorkbench.imageMissingNoTask", { defaultValue: "这条结果没有可查询的任务 ID，无法重新取回。" }));
            return;
        }
        setRecoveringResultIds((ids) => new Set(ids).add(result.id));
        try {
            const task = await readImageTask(result.task);
            if (task.status !== "completed") throw new Error(t("imageWorkbench.imageMissingNotReady", { defaultValue: "任务尚未完成，请稍后再试。" }));
            const data = task.result?.data || [];
            if (!data.length) throw new Error(t("imageWorkbench.imageMissingNoOutput", { defaultValue: "任务已完成但没有产物。" }));
            const outputIndex = Number(result.id.match(/:output:(\d+)$/)?.[1] || 0);
            const target = data[Math.min(outputIndex, data.length - 1)];
            const raw = target.b64_json ? `data:image/png;base64,${target.b64_json}` : target.url ? new URL(new URL(target.url, result.task.baseUrl).pathname + new URL(target.url, result.task.baseUrl).search, result.task.baseUrl).href : "";
            if (!raw) throw new Error(t("imageWorkbench.imageMissingNoOutput", { defaultValue: "任务已完成但没有产物。" }));
            const saved = await uploadImage(raw);
            const image: GeneratedImage = {
                id: `${result.task.id}:recovered`,
                dataUrl: saved.url,
                storageKey: saved.storageKey,
                width: saved.width,
                height: saved.height,
                bytes: saved.bytes,
                mimeType: saved.mimeType,
                durationMs: previewLog.durationMs || 0,
            };
            const results = imageLogResults(previewLog).map((item) => (item.id === result.id ? { ...item, image, error: undefined } : item));
            await imageGenerationLogs.update(previewLog.id, { results, images: results.flatMap((item) => (item.image ? [item.image] : [])), successCount: results.filter((item) => item.status === "success" && item.image).length });
            message.success(t("imageWorkbench.imageRecovered", { defaultValue: "已重新取回图片，未重新生成。" }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setRecoveringResultIds((ids) => {
                const next = new Set(ids);
                next.delete(result.id);
                return next;
            });
        }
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
                        onPreviewLog={(log) => void previewGenerationLog(log)}
                    />
                </aside>

                <section className="app-workbench-columns">
                    <div className="app-panel app-workbench-panel">
                        <div className="shrink-0" data-fixed-title>
                            <div className="app-panel-heading">
                                <div className="min-w-0">
                                    <h1 className="app-page-title">{t(animeMode ? "navigation.animeToReal" : "imageWorkbench.title")}</h1>
                                </div>
                                <div className="app-header-actions">
                                    {previewLog && generationIsActive(previewLog) ? <Button danger size="small" onClick={() => void stopImageGeneration(previewLog)}>{t("common.cancel")}</Button> : null}
                                    <Button data-execute-action type="primary" size="small" icon={<Sparkles className="size-4" />} loading={running} disabled={!canGenerate || running || !logsReady || Boolean(logStorageError)} onClick={() => void generate()}>{t("workbench.generate")}</Button>
                                    <div className="flex gap-1 lg:hidden">
                                    <Button icon={<History className="size-4" />} onClick={() => setLogsOpen(true)}>
                                        {t("workbench.logs")}
                                    </Button>
                                    <Button className={animeMode ? "!hidden" : ""} icon={<SlidersHorizontal className="size-4" />} onClick={() => setSettingsOpen(true)}>
                                        {t("workbench.settings")}
                                    </Button>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div className="app-scroll-body thin-scrollbar space-y-2.5" data-scroll-body>
                            <div>
                                <div className="mb-2 flex items-center justify-between gap-3">
                                    <span className="text-sm font-semibold">{t("workbench.prompt")}</span>
                                    <div className="flex gap-2">
                                        <Button size="small" icon={<BookOpen className="size-3.5" />} onClick={() => setPromptDialogOpen(true)}>
                                            {t("workbench.viewPrompts")}
                                        </Button>
                                        <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => setAssetPickerOpen(true)}>
                                            {t("workbench.viewAssets")}
                                        </Button>
                                    </div>
                                </div>
                                <Input.TextArea aria-label={t("workbench.prompt")} value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={4} placeholder={t("imageWorkbench.promptPlaceholder")} />
                                {animeMode ? (
                                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                                        <span className="min-w-0 flex-1 text-xs leading-5 text-stone-500">
                                            {t(prompt === ANIME_TO_REAL_PROMPT && effectiveConfig.params?.negativePrompt === ANIME_TO_REAL_NEGATIVE_PROMPT ? "animeWorkshop.defaultPromptHint" : "animeWorkshop.customPromptHint")}
                                        </span>
                                        <Button size="small" disabled={running} onClick={restoreAnimePrompts}>
                                            {t("animeWorkshop.restorePrompts")}
                                        </Button>
                                    </div>
                                ) : null}
                            </div>

                            <div className="min-w-0">
                                <div className="mb-2 flex items-center justify-between gap-3">
                                    <span className="text-sm font-semibold">{t(animeMode ? "animeWorkshop.inputImage" : "imageWorkbench.references")}</span>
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
                                    className={`hover-scrollbar hover-scrollbar-hint relative flex min-h-20 w-full min-w-0 max-w-full gap-2 overflow-x-scroll overflow-y-hidden rounded-lg border border-dashed p-1.5 pb-2 overscroll-x-contain transition-colors ${isReferenceDragActive ? "border-stone-900 bg-stone-100/80 dark:border-stone-100 dark:bg-stone-900/80" : "border-stone-300 dark:border-stone-700"}`}
                                    onDragEnter={(event) => {
                                        event.preventDefault();
                                        dragDepthRef.current += 1;
                                        if (event.dataTransfer.types.includes("Files")) setIsReferenceDragActive(true);
                                    }}
                                    onDragOver={(event) => {
                                        event.preventDefault();
                                        event.dataTransfer.dropEffect = "copy";
                                    }}
                                    onDragLeave={(event) => {
                                        event.preventDefault();
                                        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                                        if (!dragDepthRef.current) setIsReferenceDragActive(false);
                                    }}
                                    onDrop={(event) => {
                                        event.preventDefault();
                                        dragDepthRef.current = 0;
                                        setIsReferenceDragActive(false);
                                        void addReferences(event.dataTransfer.files);
                                    }}
                                    onWheel={(event) => {
                                        if (event.currentTarget.scrollWidth <= event.currentTarget.clientWidth) return;
                                        event.preventDefault();
                                        event.currentTarget.scrollLeft += event.deltaY;
                                    }}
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
                                            <span className="pointer-events-none absolute left-1 top-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white">{imageReferenceLabel(index)}</span>
                                            <ReferenceOrderButtons index={index} total={references.length} onMove={(offset) => setReferences((value) => moveListItem(value, index, offset))} />
                                            <button
                                                type="button"
                                                className="absolute right-1 top-1 hidden size-6 items-center justify-center rounded bg-black/60 text-white group-hover:flex"
                                                onClick={() => setReferences((value) => value.filter((ref) => ref.id !== item.id))}
                                                aria-label={t("imageWorkbench.removeReference")}
                                            >
                                                <Trash2 className="size-3.5" />
                                            </button>
                                        </div>
                                    ))}
                                    {!references.length ? <div className="flex min-w-full items-center justify-center text-sm text-stone-500">{isReferenceDragActive ? t("imageWorkbench.dropReferences") : t("imageWorkbench.noReferences")}</div> : null}
                                </div>
                            </div>

                            <div className={animeMode ? "hidden" : "flex items-center justify-between rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-sm dark:border-stone-800 dark:bg-stone-900 sm:hidden"}>
                                <span className="truncate text-stone-500 dark:text-stone-400">
                                    {modelOptionLabel(effectiveConfig, model)} · {effectiveConfig.size}
                                </span>
                                <Button size="small" type="text" icon={<SlidersHorizontal className="size-4" />} onClick={() => setSettingsOpen(true)}>
                                    {t("workbench.adjust")}
                                </Button>
                            </div>

                            {animeMode ? (
                                <AnimeSettings key={model} config={effectiveConfig} onChange={(patch) => setAnimeSettings((settings) => ({ ...settings, ...patch }))} busy={running} onReady={(ready) => setAnimeReadyModel(ready ? model : "")} />
                            ) : (
                                <div className="hidden gap-2 sm:grid sm:grid-cols-2">
                                    <GenerationSettings config={effectiveConfig} model={model} updateConfig={updateConfig} openConfigDialog={openConfigDialog} />
                                </div>
                            )}
                        </div>

                    </div>

                    <div className="app-panel app-workbench-panel">
                        <div className="app-panel-heading" data-fixed-title>
                            <div>
                                <h2 className="app-section-title">{t("workbench.results")}</h2>
                            </div>
                            {running ? <Tag className="m-0 px-2 py-1">{t("workbench.waiting", { time: formatDuration(elapsedMs) })}</Tag> : null}
                        </div>
                        <div className="app-scroll-body thin-scrollbar" data-scroll-body>
                        {logStorageError ? <Typography.Paragraph type="danger">{logStorageError}</Typography.Paragraph> : null}
                        {previewLog ? (
                            <div className="mb-3 flex flex-wrap items-center gap-2">
                                <Tag>{t(generationStatusKey(previewLog.status))}</Tag>
                                {previewLog.results?.some((item) => item.task) ? (
                                    <span className="w-full break-all text-[11px] text-stone-500">
                                        {t("animeWorkshop.taskId")}:{" "}
                                        {previewLog.results
                                            .filter((item) => item.task)
                                            .map((item) => item.task!.id)
                                            .join(" · ")}
                                    </span>
                                ) : null}
                                {previewLog.resumeAvailable && !generationIsActive(previewLog) ? (
                                    <Button size="small" onClick={() => void runAsyncImageGeneration(previewLog, effectiveConfig, true)}>
                                        {t("workbench.resumeQuery")}
                                    </Button>
                                ) : null}
                                {previewLog.error ? (
                                    <Typography.Paragraph className="!mb-0" type="danger">
                                        {previewLog.error}
                                    </Typography.Paragraph>
                                ) : null}
                            </div>
                        ) : null}
                        {results.length ? (
                            <div className="grid min-w-0 gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))" }}>
                                {results.map((result, index) =>
                                    // 判据是槽位状态，不是 dataUrl 是否为空：dataUrl 只代表「本地副本可读」，
                                    // 它为空会把已完成的记录误渲染成「生成中」（刷新后卡住的直接原因）。
                                    result.status === "success" ? (
                                        result.image?.dataUrl ? (
                                            <ResultImageCard
                                                key={result.id}
                                                image={result.image}
                                                contain={animeMode}
                                                index={index}
                                                onEdit={addResultToReferences}
                                                onDownload={downloadImage}
                                                deleteDisabled={!previewLog || generationIsActive(previewLog) || Boolean(previewLog.resumeAvailable)}
                                                onDelete={() => {
                                                    if (previewLog) setDeletingResult({ logId: previewLog.id, resultId: result.id });
                                                }}
                                            />
                                        ) : (
                                            <MissingImageCard key={result.id} error={result.error} recovering={recoveringResultIds.has(result.id)} onRecover={() => void recoverMissingImage(result)} />
                                        )
                                    ) : result.status === "failed" ? (
                                        <FailedImageCard key={result.id} error={result.error || t("workbench.generationFailed")} onRetry={retryResult} />
                                    ) : (
                                        <PendingImageCard key={result.id} taskStatus={result.taskStatus} steps={result.steps} error={result.error} />
                                    ),
                                )}
                            </div>
                        ) : (
                            <div className="flex min-h-[240px] flex-col items-center justify-center rounded-lg border border-dashed border-border text-center">
                                <ImagePlus className="mb-4 size-11 text-stone-400" />
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t(animeMode ? "animeWorkshop.empty" : "imageWorkbench.empty")} />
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
                multiple={!animeMode}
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
                    onPreviewLog={(log) => void previewGenerationLog(log)}
                />
            </Drawer>
            <Drawer title={t("workbench.settings")} placement="bottom" size="82vh" open={settingsOpen} onClose={() => setSettingsOpen(false)}>
                <div className="grid grid-cols-2 gap-3 pb-4">
                    <GenerationSettings config={effectiveConfig} model={model} updateConfig={updateConfig} openConfigDialog={openConfigDialog} />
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
            <MediaDeleteDialog targets={deletionTargets} beforeDelete={checkDeletion} onCancel={() => { setDeleteConfirmOpen(false); setDeletingResult(null); }} onDeleted={deleteSelectedLogs} />
        </div>
    );
}

function GenerationSettings({ config, model, updateConfig, openConfigDialog }: { config: AiConfig; model: string; updateConfig: UpdateAiConfig; openConfigDialog: (shouldPromptContinue?: boolean) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();

    return (
        <>
            <div className="col-span-2 min-w-0">
                <span className="mb-1.5 block text-sm font-semibold sm:mb-2 sm:text-base">{t("workbench.model")}</span>
                <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
                    <div className="min-w-0 flex-1">
                        <WorkflowModelPicker config={config} value={model} onChange={(value) => updateConfig("imageModel", value)} capability="image" fullWidth onMissingConfig={() => openConfigDialog(false)} />
                    </div>
                    <div className="min-w-0 flex-1">
                        <BaseModelPicker config={config} value={model} onChange={(value) => updateConfig("imageModel", value)} fullWidth />
                    </div>
                </div>
            </div>
            <div className="col-span-2">
                <ImageSettingsPanel config={config} onConfigChange={(key, value) => updateConfig(key, value)} theme={theme} showTitle={false} className="space-y-4" maxCount={10} />
            </div>
        </>
    );
}

function ResultImageCard({
    image,
    contain = false,
    index,
    onEdit,
    onDownload,
    onDelete,
    deleteDisabled,
}: {
    image: GeneratedImage;
    contain?: boolean;
    index: number;
    onEdit: (image: GeneratedImage, index: number) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
    onDelete: () => void;
    deleteDisabled: boolean;
}) {
    const { t } = useTranslation();
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    return (
        <div className="overflow-hidden rounded-lg border border-stone-200 bg-background dark:border-stone-800">
            <Image
                src={previewUrlFor(image.storageKey) || image.dataUrl}
                preview={{ src: image.dataUrl }}
                alt={t("imageWorkbench.resultAlt", { count: index + 1 })}
                className={contain ? "!h-auto !w-full object-contain" : "aspect-square object-cover"}
                styles={contain ? { root: { width: "100%" }, image: { width: "100%", height: "auto" } } : undefined}
            />
            <div className="space-y-2 border-t border-stone-200 px-3 py-2.5 dark:border-stone-800">
                <div className="flex min-w-0 flex-wrap gap-x-2 gap-y-1 text-xs text-stone-500 dark:text-stone-400">
                    <span>
                        {image.width}x{image.height}
                    </span>
                    <span>{formatBytes(image.bytes)}</span>
                    <span>{formatDuration(image.durationMs)}</span>
                </div>
                <div className="grid min-w-0 gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 110px), 1fr))" }}>
                    <Tooltip title={t("imageWorkbench.addReference")}>
                        <Button className={RESULT_ACTION_BUTTON_CLASS} size="small" icon={<PenLine className="size-3.5" />} onClick={() => void onEdit(image, index)}>
                            {t("imageWorkbench.addReference")}
                        </Button>
                    </Tooltip>
                    <Tooltip title={t("common.download")}>
                        <Button className={RESULT_ACTION_BUTTON_CLASS} size="small" icon={<Download className="size-3.5" />} onClick={() => onDownload(image, index)}>
                            {t("common.download")}
                        </Button>
                    </Tooltip>
                    <Tooltip title="删除此结果及对应本地文件；其他记录或画布共用引用也会失效">
                        <Button danger disabled={deleteDisabled} className={RESULT_ACTION_BUTTON_CLASS} size="small" icon={<Trash2 className="size-3.5" />} onClick={onDelete}>
                            {t("imageWorkbench.deleteResult")}
                        </Button>
                    </Tooltip>
                </div>
            </div>
        </div>
    );
}

function PendingImageCard({ taskStatus, steps, error }: Pick<GenerationResult, "taskStatus" | "steps" | "error">) {
    const { t } = useTranslation();
    return (
        <div className="relative aspect-square overflow-hidden rounded-lg border border-dashed border-stone-300 bg-stone-50 dark:border-stone-700 dark:bg-stone-900">
            <div
                className="absolute inset-0 opacity-60"
                style={{
                    backgroundImage: "radial-gradient(circle, rgba(120,113,108,0.35) 1.4px, transparent 1.6px)",
                    backgroundSize: "16px 16px",
                }}
            />
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-stone-500 dark:text-stone-400">
                <LoaderCircle className="size-6 animate-spin" />
                <span>{error ? t("workbench.interrupted") : taskStatus === "queued" ? t("workbench.queued") : taskStatus === "cancelling" ? t("workbench.cancelling") : t("workbench.generating")}</span>
                {steps?.total ? (
                    <span>
                        {steps.step} / {steps.total}
                    </span>
                ) : null}
            </div>
        </div>
    );
}

// 产物已在网关落盘、但本地缩略 blob 丢失时，不能退化成「生成中」——
// 记录状态已经是 success，只是取不回图。给一条按任务 ID 重新取回的路径。
function MissingImageCard({ error, recovering, onRecover }: { error?: string; recovering: boolean; onRecover: () => void }) {
    const { t } = useTranslation();
    return (
        <div className="overflow-hidden rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-950 dark:bg-amber-950/20">
            <div className="flex aspect-square flex-col items-center justify-center gap-3 p-5 text-center">
                <div className="text-sm font-medium text-amber-700 dark:text-amber-300">{t("imageWorkbench.imageMissing", { defaultValue: "图片已完成，但本地副本读不到" })}</div>
                <Typography.Paragraph ellipsis={{ rows: 3 }} className="!mb-0 !text-xs !text-amber-600 dark:!text-amber-300">
                    {error || t("imageWorkbench.imageMissingHint", { defaultValue: "结果仍在网关，可按任务 ID 重新取回，不会重新生成。" })}
                </Typography.Paragraph>
            </div>
            <div className="flex justify-end border-t border-amber-200 p-3 dark:border-amber-950">
                <Button size="small" loading={recovering} onClick={onRecover}>
                    {t("imageWorkbench.recoverImage", { defaultValue: "重新取回" })}
                </Button>
            </div>
        </div>
    );
}

function FailedImageCard({ error, onRetry }: { error: string; onRetry: () => void }) {
    const { t } = useTranslation();
    return (
        <div className="overflow-hidden rounded-lg border border-red-200 bg-red-50 dark:border-red-950 dark:bg-red-950/20">
            <div className="flex aspect-square flex-col items-center justify-center gap-3 p-5 text-center">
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

export function imageLogResults(log: GenerationLog): GenerationResult[] {
    if (Array.isArray(log.results)) return log.results;
    const results: GenerationResult[] = log.images.map((image) => ({ id: image.id, status: "success", image }));
    const missing = generationIsActive(log) ? Math.max(1, log.imageCount - results.length) : log.failCount || (!results.length && log.status !== "success" ? 1 : 0);
    return [...results, ...Array.from({ length: missing }, (_, index): GenerationResult => ({ id: `${log.id}-missing-${index}`, status: generationIsActive(log) ? "pending" : "failed", error: log.error || i18n.t("workbench.generationFailed") }))];
}

export function runImageGeneration(log: GenerationLog, config: AiConfig, agentTaskId?: string) {
    if (imageTaskBaseUrl(config)) return runAsyncImageGeneration(log, config, false, agentTaskId);
    if (imageGenerationLogs.isRunning(log.id)) return imageGenerationLogs.run(log.id, async () => {});
    const controller = new AbortController();
    imageControllers.set(log.id, controller);
    return imageGenerationLogs.run(log.id, async () => {
        const updateAgent = useWorkbenchAgentStore.getState().updateTask;
        const updateResults = async (index: number, patch: Partial<GenerationResult>) => {
            const current = imageGenerationLogs.get(log.id)!;
            const results = updateResultAt(current.results || [], index, patch);
            const images = results.flatMap((item) => (item.image ? [item.image] : []));
            await imageGenerationLogs.update(log.id, {
                results,
                images,
                successCount: results.filter((item) => item.status === "success").length,
                failCount: results.filter((item) => item.status === "failed").length,
                durationMs: Date.now() - log.createdAt,
            });
        };
        try {
            await imageGenerationLogs.save(log);
            if (controller.signal.aborted) throw new DOMException("取消", "AbortError");
            await imageGenerationLogs.update(log.id, { status: "running" });
            if (agentTaskId) updateAgent(agentTaskId, { status: "running", error: undefined });
            await Promise.all(
                (log.results || []).map(async (_, index) => {
                    try {
                        const options = { signal: controller.signal };
                        const outputs = log.references.length ? await requestEdit(config, log.prompt, log.references, options) : await requestGeneration(config, log.prompt, options);
                        if (!outputs.length) throw new Error(i18n.t("imageWorkbench.missingResult"));
                        for (const [outputIndex, output] of outputs.entries()) {
                            if (controller.signal.aborted) throw new DOMException("取消", "AbortError");
                            const stored = await uploadImage(output.dataUrl);
                            const image: GeneratedImage = {
                                id: `${log.id}:${index}:${outputIndex}`,
                                dataUrl: stored.url,
                                storageKey: stored.storageKey,
                                durationMs: Date.now() - log.createdAt,
                                width: stored.width,
                                height: stored.height,
                                bytes: stored.bytes,
                                mimeType: stored.mimeType,
                            };
                            let resultIndex = index;
                            if (outputIndex) {
                                const current = imageGenerationLogs.get(log.id)!;
                                resultIndex = current.results!.length;
                                await imageGenerationLogs.update(log.id, { results: [...current.results!, { id: image.id, status: "pending" }] });
                            }
                            // 先记产物再归档，目录写失败仍能查看/下载，不重新采样。
                            await updateResults(resultIndex, { image });
                            await archiveGenerationOutput(log.id, image.id, {
                                kind: "image",
                                title: log.title,
                                coverUrl: image.dataUrl,
                                source: i18n.t(isAnimeToRealModel(log.model) ? "navigation.animeToReal" : "imageWorkbench.source"),
                                tags: [],
                                data: { ...image, mimeType: image.mimeType || "image/png" },
                                metadata: { source: isAnimeToRealModel(log.model) ? "anime-to-real" : "image-page", prompt: log.prompt, model: log.model, params: log.config.params },
                            });
                            await updateResults(resultIndex, { status: "success", image, error: undefined });
                        }
                    } catch (error) {
                        await updateResults(index, { status: "failed", error: controller.signal.aborted ? i18n.t("workbench.cancelled", { defaultValue: "已取消" }) : error instanceof Error ? error.message : i18n.t("workbench.generationFailed") });
                    }
                }),
            );
            const current = imageGenerationLogs.get(log.id)!;
            const error = current.results?.find((item) => item.error)?.error;
            const status = controller.signal.aborted ? "cancelled" : current.failCount ? "failed" : "success";
            await imageGenerationLogs.update(log.id, { status, error, durationMs: Date.now() - log.createdAt });
            if (agentTaskId) updateAgent(agentTaskId, { status: status === "success" ? "succeeded" : "failed", successCount: current.successCount, failCount: current.failCount, error });
        } catch (error) {
            const detail = error instanceof Error ? error.message : i18n.t("workbench.generationFailed");
            const current = imageGenerationLogs.get(log.id) || log;
            await imageGenerationLogs
                .update(log.id, { status: controller.signal.aborted ? "cancelled" : "failed", error: detail, results: imageLogResults(current).map((item) => (item.status === "pending" ? { ...item, status: "failed", error: detail } : item)) })
                .catch(() => undefined);
            if (agentTaskId) updateAgent(agentTaskId, { status: "failed", error: detail });
        } finally {
            imageControllers.delete(log.id);
        }
    });
}

export function runAsyncImageGeneration(log: GenerationLog, config: AiConfig, resume: boolean, agentTaskId?: string) {
    if (isAnimeToRealModel(log.model)) config = animeToRealConfig(config, LOCAL_GATEWAY_BASE_URL, { model: log.model, size: log.config.size, count: "1", params: log.config.params });
    return imageGenerationLogs.run(log.id, async () => {
        const patchResult = async (id: string, patch: Partial<GenerationResult>) => {
            const current = imageGenerationLogs.get(log.id)!;
            const results = (current.results || []).map((item) => (item.id === id ? { ...item, ...patch } : item));
            await imageGenerationLogs.update(log.id, {
                results,
                images: results.flatMap((item) => (item.image ? [item.image] : [])),
                successCount: results.filter((item) => item.status === "success").length,
                failCount: results.filter((item) => item.status === "failed").length,
            });
        };
        try {
            if (!resume) {
                await imageGenerationLogs.save(log);
                await ensureImageTaskSupport(imageTaskBaseUrl(config));
                if (imageGenerationLogs.get(log.id)?.cancelRequested) {
                    await imageGenerationLogs.update(log.id, { status: "cancelled", results: (log.results || []).map((item) => ({ ...item, status: "failed", taskStatus: "cancelled", error: i18n.t("workbench.cancelled") })) });
                    return;
                }
                const results = (log.results || []).map((item) => ({ ...item, task: { id: createImageTaskId(), baseUrl: imageTaskBaseUrl(config) } }));
                // 整批 ID 先落盘；刷新只恢复查询，不再提交其中任何一张。
                await imageGenerationLogs.update(log.id, { results });
            }
            await imageGenerationLogs.update(log.id, { status: "running", resumeAvailable: false, error: undefined });
            const slots = imageGenerationLogs.get(log.id)!.results || [];
            await Promise.all(
                slots
                    .filter((slot) => slot.status === "pending" && slot.task && !slot.id.includes(":output:"))
                    .map(async (slot) => {
                        const task = slot.task!;
                        try {
                            if (!resume && imageGenerationLogs.get(log.id)?.cancelRequested) {
                                await patchResult(slot.id, { status: "failed", taskStatus: "cancelled", error: i18n.t("workbench.cancelled") });
                                return;
                            }
                            if (!resume) {
                                const options = {
                                    task,
                                    submitOnly: true,
                                    params: isAnimeToRealModel(log.model) ? config.params : log.config.params,
                                    negative: typeof log.config.params?.negativePrompt === "string" ? log.config.params.negativePrompt : undefined,
                                };
                                if (log.references.length) await requestEdit(config, log.prompt, log.references, options);
                                else await requestGeneration(config, log.prompt, options);
                            }
                            if (imageGenerationLogs.get(log.id)?.cancelRequested) {
                                if (!resume) {
                                    // 未提交的 slot 可以本地结束；已提交者仍需后端确认。
                                    try {
                                        await cancelImageTask(task);
                                    } catch (error) {
                                        throw new ImageTaskError(error instanceof Error ? error.message : "取消尚未确认");
                                    }
                                } else await cancelImageTask(task);
                            }
                            const outputs = await waitForImageTask(task, {
                                onProgress: (progress) => {
                                    // publish 同步更新，写入仍排队；不能覆盖其它 slot 的新结果。
                                    void patchResult(slot.id, { taskStatus: progress.status, steps: progress.steps, error: undefined }).catch(() => undefined);
                                },
                            });
                            for (const [position, output] of outputs.entries()) {
                                const index = Number(output.id?.match(/:(\d+)$/)?.[1] ?? position);
                                const resultId = index ? `${slot.id}:output:${index}` : slot.id;
                                const current = imageGenerationLogs.get(log.id)!;
                                const previous = current.results?.find((item) => item.id === resultId);
                                if (previous?.status === "success") continue;
                                let stored: GeneratedImage;
                                if (previous?.image) stored = previous.image;
                                else {
                                    const saved = await uploadImage(output.dataUrl);
                                    stored = { id: `${task.id}:${index}`, dataUrl: saved.url, storageKey: saved.storageKey, width: saved.width, height: saved.height, bytes: saved.bytes, mimeType: saved.mimeType, durationMs: Date.now() - log.createdAt };
                                }
                                if (!previous) await imageGenerationLogs.update(log.id, { results: [...(imageGenerationLogs.get(log.id)!.results || []), { id: resultId, status: "pending", task }] });
                                await patchResult(resultId, { image: stored, taskStatus: "completed" });
                                await archiveGenerationOutput(log.id, stored.id, {
                                    kind: "image",
                                    title: log.title,
                                    coverUrl: stored.dataUrl,
                                    source: i18n.t(isAnimeToRealModel(log.model) ? "navigation.animeToReal" : "imageWorkbench.source"),
                                    tags: [],
                                    data: { ...stored, mimeType: stored.mimeType || "image/png" },
                                    metadata: { source: isAnimeToRealModel(log.model) ? "anime-to-real" : "image-page", prompt: log.prompt, model: log.model, params: log.config.params },
                                });
                                await patchResult(resultId, { status: index ? "success" : "pending", error: undefined });
                            }
                            await patchResult(slot.id, { status: "success", error: undefined });
                        } catch (error) {
                            const terminal = error instanceof ImageTaskError && error.terminal;
                            await patchResult(slot.id, {
                                status: terminal ? "failed" : "pending",
                                taskStatus: error instanceof ImageTaskError && error.status === "cancelled" ? "cancelled" : undefined,
                                error: error instanceof Error ? error.message : String(error),
                            });
                        }
                    }),
            );
            const current = imageGenerationLogs.get(log.id)!;
            const results = current.results || [];
            const pending = results.some((slot) => slot.status === "pending");
            const cancelled = results.some((slot) => slot.taskStatus === "cancelled");
            const status = pending ? "interrupted" : cancelled ? "cancelled" : results.some((slot) => slot.status === "failed") ? "failed" : "success";
            await imageGenerationLogs.update(log.id, { status, resumeAvailable: pending, error: results.find((slot) => slot.error)?.error, durationMs: Date.now() - log.createdAt });
            if (agentTaskId) useWorkbenchAgentStore.getState().updateTask(agentTaskId, { status: status === "success" ? "succeeded" : "failed", successCount: current.successCount, failCount: current.failCount, error: current.error });
        } catch (error) {
            const current = imageGenerationLogs.get(log.id) || log;
            const resumable = Boolean(current.results?.some((slot) => slot.task && slot.status === "pending"));
            const detail = error instanceof Error ? error.message : String(error);
            const results = resumable ? current.results : imageLogResults(current).map((item) => (item.status === "pending" ? { ...item, status: "failed" as const, error: detail } : item));
            await imageGenerationLogs.update(log.id, { status: resumable ? "interrupted" : "failed", resumeAvailable: resumable, error: detail, results, failCount: results?.filter((item) => item.status === "failed").length || 0 }).catch(() => undefined);
        }
    });
}

export async function stopImageGeneration(log: GenerationLog) {
    if (imageControllers.has(log.id)) {
        imageControllers.get(log.id)?.abort("user-stop");
        return;
    }
    await imageGenerationLogs.update(log.id, { cancelRequested: true });
    const tasks = new Map((log.results || []).filter((item) => item.status === "pending" && item.task).map((item) => [item.task!.id, item.task!]));
    const cancelled = await Promise.allSettled([...tasks.values()].map(cancelImageTask));
    const failed = cancelled.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") await imageGenerationLogs.update(log.id, { error: String(failed.reason), resumeAvailable: true });
}

export async function deleteImageResult(logId: string, resultId: string) {
    const log = imageGenerationLogs.get(logId);
    if (!log || generationIsActive(log) || imageGenerationLogs.isRunning(logId) || log.resumeAvailable) return;
    const results = imageLogResults(log).filter((item) => item.id !== resultId);
    await imageGenerationLogs.update(logId, {
        results,
        images: results.flatMap((item) => (item.image ? [item.image] : [])),
        imageCount: results.length,
        successCount: results.filter((item) => item.status === "success").length,
        failCount: results.filter((item) => item.status === "failed").length,
    });
}

function updateResultAt(results: GenerationResult[], index: number, next: Partial<GenerationResult>) {
    return results.map((item, itemIndex) => (itemIndex === index ? { ...item, ...next } : item));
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
                <div>
                    <h2 className="text-base font-semibold">{t("workbench.logs")}</h2>
                </div>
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
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const thumbnails = log.images.filter((image) => image.dataUrl).slice(0, 4);
    const resolution = log.images.find((image) => image.width && image.height) ? `${log.images.find((image) => image.width && image.height)!.width}x${log.images.find((image) => image.width && image.height)!.height}` : log.size || "-";
    const modelLabel = modelOptionLabel(useConfigStore.getState().config, log.model) || log.model || "-";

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
                    <span>{t("workbench.itemCount", { count: log.imageCount })}</span>
                    <span className="text-blue-700 dark:text-blue-300">{t("workbench.successCount", { count: log.successCount ?? log.imageCount })}</span>
                    {log.failCount ? <span className="text-red-600 dark:text-red-300">{t("workbench.failCount", { count: log.failCount })}</span> : null}
                </div>
                <dl className="generation-log-details">
                    <div><dt>{t("imageWorkbench.model", { defaultValue: "模型" })}</dt><dd title={modelLabel}>{modelLabel}</dd></div>
                    <div><dt>{t("imageWorkbench.resolution", { defaultValue: "分辨率" })}</dt><dd>{resolution}</dd></div>
                </dl>
                {thumbnails.length ? (
                    <div className="generation-log-thumbnails">
                        {thumbnails.map((image) => (
                            <img key={image.id} src={previewUrlFor(image.storageKey) || image.dataUrl} alt="" loading="lazy" className="generation-log-thumbnail" />
                        ))}
                    </div>
                ) : null}
                {log.error ? <div className="generation-log-error">{log.error}</div> : null}
                <div className="generation-log-footer">
                    <span>{log.time}</span>
                    <span>{formatDuration(log.durationMs)}</span>
                </div>
            </button>
        </article>
    );
}

function readStoredLogs() {
    if (typeof window === "undefined") return Promise.resolve([]);
    return readImageLogs();
}

async function readImageLogs() {
    const values: GenerationLog[] = [];
    await logStore.iterate<GenerationLog, void>((value) => {
        values.push(value);
    });
    return (await Promise.all(values.map(normalizeLog))).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

async function normalizeLog(log: Partial<GenerationLog>): Promise<GenerationLog> {
    const references = await Promise.all(
        (log.references || []).map(async (item) => {
            void ensureImagePreview(item.storageKey);
            return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) };
        }),
    );
    const images = await Promise.all(
        (log.images || []).map(async (item) => {
            void ensureImagePreview(item.storageKey);
            return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) };
        }),
    );
    const config = normalizeLogConfig(log);
    return {
        id: log.id || nanoid(),
        createdAt: log.createdAt || Date.now(),
        title: log.title || log.model || i18n.t("workbench.untitled"),
        prompt: log.prompt || log.title || "",
        time: log.time || new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model: log.model || config.imageModel || "",
        config,
        references,
        durationMs: log.durationMs || 0,
        successCount: log.successCount ?? log.imageCount ?? 0,
        failCount: log.failCount || 0,
        imageCount: log.imageCount || log.successCount || 0,
        size: log.size || config.size || "",
        quality: log.quality || config.quality || "",
        status: log.status || "success",
        cancelRequested: log.cancelRequested,
        resumeAvailable: log.resumeAvailable,
        error: log.error,
        results: log.results?.map((item) => ({ ...item, image: item.image ? images.find((image) => image.id === item.image?.id) || item.image : undefined })),
        images,
    };
}

function serializeLog(log: GenerationLog): GenerationLog {
    return {
        ...log,
        references: log.references.map((item) => ({ ...item, dataUrl: item.storageKey ? "" : item.dataUrl })),
        images: log.images.map((image) => ({ ...image, dataUrl: image.storageKey ? "" : image.dataUrl })),
        results: log.results?.map((item) => ({ ...item, image: item.image ? { ...item.image, dataUrl: item.image.storageKey ? "" : item.image.dataUrl } : undefined })),
    };
}

function normalizeLogConfig(log: Partial<GenerationLog>): GenerationLogConfig {
    return {
        model: log.config?.model || log.model || "",
        imageModel: log.config?.imageModel || log.model || "",
        quality: log.config?.quality || log.quality || "",
        size: log.config?.size || log.size || "",
        params: log.config?.params,
        count: log.config?.count || String(log.imageCount || log.successCount || 1),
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

function buildLog({
    prompt,
    model,
    config,
    references,
    durationMs,
    successCount,
    failCount,
    status,
    images,
}: {
    prompt: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    status: GenerationLog["status"];
    images: GeneratedImage[];
}): GenerationLog {
    const logConfig = {
        model: config.model,
        imageModel: config.imageModel,
        quality: config.quality,
        size: config.size,
        count: config.count,
        params: config.params,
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
        successCount,
        failCount,
        imageCount: Number(logConfig.count) || successCount,
        size: logConfig.size,
        quality: logConfig.quality,
        status,
        images,
    };
}
