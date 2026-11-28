import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { Alert, App, Button, Checkbox, Collapse, Empty, Input, InputNumber, Progress, Select, Tag } from "antd";
import { AudioLines, CheckCircle2, Download, FolderOpen, History, Mic2, Plus, RefreshCw, SlidersHorizontal, Sparkles, Square, Trash2, Upload, X } from "lucide-react";
import { saveAs } from "file-saver";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { MediaDeleteDialog } from "@/components/media-delete-dialog";
import { CANVAS_ASSET_MIME, resolveDraggedAsset } from "@/lib/canvas/asset-drag";
import { generationIsActive } from "@/lib/generation-log";
import { cancelVoiceGeneration, checkVoiceDependencies, createVoiceAudioGuard, createVoiceLog, newVoiceDraft, prepareVoiceAudio, runVoiceGeneration, voiceDrafts, voiceError, voiceGenerationLogs, type VoiceDraft, type VoiceLog } from "@/lib/voice-studio";
import type { VoiceCapabilities } from "@/services/api/voice-studio";
import { getMediaBlob } from "@/services/file-storage";
import { useAssetStore } from "@/stores/use-asset-store";

const panel = "app-panel";
const labels = { pending: "等待提交", queued: "准备 / 排队", running: "正在合成", success: "已完成", failed: "生成失败", cancelled: "已停止", interrupted: "等待续查" };
const languages = [{ value: "Auto", label: "自动识别" }, { value: "Chinese", label: "中文" }, { value: "English", label: "英语" }, { value: "Japanese", label: "日语" }, { value: "Korean", label: "韩语" }, { value: "German", label: "德语" }, { value: "French", label: "法语" }, { value: "Russian", label: "俄语" }, { value: "Portuguese", label: "葡萄牙语" }, { value: "Spanish", label: "西班牙语" }, { value: "Italian", label: "意大利语" }];
const presets = [
    { label: "温柔女声", text: "成年女性，温柔清亮的中音，普通话自然清晰，气息平稳，语速适中，亲切但不过分甜腻。" },
    { label: "沉稳男声", text: "成年男性，沉稳温暖的中低音，普通话咬字清晰，声音有厚度，语速从容，适合自然叙述。" },
    { label: "自然旁白", text: "自然清晰的成年中性嗓音，音色干净，语调舒展，停顿自然，像面对面讲述故事，不带播音腔。" },
];
const time = (value: number) => new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const modeLabel = (mode: VoiceDraft["mode"]) => mode === "design" ? "音色设计" : "音色克隆";

