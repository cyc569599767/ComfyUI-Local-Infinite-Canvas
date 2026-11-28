import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { Alert, App, Button, Empty, Input, InputNumber, Modal, Select, Tag } from "antd";
import { AudioLines, CheckCircle2, Download, Film, FolderOpen, History, ImagePlus, LoaderCircle, Maximize2, Plus, RefreshCw, ShieldCheck, Sparkles, Square, Upload } from "lucide-react";
import { saveAs } from "file-saver";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { CANVAS_ASSET_MIME, resolveDraggedAsset } from "@/lib/canvas/asset-drag";
import { generationIsActive } from "@/lib/generation-log";
import {
    LIP_SYNC_RATIOS,
    cancelLipSyncGeneration,
    checkLipSyncDependencies,
    createLipSyncLog,
    createLipSyncMediaGuard,
    lipSyncDrafts,
    lipSyncError,
    lipSyncGenerationLogs,
    lipSyncSize,
    newLipSyncDraft,
    prepareLipSyncMedia,
    runLipSyncGeneration,
    type LipSyncDraft,
    type LipSyncLog,
    type LipSyncMediaKind,
    type LipSyncReference,
} from "@/lib/lip-sync";
import { getMediaBlob } from "@/services/file-storage";
import { useAssetStore } from "@/stores/use-asset-store";
import type { ReferenceAudio } from "@/types/media";

const card = "app-panel";
const statusLabels = { pending: "等待提交", queued: "准备 / 排队", running: "生成中", success: "已完成", failed: "失败", cancelled: "已停止", interrupted: "待恢复" };
const quickPrompts = ["女人正在唱歌", "男人正在唱歌", "女人正在说话", "男人正在说话"];
const timeLabel = (time: number) => new Date(time).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