export default function VoiceDesignPage() {
    const { message } = App.useApp();
    const { logs, ready, error: logError } = useSyncExternalStore(voiceGenerationLogs.subscribe, voiceGenerationLogs.getSnapshot);
    const { draft, ready: draftReady, error: draftError } = useSyncExternalStore(voiceDrafts.subscribe, voiceDrafts.getSnapshot);
    const [capabilities, setCapabilities] = useState<VoiceCapabilities | null>(null);
    const [checking, setChecking] = useState(false);
    const [dependencyError, setDependencyError] = useState("");
    const [assetPicker, setAssetPicker] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [deleting, setDeleting] = useState<VoiceLog | null>(null);
    const [historyMode, setHistoryMode] = useState("all");
    const inputRef = useRef<HTMLInputElement>(null);
    const referencePlayer = useRef<HTMLAudioElement>(null);
    const resultPlayer = useRef<HTMLAudioElement>(null);
    const guard = useRef(createVoiceAudioGuard());
    const submitLock = useRef(false);
    const active = logs.find((log) => generationIsActive(log) || voiceGenerationLogs.isRunning(log.id)) || logs.find((log) => log.id === draft.activeLogId);
    const busy = logs.some((log) => generationIsActive(log) || voiceGenerationLogs.isRunning(log.id));
    const locked = !ready || !draftReady || busy || submitting;
    const problems = capabilities ? [...capabilities[draft.mode].problems, ...(draft.mode === "clone" && draft.transcriptMode === "auto" ? capabilities.asr.problems : [])] : [];
    const available = Boolean(capabilities?.[draft.mode].available && (draft.mode !== "clone" || draft.transcriptMode !== "auto" || capabilities.asr.available));
    const blocked = dependencyError || problems.join("；");
    const visibleLogs = logs.filter((log) => historyMode === "all" || log.input.mode === historyMode);
    const output = active?.audio;
    const outputDeleted = active?.artifactDeleted || output?.artifactDeleted;

    async function checkDependencies() {
        setChecking(true);
        setDependencyError("");
        try { setCapabilities(await checkVoiceDependencies()); }
        catch (error) { setCapabilities(null); setDependencyError(voiceError(error)); }
        finally { setChecking(false); }
    }
    async function load() {
        try {
            await voiceGenerationLogs.load();
            await voiceDrafts.load(voiceGenerationLogs.getSnapshot().logs);
            for (const log of voiceGenerationLogs.getSnapshot().logs) {
                if (generationIsActive(log) || log.resumeAvailable) void runVoiceGeneration(log, true).catch((error) => message.error(voiceError(error)));
            }
        } catch (error) { message.error(voiceError(error)); }
    }
    useEffect(() => {
        void load();
        void checkDependencies();
        return () => { guard.current.invalidate(); referencePlayer.current?.pause(); resultPlayer.current?.pause(); };
    }, []);

    const save = (value: VoiceDraft) => { void voiceDrafts.save(value).catch((error) => message.error(voiceError(error))); };
    function patch(value: Partial<VoiceDraft>) {
        save({ ...voiceDrafts.getSnapshot().draft, ...value, activeLogId: null });
    }
    function switchDraft(value: VoiceDraft) {
        guard.current.invalidate();
        referencePlayer.current?.pause(); resultPlayer.current?.pause();
        setUploading(false); setAssetPicker(false);
        save(value);
    }
    async function addAudio(input: Parameters<typeof prepareVoiceAudio>[0]) {
        if (locked) return;
        const current = guard.current.begin();
        setUploading(true);
        try {
            const audio = await prepareVoiceAudio(input);
            if (current()) patch({ audio, consent: false });
        } catch (error) { if (current()) message.error(voiceError(error)); }
        finally { if (current()) setUploading(false); }
    }
    function insertAsset(payload: InsertAssetPayload) {
        setAssetPicker(false);
        if (payload.kind === "audio") void addAudio({ name: payload.title, url: payload.url, storageKey: payload.storageKey });
    }
    function drop(event: DragEvent) {
        event.preventDefault();
        if (locked) return;
        const raw = event.dataTransfer.getData(CANVAS_ASSET_MIME);
        if (raw) {
            const asset = resolveDraggedAsset(raw, useAssetStore.getState().assets);
            if (!asset || asset.kind !== "audio") { message.warning("请拖入音频资产"); return; }
            void addAudio({ name: asset.title, url: asset.data.url, storageKey: asset.data.storageKey });
        } else {
            if (event.dataTransfer.files.length > 1) { message.warning("一次请选择一段参考音频"); return; }
            const file = event.dataTransfer.files[0];
            if (file) void addAudio(file);
        }
    }
    async function generate() {
        if (locked || uploading || submitLock.current) return;
        submitLock.current = true; setSubmitting(true);
        try {
            const log = createVoiceLog(voiceDrafts.getSnapshot().draft);
            guard.current.invalidate();
            await voiceDrafts.save(log.input);
            void runVoiceGeneration(log).catch((error) => message.error(voiceError(error)));
        } catch (error) { message.error(voiceError(error)); }
        finally { submitLock.current = false; setSubmitting(false); }
    }
    async function download(log: VoiceLog) {
        try {
            if (log.artifactDeleted || log.audio?.artifactDeleted) throw new Error("该音频已删除");
            const blob = log.audio?.storageKey ? await getMediaBlob(log.audio.storageKey) : null;
            if (!blob) throw new Error("本地音频不可用，请继续查询原任务取回产物");
            const ext = ({ "audio/flac": "flac", "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/ogg": "ogg" } as Record<string, string>)[blob.type] || "flac";
            saveAs(blob, `${modeLabel(log.input.mode)}-${log.task.id}.${ext}`);
        } catch (error) { message.error(voiceError(error)); }
    }
    async function useAsReference(log: VoiceLog) {
        if (!log.audio || locked) return;
        const current = guard.current.begin();
        setUploading(true);
        try {
            const audio = await prepareVoiceAudio({ name: `${modeLabel(log.input.mode)}试听`, url: log.audio.url, storageKey: log.audio.storageKey });
            if (current()) switchDraft({ ...voiceDrafts.getSnapshot().draft, mode: "clone", activeLogId: null, audio, transcriptMode: "manual", referenceText: log.input.text, consent: false });
        } catch (error) { if (current()) message.error(voiceError(error)); }
        finally { if (current()) setUploading(false); }
    }
    function canDelete(log: VoiceLog) { return !generationIsActive(log) && !voiceGenerationLogs.isRunning(log.id) && !log.resumeAvailable; }
    async function deleteRecord() {
        if (!deleting) return;
        if (!canDelete(voiceGenerationLogs.get(deleting.id) || deleting)) throw new Error("请先等待任务结束或确认停止后再删除");
        await voiceGenerationLogs.remove([deleting.id]);
        if (voiceDrafts.getSnapshot().draft.activeLogId === deleting.id) await voiceDrafts.save({ ...voiceDrafts.getSnapshot().draft, activeLogId: null });
        setDeleting(null); message.success("已删除记录及确认清单中的文件");
    }
    const resume = (log: VoiceLog) => { void runVoiceGeneration(log, true).catch((error) => message.error(voiceError(error))); };

    // UserLayout 的内容槽是定高 block；显式继承高度，否则页面会撑高后被父级裁切。
    return (
        <main className="app-fixed-layout bg-background text-foreground" data-voice-studio>
            <div className="app-page-content app-fixed-layout gap-3">
                <header className="app-page-header app-fixed-header" data-fixed-title>
                    <h1 className="app-page-title flex items-center gap-2"><AudioLines className="size-5 text-muted-foreground" />音色设计</h1>
                    <div className="app-header-actions">
                        <Button data-execute-action type="primary" icon={<Sparkles className="size-4" />} disabled={locked || uploading || !available || Boolean(blocked) || !draft.text.trim() || (draft.mode === "design" ? !draft.voiceDescription.trim() : !draft.audio || !draft.consent)} loading={submitting} onClick={() => void generate()}>{modeLabel(draft.mode)} · 生成语音</Button>
                        <Button title="检查本地已有权重，不自动下载或替换模型" icon={<RefreshCw className="size-4" />} loading={checking} onClick={() => void checkDependencies()}>检查依赖</Button>
                        <Button icon={<Plus className="size-4" />} disabled={locked} onClick={() => switchDraft({ ...newVoiceDraft(), mode: draft.mode })}>新建</Button>
                        {active && active.resumeAvailable && !voiceGenerationLogs.isRunning(active.id) && !outputDeleted ? <Button icon={<RefreshCw className="size-4" />} onClick={() => resume(active)}>继续查询原任务</Button> : null}
                        {active && (generationIsActive(active) || active.resumeAvailable) && !outputDeleted ? <Button danger icon={<Square className="size-3" />} loading={active.cancelRequested} onClick={() => void cancelVoiceGeneration(active.id).catch((error) => message.error(voiceError(error)))}>停止任务</Button> : null}
                    </div>
                </header>
                <div className="app-studio-notices space-y-3">
                {logError || draftError ? <Alert type="error" showIcon title="本地记录保存异常" description={logError || draftError} action={<Button onClick={() => void load()}>重新读取</Button>} /> : null}
                {blocked ? <Alert type="warning" showIcon title="本地语音依赖尚未就绪" description={blocked} /> : null}
                </div>
                <div className="app-studio-columns">
                    <section className={`${panel} app-workbench-panel`} aria-label="音色生成设置">
                        <div role="tablist" aria-label="音色功能" className="grid shrink-0 grid-cols-2 gap-2 rounded-xl p-1.5" data-fixed-title>
                            {(["design", "clone"] as const).map((mode) => <button key={mode} role="tab" aria-selected={draft.mode === mode} disabled={locked} onClick={() => switchDraft({ ...voiceDrafts.getSnapshot().draft, mode, activeLogId: null })} className={`flex items-center justify-center gap-2 rounded-lg px-3 py-3 text-sm font-medium transition disabled:opacity-50 ${draft.mode === mode ? "bg-background text-teal-700 shadow-sm dark:text-teal-300" : "text-muted-foreground hover:text-foreground"}`}>
                                {mode === "design" ? <Sparkles className="size-4" /> : <Mic2 className="size-4" />}{modeLabel(mode)}
                            </button>)}
                        </div>
                        <div className="app-scroll-body thin-scrollbar space-y-3" data-scroll-body>
                        <div className="rounded-xl border border-border bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">{draft.mode === "design" ? "Qwen3-TTS · VoiceDesign 1.7B" : "Qwen3-TTS · Base 1.7B"}</span>
                            <span className="ml-2">{checking ? "正在核对本地依赖" : available ? "本地依赖可用" : "等待依赖检查"}</span>
                        </div>
                        {draft.mode === "design" ? <div className="space-y-2">
                            <label htmlFor="voice-description" className="block text-sm font-medium">音色描述</label>
                            <Input.TextArea id="voice-description" value={draft.voiceDescription} disabled={locked} onChange={(event) => patch({ voiceDescription: event.target.value })} autoSize={{ minRows: 3, maxRows: 6 }} maxLength={2000} showCount placeholder="描述性别、音域、质感、口音和说话方式，例如：温暖的成年中低音，普通话清晰，语速舒缓，停顿自然。" />
                            <div className="flex flex-wrap gap-2 pt-3">{presets.map((preset) => <Button key={preset.label} size="small" disabled={locked} onClick={() => patch({ voiceDescription: preset.text })}>{preset.label}</Button>)}</div>
                        </div> : <div className="space-y-4">
                            <div onDragOver={(event) => event.preventDefault()} onDrop={drop} className="rounded-xl border border-dashed border-teal-400/60 bg-teal-50/50 p-4 dark:bg-teal-950/20" aria-label="参考音频区域">
                                <div className="mb-3 flex items-center justify-between gap-2"><h2 className="flex items-center gap-2 text-sm font-medium"><Mic2 className="size-4" />参考音频</h2>{draft.audio ? <Button aria-label="移除参考音频" title="只取消本次引用，不删除文件" size="small" type="text" icon={<X className="size-4" />} disabled={locked} onClick={() => { guard.current.invalidate(); setUploading(false); referencePlayer.current?.pause(); patch({ audio: undefined, consent: false }); }} /> : null}</div>
                                {draft.audio ? <div className="space-y-2"><p className="break-all text-sm">{draft.audio.name} <span className="text-xs text-muted-foreground">{((draft.audio.durationMs || 0) / 1000).toFixed(1)} 秒</span></p>{draft.audio.url && !draft.audio.artifactDeleted ? <audio ref={referencePlayer} controls src={draft.audio.url} className="h-10 w-full" preload="metadata" onPlay={() => resultPlayer.current?.pause()} /> : <p className="text-sm text-amber-600">本地音频不可用，请重新选择。</p>}</div> : <p className="mb-3 text-sm text-muted-foreground">拖入一段干净的人声，或上传 / 从我的资产选择。建议 3–15 秒、单人、无背景音乐。</p>}
                                <div className="mt-3 flex flex-wrap gap-2"><Button icon={<Upload className="size-4" />} disabled={locked} loading={uploading} onClick={() => inputRef.current?.click()}>上传音频</Button><Button icon={<FolderOpen className="size-4" />} disabled={locked || uploading} onClick={() => setAssetPicker(true)}>从我的资产选择</Button></div>
                                <p className="mt-3 text-xs text-muted-foreground">WAV / MP3 / FLAC / M4A / OGG · 0.5–30 秒 · 最大 32 MiB；不会自动裁剪。</p>
                                <input ref={inputRef} type="file" aria-label="上传参考音频文件" accept=".wav,.mp3,.flac,.m4a,.ogg" hidden onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void addAudio(file); }} />
                            </div>
                            <div className="space-y-2"><label htmlFor="voice-transcript-mode" className="block text-sm font-medium">参考文本方式</label><Select id="voice-transcript-mode" className="w-full" disabled={locked} value={draft.transcriptMode} onChange={(transcriptMode) => patch({ transcriptMode })} options={[{ value: "auto", label: "自动转写 · 本地 SenseVoice" }, { value: "manual", label: "手动填写 · 参考音频原文" }, { value: "x-vector", label: "仅提取音色 · 无需参考文本" }]} />
                                {draft.transcriptMode === "manual" ? <Input.TextArea aria-label="参考音频原文" value={draft.referenceText} disabled={locked} onChange={(event) => patch({ referenceText: event.target.value })} autoSize={{ minRows: 2, maxRows: 5 }} maxLength={2000} placeholder="准确填写参考音频里说出的原文，不是下方要合成的新文本。" /> : <p className="text-xs text-muted-foreground">{draft.transcriptMode === "auto" ? "自动识别参考音频原文；转写和语音合成均在本机完成。" : "只使用音色向量，不运行语音识别；通常不如带准确原文的克隆稳定。"}</p>}
                            </div>
                            <Checkbox checked={draft.consent} disabled={locked} onChange={(event) => patch({ consent: event.target.checked })}>我拥有该声音的使用授权，不用于冒充他人或欺诈</Checkbox>
                        </div>}
                        <div className="space-y-2 pb-2"><div className="flex items-center justify-between"><label htmlFor="voice-text" className="text-sm font-medium">朗读文本</label><Button type="link" size="small" disabled={locked} onClick={() => patch({ text: "你好，欢迎来到音工坊。愿每一个故事，都拥有自己的声音。" })}>填入试听文案</Button></div><Input.TextArea id="voice-text" value={draft.text} disabled={locked} onChange={(event) => patch({ text: event.target.value })} autoSize={{ minRows: 4, maxRows: 12 }} maxLength={2000} showCount placeholder="输入想让这个声音说出的内容，标点会影响语气和停顿。" /></div>
                        <div className="grid grid-cols-2 gap-4"><div className="space-y-2"><label htmlFor="voice-language" className="block text-sm font-medium">输出语言</label><Select id="voice-language" className="w-full" value={draft.language} disabled={locked} options={languages} onChange={(language) => patch({ language })} /></div><div className="space-y-2"><label htmlFor="voice-seed" className="block text-sm font-medium">随机种子</label><Input id="voice-seed" value={draft.seed} disabled={locked} onChange={(event) => patch({ seed: event.target.value })} placeholder="留空随机，0 也是有效种子" /></div></div>
                        <Collapse ghost items={[{ key: "sampling", label: <span className="flex items-center gap-2 text-sm"><SlidersHorizontal className="size-4" />高级采样参数</span>, children: <div className="grid grid-cols-2 gap-4">{([
                            ["maxNewTokens", "最大生成 token", 1, 8192, 1], ["temperature", "温度", 0.1, 2, 0.05], ["topP", "Top P", 0.1, 1, 0.05], ["repetitionPenalty", "重复惩罚", 1, 2, 0.05],
                        ] as const).map(([key, label, min, max, step]) => <div key={key}><label className="mb-2 block text-xs text-muted-foreground" htmlFor={`voice-${key}`}>{label}</label><InputNumber id={`voice-${key}`} className="!w-full" min={min} max={max} step={step} disabled={locked} value={draft[key]} onChange={(value) => { if (value !== null) patch({ [key]: value }); }} /></div>)}<p className="col-span-2 text-xs text-muted-foreground">token 上限不是时长；长文本可能被截断，建议分段生成。GPU / BF16 固定使用工作流配置。</p></div> }]} />
                        <p className="text-xs text-muted-foreground">提交后可离开或刷新页面，任务会在后台继续；只有明确停止才取消。</p>
                        </div>
                    </section>
                    <div className="app-studio-stack">
                        <section className={`${panel} app-workbench-panel`} aria-label="生成结果"><div className="app-panel-heading" data-fixed-title><h2 className="flex items-center gap-2 font-medium"><AudioLines className="size-4" />试听与结果</h2>{active ? <Tag color={active.status === "success" ? "success" : active.status === "failed" ? "error" : "processing"}>{outputDeleted ? "文件已删除" : labels[active.status]}</Tag> : null}</div>
                            <div className="app-scroll-body thin-scrollbar" data-scroll-body>
                            {!active ? <div className="py-9"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="生成后的声音将在这里播放" /></div> : <div className="space-y-4">
                                <p className="line-clamp-4 rounded-xl bg-muted/50 p-3 text-sm leading-6">{active.input.text}</p>
                                {(generationIsActive(active) || active.cancelRequested) ? <div><Progress percent={Math.min(99, Math.round((active.progress || 0) * 100))} status="active" /><p className="text-xs text-muted-foreground">{active.cancelRequested ? "已请求停止，等待后台确认" : active.phase === "preparing" ? "准备音频与模型" : "等待本地工作流完成"}</p></div> : null}
                                {active.error ? <Alert type={active.status === "failed" ? "error" : "warning"} showIcon title={active.error} /> : null}
                                {outputDeleted ? <Alert type="info" title="音频文件已被显式删除，不会自动取回或重新生成。" /> : output?.url ? <><audio ref={resultPlayer} controls src={output.url} className="w-full" preload="metadata" onPlay={() => referencePlayer.current?.pause()} /><p className="flex items-center gap-1.5 text-xs text-teal-700 dark:text-teal-300"><CheckCircle2 className="size-3.5" />{active.status === "success" ? "已保存到我的资产" : "音频已保存，资产归档待完成"} · {((output.durationMs || 0) / 1000).toFixed(1)} 秒 · {((output.bytes || 0) / 1024).toFixed(0)} KB</p><div className="flex flex-wrap gap-2"><Button icon={<Download className="size-4" />} onClick={() => void download(active)}>下载音频</Button><Button icon={<Mic2 className="size-4" />} disabled={locked || uploading} onClick={() => void useAsReference(active)}>作为克隆参考</Button></div></> : null}
                                <p className="break-all font-mono text-[11px] text-muted-foreground">{active.task.id}</p>
                            </div>}
                            </div>
                        </section>
                        <section className={`${panel} app-workbench-panel`} aria-label="音色生成历史"><div className="app-panel-heading mb-3" data-fixed-title><h2 className="flex items-center gap-2 font-medium"><History className="size-4" />生成记录 <span className="text-xs text-muted-foreground">{logs.length}</span></h2><Select aria-label="筛选生成记录" size="small" value={historyMode} onChange={setHistoryMode} options={[{ value: "all", label: "全部" }, { value: "design", label: "音色设计" }, { value: "clone", label: "音色克隆" }]} /></div>
                            {!visibleLogs.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无生成记录" /> : <div className="app-scroll-body thin-scrollbar space-y-2" data-scroll-body>{visibleLogs.map((log) => <div key={log.id} className={`rounded-xl border p-3 ${active?.id === log.id ? "border-teal-500/60 bg-teal-50/50 dark:bg-teal-950/20" : "border-border"}`}><button type="button" className="w-full text-left disabled:opacity-50" disabled={locked} onClick={() => switchDraft({ ...log.input, activeLogId: log.id })}><div className="mb-1 flex items-center justify-between gap-2 text-xs"><span className="font-medium">{modeLabel(log.input.mode)}</span><span className="text-muted-foreground">{time(log.createdAt)}</span></div><p className="line-clamp-2 text-sm leading-5">{log.input.text}</p></button><div className="mt-2 flex items-center justify-between gap-2"><span className="text-xs text-muted-foreground">{log.artifactDeleted ? "文件已删除" : labels[log.status]}</span><div className="flex gap-1">{log.resumeAvailable && !voiceGenerationLogs.isRunning(log.id) && !log.artifactDeleted ? <Button size="small" onClick={() => resume(log)}>续查</Button> : null}<Button type="text" size="small" danger aria-label={`删除${modeLabel(log.input.mode)}记录`} title="删除记录及对应文件，共享引用将失效" icon={<Trash2 className="size-3.5" />} disabled={!canDelete(log)} onClick={() => setDeleting(log)} /></div></div></div>)}</div>}
                        </section>
                    </div>
                </div>
            </div>
            <AssetPickerModal open={assetPicker} kinds={["audio"]} onInsert={insertAsset} onClose={() => setAssetPicker(false)} />
            <MediaDeleteDialog targets={deleting ? [{ kind: "audio", storageKey: deleting.audio?.storageKey || deleting.outputStorageKey, url: deleting.audio?.url, taskId: deleting.submissionAttempted ? deleting.task.id : undefined, label: `${modeLabel(deleting.input.mode)} · ${deleting.input.text.slice(0, 28)}` }] : null} onCancel={() => setDeleting(null)} beforeDelete={() => { if (deleting && !canDelete(voiceGenerationLogs.get(deleting.id) || deleting)) throw new Error("任务仍在执行或等待恢复，不能删除文件"); }} onDeleted={deleteRecord} />
        </main>
    );
}