export default function LipSyncPage() {
    const { message } = App.useApp();
    const { logs, ready, error: logError } = useSyncExternalStore(lipSyncGenerationLogs.subscribe, lipSyncGenerationLogs.getSnapshot);
    const { draft, ready: draftReady, error: draftError } = useSyncExternalStore(lipSyncDrafts.subscribe, lipSyncDrafts.getSnapshot);
    const [dependency, setDependency] = useState<{ checking: boolean; checked: boolean; error: string }>({ checking: false, checked: false, error: "" });
    const [assetKind, setAssetKind] = useState<LipSyncMediaKind | null>(null);
    const [uploading, setUploading] = useState<Partial<Record<LipSyncMediaKind, boolean>>>({});
    const [expanded, setExpanded] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const referenceInput = useRef<HTMLInputElement>(null);
    const audioInput = useRef<HTMLInputElement>(null);
    const resultVideoRef = useRef<HTMLVideoElement>(null);
    const expandedVideoRef = useRef<HTMLVideoElement>(null);
    const playbackTimeRef = useRef(0);
    const mediaGuard = useRef(createLipSyncMediaGuard());
    const active = logs.find((log) => log.id === draft.activeLogId);
    const busy = active ? generationIsActive(active) : false;
    const inputBusy = Boolean(uploading.image || uploading.video || uploading.audio);
    const locked = !ready || !draftReady;
    const reference = draft.reference;
    let size = "",
        sizeError = "";
    try {
        size = lipSyncSize(draft);
    } catch (error) {
        sizeError = lipSyncError(error);
    }
    const duration = (draft.audio?.durationMs || 0) / 1000;
    const effectiveDuration = Number(draft.firstSeconds) > 0 ? Math.min(duration || Infinity, Number(draft.firstSeconds)) : duration;

    async function load() {
        try {
            await lipSyncGenerationLogs.load();
            await lipSyncDrafts.load(lipSyncGenerationLogs.getSnapshot().logs);
            for (const log of lipSyncGenerationLogs.getSnapshot().logs) {
                if (generationIsActive(log) || log.resumeAvailable) void runLipSyncGeneration(log, true).catch((error) => message.error(lipSyncError(error)));
            }
        } catch (error) {
            message.error(lipSyncError(error));
        }
    }
    useEffect(() => {
        void load();
        // 页面离开只使迟到的上传回写失效，不取消后台生成或轮询。
        return () => mediaGuard.current.invalidate();
    }, []);

    const saveDraft = (next: LipSyncDraft) => {
        void lipSyncDrafts.save(next).catch((error) => message.error(lipSyncError(error)));
    };
    const patchDraft = (patch: Partial<LipSyncDraft>) => saveDraft({ ...lipSyncDrafts.getSnapshot().draft, ...patch, activeLogId: null });
    function switchDraft(next: LipSyncDraft) {
        mediaGuard.current.invalidate();
        setUploading({});
        setAssetKind(null);
        setExpanded(false);
        saveDraft(next);
    }
    async function checkDependencies() {
        setDependency({ checking: true, checked: false, error: "" });
        try {
            await checkLipSyncDependencies();
            setDependency({ checking: false, checked: true, error: "" });
        } catch (error) {
            setDependency({ checking: false, checked: true, error: lipSyncError(error) });
        }
    }
    async function addMedia(kind: LipSyncMediaKind, input: Parameters<typeof prepareLipSyncMedia>[1]) {
        const isCurrent = mediaGuard.current.begin(kind);
        setUploading((value) => ({ ...value, [kind]: true }));
        try {
            const media = await prepareLipSyncMedia(kind, input);
            if (!isCurrent()) return;
            if (kind === "audio") patchDraft({ audio: media as ReferenceAudio });
            else patchDraft({ reference: media as LipSyncReference, inputKind: kind });
        } catch (error) {
            if (isCurrent()) message.error(lipSyncError(error));
        } finally {
            if (isCurrent()) setUploading((value) => ({ ...value, [kind]: false }));
        }
    }
    function insertAsset(payload: InsertAssetPayload) {
        const kind = assetKind;
        setAssetKind(null);
        if (!kind || payload.kind !== kind) return;
        void addMedia(kind, { name: payload.title, storageKey: payload.storageKey, url: payload.kind === "image" ? payload.dataUrl : payload.url, ...(payload.kind === "video" ? { width: payload.width, height: payload.height } : {}) });
    }
    function dropMedia(event: DragEvent, kind: LipSyncMediaKind) {
        event.preventDefault();
        if (locked) return;
        const raw = event.dataTransfer.getData(CANVAS_ASSET_MIME);
        if (raw) {
            const asset = resolveDraggedAsset(raw, useAssetStore.getState().assets);
            if (!asset || asset.kind !== kind) {
                message.warning("请拖入与当前素材类型一致的资产");
                return;
            }
            void addMedia(kind, {
                name: asset.title,
                storageKey: asset.data.storageKey,
                url: asset.kind === "image" ? asset.data.dataUrl : asset.data.url,
                ...(asset.kind === "image" || asset.kind === "video" ? { width: asset.data.width, height: asset.data.height } : {}),
                ...(asset.kind !== "image" ? { durationMs: asset.data.durationMs } : {}),
            });
            return;
        }
        const file = event.dataTransfer.files[0];
        if (file) void addMedia(kind, file);
    }
    async function generate() {
        if (submitting || locked || inputBusy || busy) return;
        setSubmitting(true);
        try {
            const log = createLipSyncLog(lipSyncDrafts.getSnapshot().draft);
            mediaGuard.current.invalidate();
            await lipSyncDrafts.save(log.input);
            // 不 await 整段生成，执行锁属于模块，不属于页面生命周期。
            void runLipSyncGeneration(log).catch((error) => message.error(lipSyncError(error)));
        } catch (error) {
            message.error(lipSyncError(error));
        } finally {
            setSubmitting(false);
        }
    }
    async function download(log: LipSyncLog) {
        try {
            const blob = log.video?.storageKey ? await getMediaBlob(log.video.storageKey) : null;
            if (!blob) throw new Error("本地副本不可用，请先从原任务取回视频");
            saveAs(blob, `对口型-${log.task.id}.mp4`);
        } catch (error) {
            message.error(lipSyncError(error));
        }
    }
    const resume = (log: LipSyncLog) => {
        void runLipSyncGeneration(log, true).catch((error) => message.error(lipSyncError(error)));
    };
    const openExpanded = () => {
        playbackTimeRef.current = resultVideoRef.current?.currentTime || 0;
        resultVideoRef.current?.pause();
        setExpanded(true);
    };
    const closeExpanded = () => {
        playbackTimeRef.current = expandedVideoRef.current?.currentTime || 0;
        expandedVideoRef.current?.pause();
        if (resultVideoRef.current) resultVideoRef.current.currentTime = playbackTimeRef.current;
        setExpanded(false);
    };

    return (
        <div className="app-fixed-layout bg-background text-foreground">
            <div className="app-page-content app-fixed-layout gap-3">
                <header className="app-page-header app-fixed-header" data-fixed-title>
                    <h1 className="app-page-title flex items-center gap-2"><AudioLines className="size-5 text-muted-foreground" />对口型视频</h1>
                    <div className="app-header-actions">
                        <Button data-execute-action type="primary" loading={submitting} disabled={locked || inputBusy || busy || Boolean(sizeError) || !reference?.url || !draft.audio?.url} icon={busy ? <LoaderCircle className="size-4 animate-spin" /> : <Sparkles className="size-4" />} onClick={() => void generate()}>{busy ? "任务正在后台执行" : "开始生成"}</Button>
                        <Button icon={<ShieldCheck className="size-4" />} loading={dependency.checking} onClick={() => void checkDependencies()}>
                            依赖检查
                        </Button>
                        <Button title="新建不删除历史" disabled={locked} icon={<Plus className="size-4" />} onClick={() => switchDraft(newLipSyncDraft())}>
                            新建
                        </Button>
                        {active && (active.resumeAvailable || (active.status === "success" && !active.video?.url)) ? <Button size="small" icon={<RefreshCw className="size-3.5" />} onClick={() => resume(active)}>{active.remoteCompleted || active.status === "success" ? "取回 / 保存原视频" : "继续查询原任务"}</Button> : null}
                        {active && (busy || active.resumeAvailable) && !active.remoteCompleted ? <Button danger size="small" icon={<Square className="size-3.5" />} onClick={() => void cancelLipSyncGeneration(active.id).catch((error) => message.error(lipSyncError(error)))}>停止任务</Button> : null}
                    </div>
                </header>
                <div className="app-studio-notices space-y-3">
                {logError || draftError ? (
                    <Alert
                        type="error"
                        showIcon
                        title="本地记录保存或读取失败"
                        description={logError || draftError}
                        action={
                            <Button size="small" onClick={() => void load()}>
                                重新读取
                            </Button>
                        }
                    />
                ) : null}
                {dependency.checked ? <Alert type={dependency.error ? "warning" : "success"} showIcon title={dependency.error ? "依赖暂不可用，不能提交" : "工作流、模型节点和可恢复任务协议已就绪"} description={dependency.error || undefined} /> : null}
                </div>
                <div className="app-studio-columns">
                    <section className={`${card} app-workbench-panel`}>
                        <div className="app-panel-heading" data-fixed-title>
                            <h2 className="flex items-center gap-2 text-sm font-semibold">
                                <ImagePlus className="size-4 text-muted-foreground" />
                                人物图片 / 视频
                            </h2>
                            <div className="flex gap-1 rounded-lg bg-muted p-1">
                                {(["image", "video"] as const).map((kind) => (
                                    <Button
                                        key={kind}
                                        size="small"
                                        type={draft.inputKind === kind ? "primary" : "text"}
                                        disabled={locked}
                                        onClick={() => {
                                            if (kind !== draft.inputKind) {
                                                mediaGuard.current.invalidate();
                                                setUploading({});
                                                patchDraft({ inputKind: kind, reference: undefined });
                                            }
                                        }}
                                    >
                                        {kind === "image" ? "图片参考" : "视频参考"}
                                    </Button>
                                ))}
                            </div>
                        </div>
                        <div className="app-scroll-body thin-scrollbar space-y-3" data-scroll-body>
                        <div
                            onDragOver={(event) => event.preventDefault()}
                            onDrop={(event) => dropMedia(event, draft.inputKind)}
                            className="relative flex min-h-[200px] items-center justify-center overflow-hidden rounded-lg border border-dashed border-border bg-muted/50"
                        >
                            {reference?.url ? (
                                reference.kind === "image" ? (
                                    <img src={reference.url} alt={reference.name} className="max-h-[360px] w-full object-contain" />
                                ) : (
                                    <video key={reference.url} src={reference.url} controls playsInline preload="metadata" className="max-h-[360px] w-full" />
                                )
                            ) : (
                                <div className="flex flex-col items-center gap-3 p-8 text-center">
                                    <div className="rounded-full border border-border bg-card p-4">{draft.inputKind === "image" ? <ImagePlus className="size-8 text-muted-foreground" /> : <Film className="size-8 text-muted-foreground" />}</div>
                                    <p className="text-sm font-medium">拖入人物{draft.inputKind === "image" ? "图片" : "视频"}</p>
                                    <p className="max-w-xs text-xs leading-5 text-muted-foreground">建议单人、正脸清晰、无遮挡。</p>
                                    <Button icon={<Upload className="size-4" />} disabled={locked} onClick={() => referenceInput.current?.click()}>
                                        上传{draft.inputKind === "image" ? "图片" : "视频"}
                                    </Button>
                                </div>
                            )}
                            {uploading.image || uploading.video ? (
                                <div className="absolute inset-0 flex items-center justify-center gap-2 bg-background/80 text-sm">
                                    <LoaderCircle className="size-5 animate-spin" />
                                    正在保存素材…
                                </div>
                            ) : null}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={reference?.name}>
                                {reference ? `${reference.name} · ${reference.width || "?"} × ${reference.height || "?"}` : "尚未选择人物参考"}
                            </p>
                            <div className="flex gap-2">
                                <Button size="small" disabled={locked} icon={<Upload className="size-3.5" />} onClick={() => referenceInput.current?.click()}>
                                    {reference ? "换一个" : "上传"}
                                </Button>
                                <Button size="small" disabled={locked} icon={<FolderOpen className="size-3.5" />} onClick={() => setAssetKind(draft.inputKind)}>
                                    从资产选择
                                </Button>
                            </div>
                        </div>
                        <p className="text-xs leading-5 text-muted-foreground">{draft.inputKind === "video" ? "视频作为人物与动作参考驱动重新生成，不是对原片逐帧只改口型。" : "图片参考驱动新视频，人物身份、服装与构图以参考素材为准。"}</p>
                        <div className="space-y-3 border-t border-border pt-5" onDragOver={(event) => event.preventDefault()} onDrop={(event) => dropMedia(event, "audio")}>
                            <h2 className="app-sticky-heading flex items-center gap-2 text-sm font-semibold">
                                <AudioLines className="size-4 text-muted-foreground" />
                                歌曲 / 音频
                            </h2>
                            {draft.audio?.url ? (
                                <audio key={draft.audio.url} src={draft.audio.url} controls preload="metadata" className="h-12 w-full" />
                            ) : (
                                <button
                                    type="button"
                                    disabled={locked}
                                    className="flex w-full items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/50 p-7 text-sm text-muted-foreground transition hover:bg-muted"
                                    onClick={() => audioInput.current?.click()}
                                >
                                    <Upload className="size-4" />
                                    上传音频，或拖入音频文件 / 资产
                                </button>
                            )}
                            <div className="flex flex-wrap items-center justify-between gap-3">
                                <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                                    {uploading.audio ? "正在保存音频…" : draft.audio ? `${draft.audio.name}${duration ? ` · ${duration.toFixed(1)} 秒` : ""}` : "请选择包含清晰人声的音频"}
                                </p>
                                <div className="flex gap-2">
                                    <Button size="small" disabled={locked} icon={<Upload className="size-3.5" />} onClick={() => audioInput.current?.click()}>
                                        {draft.audio ? "换一首" : "上传音频"}
                                    </Button>
                                    <Button size="small" disabled={locked} icon={<FolderOpen className="size-3.5" />} onClick={() => setAssetKind("audio")}>
                                        从资产选择
                                    </Button>
                                </div>
                            </div>
                            <div className="rounded-lg bg-muted/60 px-3 py-2.5 text-xs leading-5 text-muted-foreground">保留上传音频的原音轨（含伴奏），不自动分离人声。背景音乐过响可能影响口型效果。</div>
                        </div>
                        </div>
                    </section>
                    <div className="app-studio-stack">
                        <section className={`${card} app-workbench-panel`}>
                            <h2 className="app-section-title" data-fixed-title>生成参数</h2>
                            <div className="app-scroll-body thin-scrollbar space-y-4" data-scroll-body>
                            <div>
                                <label htmlFor="lip-sync-prompt" className="mb-2 block text-sm font-semibold">
                                    描述 <span className="font-normal text-muted-foreground">（可以写中文）</span>
                                </label>
                                <Input.TextArea
                                    id="lip-sync-prompt"
                                    value={draft.prompt}
                                    disabled={locked}
                                    onChange={(event) => patchDraft({ prompt: event.target.value })}
                                    autoSize={{ minRows: 3, maxRows: 7 }}
                                    placeholder="描述人物正在唱歌或说话，以及希望呈现的神态和动作"
                                />
                            </div>
                            <div className="flex flex-wrap gap-2">
                                {quickPrompts.map((prompt) => (
                                    <Button key={prompt} size="small" shape="round" disabled={locked} onClick={() => patchDraft({ prompt: `${prompt}，口型跟随音频，保持参考人物的面容、发型和服装一致，镜头稳定。` })}>
                                        {prompt}
                                    </Button>
                                ))}
                            </div>
                            <div className="space-y-2">
                                <h3 className="text-xs font-semibold">清晰度和画面</h3>
                                <div className="flex flex-wrap gap-2">
                                    {(["480", "720", "custom"] as const).map((value) => (
                                        <Button key={value} shape="round" size="small" disabled={locked} type={draft.resolution === value ? "primary" : "default"} onClick={() => patchDraft({ resolution: value })}>
                                            {value === "custom" ? "自定义宽高" : value === "480" ? "480P · 轻量" : "720P · 清晰"}
                                        </Button>
                                    ))}
                                </div>
                                {draft.resolution === "custom" ? (
                                    <div className="flex items-center gap-2">
                                        <InputNumber aria-label="输出宽度" min={32} step={32} value={draft.width} onChange={(value) => patchDraft({ width: value || 0 })} />
                                        <span className="text-muted-foreground">×</span>
                                        <InputNumber aria-label="输出高度" min={32} step={32} value={draft.height} onChange={(value) => patchDraft({ height: value || 0 })} />
                                        <span className="text-xs text-muted-foreground">像素</span>
                                    </div>
                                ) : (
                                    <div className="flex flex-wrap gap-2">
                                        {LIP_SYNC_RATIOS.map((value) => (
                                            <Button key={value} size="small" shape="round" disabled={locked} type={draft.ratio === value ? "primary" : "default"} onClick={() => patchDraft({ ratio: value })}>
                                                {value === "original" ? "原图比例" : value}
                                            </Button>
                                        ))}
                                    </div>
                                )}
                                <p className={`text-xs ${sizeError ? "text-red-500" : "text-muted-foreground"}`}>{sizeError || `输出 ${size.replace("x", " × ")} · 32 像素对齐 · 固定 24 fps`}</p>
                            </div>
                            <div className="grid grid-cols-3 gap-3">
                                <label className="space-y-1.5 text-xs font-medium">
                                    <span>步数</span>
                                    <InputNumber className="!w-full" disabled={locked} min={1} max={50} precision={0} value={draft.steps} onChange={(value) => patchDraft({ steps: value ?? 8 })} />
                                </label>
                                <label className="space-y-1.5 text-xs font-medium">
                                    <span>种子</span>
                                    <Input aria-label="随机种子" disabled={locked} value={draft.seed} placeholder="随机（留空）" onChange={(event) => patchDraft({ seed: event.target.value })} />
                                </label>
                                <label className="space-y-1.5 text-xs font-medium">
                                    <span>只生成前几秒</span>
                                    <Input disabled={locked} value={draft.firstSeconds} placeholder="整段 / 0" inputMode="decimal" onChange={(event) => patchDraft({ firstSeconds: event.target.value })} />
                                </label>
                            </div>
                            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3">
                                <label className="space-y-1.5 text-xs font-medium">
                                    <span>LoRA 强度</span>
                                    <InputNumber className="!w-full" disabled={locked} min={0} max={1.5} step={0.05} value={draft.loraStrength} onChange={(value) => patchDraft({ loraStrength: value ?? 0.75 })} />
                                </label>
                                <label className="space-y-1.5 text-xs font-medium">
                                    <span>Attention</span>
                                    <Select
                                        className="w-full"
                                        disabled={locked}
                                        value={draft.attention}
                                        onChange={(value) => patchDraft({ attention: value })}
                                        options={[
                                            { value: "comfy kitchen attention", label: "comfy kitchen attention" },
                                            { value: "pytorch attention", label: "pytorch attention" },
                                        ]}
                                    />
                                </label>
                            </div>
                            <p className="text-xs leading-5 text-muted-foreground">留空或 0 使用整段音频，时长由音频决定（最长 149 秒；超过 15 秒会明显增加资源占用）。此工作流不提供负向提示词、4 步加速或 Sage 选项。</p>
                            {effectiveDuration > 15 || duration > 149 ? <Alert type="warning" showIcon title="长音频会显著增加显存占用和生成耗时" description="建议先用「只生成前几秒」测试效果，生成时避免同时运行其他大模型任务。" /> : null}
                            </div>
                        </section>
                        <section className={`${card} app-workbench-panel`}>
                            <div className="app-panel-heading" data-fixed-title>
                                <h2 className="flex items-center gap-2 text-sm font-semibold">
                                    <Film className="size-4 text-muted-foreground" />
                                    生成结果
                                </h2>
                                {active ? (
                                    <Tag color={active.status === "success" ? "success" : active.status === "failed" ? "error" : "default"}>{statusLabels[active.status]}</Tag>
                                ) : (
                                    <span className="text-xs text-muted-foreground">完成后自动存入资产库</span>
                                )}
                            </div>
                            <div className="app-scroll-body thin-scrollbar space-y-4" data-scroll-body>
                            {active?.video?.url ? (
                                <>
                                    <video ref={resultVideoRef} key={active.video.url} src={active.video.url} controls playsInline preload="metadata" className="max-h-[400px] w-full rounded-xl bg-black" />
                                    <div className="flex justify-end gap-2">
                                        <Button size="small" icon={<Maximize2 className="size-3.5" />} onClick={openExpanded}>
                                            放大预览
                                        </Button>
                                        <Button size="small" icon={<Download className="size-3.5" />} onClick={() => void download(active)}>
                                            下载视频
                                        </Button>
                                    </div>
                                </>
                            ) : (
                                <div className="flex min-h-[190px] flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/40 p-6 text-center">
                                    {busy ? (
                                        <LoaderCircle className="size-7 animate-spin text-orange-500" />
                                    ) : active?.remoteCompleted || active?.status === "success" ? (
                                        <CheckCircle2 className="size-7 text-muted-foreground" />
                                    ) : (
                                        <Film className="size-7 text-muted-foreground" />
                                    )}
                                    <p className="text-sm">
                                        {busy ? "后台任务正在执行，可离开页面" : active?.remoteCompleted || active?.status === "success" ? "视频已生成，本地副本需要重新取回" : active ? statusLabels[active.status] : "你的人物，准备开口"}
                                    </p>
                                    <p className="max-w-sm text-xs leading-5 text-muted-foreground">{busy ? "刷新后继续查询同一任务，不重复采样。" : "选择人物参考和音频后开始生成；这里只显示最终视频，不把采样预览当作结果。"}</p>
                                </div>
                            )}
                            {active ? (
                                <div className="space-y-2">
                                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                                        <span>{active.size.replace("x", " × ")} · 24 fps</span>
                                        <span>{timeLabel(active.createdAt)}</span>
                                        {active.steps ? (
                                            <span>
                                                采样 {active.steps.step} / {active.steps.total}
                                            </span>
                                        ) : null}
                                    </div>
                                    <p className="break-all font-mono text-[11px] text-muted-foreground">任务 {active.task.id}</p>
                                    {active.error ? <Alert type={active.status === "failed" ? "error" : "warning"} showIcon title={active.error} /> : null}
                                </div>
                            ) : null}
                            </div>
                        </section>
                        <section data-testid="lip-sync-history" className={`${card} app-workbench-panel`}>
                            <div className="app-panel-heading" data-fixed-title>
                                <h2 className="flex items-center gap-2 text-sm font-semibold">
                                    <History className="size-4 text-muted-foreground" />
                                    生成历史 <span className="font-normal text-muted-foreground">{logs.length}</span>
                                </h2>
                                <span className="text-xs text-muted-foreground">点击回显素材和完整参数 · 不删除原文件</span>
                            </div>
                            {!logs.length ? (
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={ready ? "还没有生成记录" : "正在读取本地记录…"} />
                            ) : (
                                <div className="app-scroll-body thin-scrollbar space-y-2" data-scroll-body>
                                    {logs.map((log) => (
                                        <button
                                            key={log.id}
                                            type="button"
                                            onClick={() => switchDraft({ ...log.input, activeLogId: log.id })}
                                            className={`w-full rounded-xl border p-3 text-left transition hover:bg-muted/50 ${draft.activeLogId === log.id ? "border-orange-400/60 bg-orange-500/5" : "border-border"}`}
                                        >
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                                <div className="flex min-w-0 items-center gap-2">
                                                    <Tag className="!m-0" color={log.status === "success" ? "success" : log.status === "failed" ? "error" : "default"}>
                                                        {statusLabels[log.status]}
                                                    </Tag>
                                                    <span className="truncate text-sm font-medium">{log.input.reference?.name || "人物参考"}</span>
                                                </div>
                                                <span className="text-xs text-muted-foreground">
                                                    {timeLabel(log.createdAt)} · {log.size.replace("x", " × ")}
                                                </span>
                                            </div>
                                            <p className="mt-2 line-clamp-1 text-xs text-muted-foreground">{log.input.prompt}</p>
                                            <p className="mt-1 text-[11px] text-muted-foreground">
                                                {log.params.steps} 步 · 种子 {log.params.seed ?? "随机"} · {log.params.firstSeconds ? `前 ${log.params.firstSeconds} 秒` : "整段音频"} · LoRA {log.params.loraStrength} · {log.params.attention}
                                            </p>
                                            <p className="mt-1 break-all font-mono text-[10px] text-muted-foreground">{log.task.id}</p>
                                        </button>
                                    ))}
                                </div>
                            )}
                        </section>
                    </div>
                </div>
            </div>
            <input
                ref={referenceInput}
                type="file"
                accept={`${draft.inputKind}/*`}
                className="hidden"
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void addMedia(draft.inputKind, file);
                }}
            />
            <input
                ref={audioInput}
                type="file"
                accept="audio/*"
                className="hidden"
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void addMedia("audio", file);
                }}
            />
            {assetKind ? <AssetPickerModal open kinds={[assetKind]} onInsert={insertAsset} onClose={() => setAssetKind(null)} /> : null}
            <Modal open={expanded && Boolean(active?.video?.url)} title="对口型视频 · 完整预览" footer={null} width={1100} destroyOnHidden onCancel={closeExpanded}>
                {active?.video?.url ? (
                    <video
                        ref={expandedVideoRef}
                        src={active.video.url}
                        controls
                        playsInline
                        onLoadedMetadata={(event) => {
                            event.currentTarget.currentTime = playbackTimeRef.current;
                        }}
                        className="max-h-[75vh] w-full rounded-lg bg-black"
                    />
                ) : null}
            </Modal>
        </div>
    );
}
