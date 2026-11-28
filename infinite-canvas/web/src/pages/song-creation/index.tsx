import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Alert, App, Button, Collapse, Empty, Input, InputNumber, Modal, Progress, Select, Switch, Tag } from "antd";
import { CheckCircle2, Download, History, Music2, Plus, RefreshCw, SlidersHorizontal, Sparkles, Square, Trash2 } from "lucide-react";
import { saveAs } from "file-saver";
import { MediaDeleteDialog } from "@/components/media-delete-dialog";
import { generationIsActive } from "@/lib/generation-log";
import { DEFAULT_SONG_DRAFT, cancelSongGeneration, createSongGenerationLog, deleteSongGenerationLog, exportSongHeadroom, guardSongDeletion, inspectSongQuality, loadSongDraft, runSongGeneration, saveSongDraft, songGenerationLogs, type SongDraft, type SongLog } from "@/lib/song-studio";
import { analyzeSongLyrics } from "@/lib/song-quality";
import { getSongCapabilities, readSongTask, type SongCapabilities } from "@/services/api/song-studio";
import { getMediaBlob } from "@/services/file-storage";

const panel = "app-panel";
const labels = { pending: "等待提交", queued: "准备 / 排队", running: "正在创作", success: "已完成", failed: "生成失败", cancelled: "已停止", interrupted: "等待续查" };
const numericFields = [
    ["cfg_scale", "文本引导 CFG", 0, 100, 0.1], ["top_k", "文本 Top K", 1, 16384, 1],
    ["steps", "采样步数（应用上限1000）", 1, 1000, 1], ["cfg", "采样 CFG", 0, 100, 0.1], ["denoise", "降噪强度", 0, 1, 0.01],
] as const;
const example = {
    title: "等风经过",
    caption: "Mandarin indie pop, 86 BPM, warm and intimate. Gentle adult female vocal with clear diction, acoustic guitar, soft piano, round bass and light drums. A quiet verse grows into an uplifting chorus, with a natural ending. Clean studio mix, no spoken narration.",
    lyrics: "[Verse]\n窗边的光 慢慢落在肩上\n旧日的梦 还在轻轻回响\n我把心事 写成一行一行\n让风带去 你在的远方\n\n[Chorus]\n等风经过 等花开在路旁\n等一束光 照亮新的方向\n不必匆忙 也不必回望\n每个平凡的今天 都值得歌唱\n\n[Outro]\n等风经过 我们继续向前方",
};
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const stamp = (n: number) => new Date(n).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

export default function SongCreationPage() {
    const { message } = App.useApp();
    const { logs, ready, error: logError } = useSyncExternalStore(songGenerationLogs.subscribe, songGenerationLogs.getSnapshot);
    const [draft, setDraft] = useState<SongDraft>(() => structuredClone(DEFAULT_SONG_DRAFT));
    const [draftReady, setDraftReady] = useState(false);
    const [draftError, setDraftError] = useState("");
    const [capabilities, setCapabilities] = useState<SongCapabilities | null>(null);
    const [dependencyError, setDependencyError] = useState("");
    const [checking, setChecking] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [selected, setSelected] = useState<string | null>(null);
    const [deleting, setDeleting] = useState<SongLog | null>(null);
    const [recordOnly, setRecordOnly] = useState<SongLog | null>(null);
    const [qualityBusy, setQualityBusy] = useState<string | null>(null);
    const [qualityError, setQualityError] = useState("");
    const [headroomConfirm, setHeadroomConfirm] = useState<SongLog | null>(null);
    const qualityController = useRef<AbortController | null>(null);
    const lock = useRef(false);
    const player = useRef<HTMLAudioElement>(null);
    const busy = logs.some(log => generationIsActive(log) || songGenerationLogs.isRunning(log.id));
    const locked = !ready || !draftReady || busy || submitting;
    const active = logs.find(log => log.id === selected) || logs.find(log => generationIsActive(log)) || logs[0];
    const audio = active?.audio;
    const deleted = active?.artifactDeleted || audio?.artifactDeleted;
    const blocked = dependencyError || capabilities?.problems.join("；") || "";
    const options = capabilities?.options;
    const lyricCheck = useMemo(() => analyzeSongLyrics(draft.lyrics, draft.params.max_duration), [draft.lyrics, draft.params.max_duration]);
    const quality = !deleted ? active?.quality : undefined;
    const level = (value: number | null | undefined) => value == null ? "静音 / 无有限读数" : `${value.toFixed(2)} dBFS`;
    useEffect(() => {
        setQualityError(""); setHeadroomConfirm(null);
        return () => { qualityController.current?.abort(); };
    }, [active?.id, deleted]);

    async function qualityAction(log: SongLog, exporting = false) {
        if (qualityController.current || qualityBusy) return;
        const controller = new AbortController();
        qualityController.current = controller;
        setQualityBusy(log.id); setQualityError(""); setHeadroomConfirm(null);
        try {
            if (exporting) {
                const result = await exportSongHeadroom(log.id, controller.signal);
                if (controller.signal.aborted) return;
                saveAs(result.blob, `${(log.draft.title || "歌曲创作").replace(/[\\/:*?"<>|]/g, "_")}-${log.task.id}-headroom.wav`);
                message.success(`已导出独立 WAV 副本，增益 ${result.gainDb.toFixed(2)} dB；原音频不变。`);
            } else {
                await inspectSongQuality(log.id, controller.signal);
            }
        } catch (error) {
            if (!controller.signal.aborted) setQualityError(errorText(error));
        } finally {
            if (qualityController.current === controller) { qualityController.current = null; setQualityBusy(null); }
        }
    }

    async function checkDependencies() {
        setChecking(true); setDependencyError("");
        try { setCapabilities(await getSongCapabilities()); }
        catch (error) { setCapabilities(null); setDependencyError(errorText(error)); }
        finally { setChecking(false); }
    }
    useEffect(() => {
        let mounted = true;
        void (async () => {
            try {
                await songGenerationLogs.load();
                const saved = await loadSongDraft();
                if (mounted) { setDraft(saved); setDraftReady(true); }
                for (const log of songGenerationLogs.getSnapshot().logs) {
                    if (generationIsActive(log) || log.resumeAvailable) void runSongGeneration(log, true).catch(error => message.error(errorText(error)));
                }
            } catch (error) { if (mounted) setDraftError(errorText(error)); }
        })();
        void checkDependencies();
        // 页面只离开播放器，不停止后台任务，也不清除任务 ID。
        return () => { mounted = false; player.current?.pause(); };
    }, []);
    function patch(value: Partial<SongDraft>) {
        const next = { ...draft, ...value };
        setDraft(next);
        void saveSongDraft(next).then(() => setDraftError(""), error => setDraftError(errorText(error)));
    }
    function param<K extends keyof SongDraft["params"]>(key: K, value: SongDraft["params"][K]) {
        patch({ params: { ...draft.params, [key]: value } });
    }
    async function generate() {
        if (locked || lock.current) return;
        lock.current = true; setSubmitting(true);
        try {
            await saveSongDraft(draft);
            const log = createSongGenerationLog(draft);
            setSelected(log.id);
            void runSongGeneration(log).catch(error => message.error(errorText(error)));
        } catch (error) { message.error(errorText(error)); }
        finally { lock.current = false; setSubmitting(false); }
    }
    const resume = (log: SongLog) => { void runSongGeneration(log, true).catch(error => message.error(errorText(error))); };
    async function download(log: SongLog) {
        try {
            if (log.artifactDeleted || log.audio?.artifactDeleted) throw new Error("音频已删除，不会自动取回");
            const blob = log.audio?.storageKey ? await getMediaBlob(log.audio.storageKey) : null;
            if (!blob) throw new Error("本地音频不可用，请续查原任务取回产物");
            const ext = ({ "audio/flac": "flac", "audio/mpeg": "mp3", "audio/ogg": "opus", "audio/opus": "opus" } as Record<string, string>)[blob.type] || log.draft.params.format;
            saveAs(blob, `${(log.draft.title || "歌曲创作").replace(/[\\/:*?"<>|]/g, "_")}-${log.task.id}.${ext}`);
        } catch (error) { message.error(errorText(error)); }
    }
    function canDelete(log: SongLog) { return qualityBusy !== log.id && !generationIsActive(log) && !songGenerationLogs.isRunning(log.id) && !log.resumeAvailable; }
    async function requestDelete(log: SongLog) {
        try {
            guardSongDeletion(log.id);
            const blob = await getMediaBlob(log.audio?.storageKey || log.outputStorageKey);
            if (!blob && !log.audio?.url && !log.remoteCompleted) {
                if (!log.submissionAttempted) { setRecordOnly(log); return; }
                const task = await readSongTask(log.task);
                if (["failed", "cancelled"].includes(task.status) && !task.file && !task.url && !task.outputFiles?.length && !task.partialOutput) { setRecordOnly(log); return; }
            }
            setDeleting(log);
        } catch (error) { message.error(errorText(error)); }
    }
    async function deleteRecord() {
        if (!deleting) return;
        await deleteSongGenerationLog(deleting.id);
        if (selected === deleting.id) setSelected(null);
        setDeleting(null);
    }
    const formats = Object.keys(options?.formats || { mp3: [], flac: [], opus: [] });
    const qualities = options?.formats[draft.params.format] || (draft.params.format === "mp3" ? ["V0", "128k", "320k"] : draft.params.format === "opus" ? ["64k", "96k", "128k", "192k", "320k"] : []);

    return <main className="app-fixed-layout bg-background text-foreground" data-song-studio>
        <div className="app-page-content app-fixed-layout gap-3">
            <header className="app-page-header app-fixed-header" data-fixed-title>
                <h1 className="app-page-title flex items-center gap-2"><Music2 className="size-5 text-muted-foreground" />歌曲创作</h1>
                <div className="app-header-actions"><Button data-execute-action type="primary" icon={<Sparkles className="size-4" />} disabled={locked || !capabilities?.available || Boolean(blocked || draftError || logError) || !draft.caption.trim()} loading={submitting} onClick={() => void generate()}>开始创作歌曲</Button><Button icon={<RefreshCw className="size-4" />} loading={checking} onClick={() => void checkDependencies()}>检查依赖</Button><Button icon={<Plus className="size-4" />} disabled={locked} onClick={() => { player.current?.pause(); patch(structuredClone(DEFAULT_SONG_DRAFT)); setSelected(null); }}>新建歌曲</Button>
                {active && active.resumeAvailable && !songGenerationLogs.isRunning(active.id) && !deleted ? <Button icon={<RefreshCw className="size-4" />} onClick={() => resume(active)}>继续查询原任务</Button> : null}
                {active && (generationIsActive(active) || active.resumeAvailable) && !deleted ? <Button danger icon={<Square className="size-3" />} loading={active.cancelRequested} onClick={() => void cancelSongGeneration(active.id).catch(error => message.error(errorText(error)))}>停止任务</Button> : null}
            </div>
            </header>
            <div className="app-studio-notices space-y-3">
            {logError || draftError ? <Alert showIcon type="error" title="本地保存异常" description={logError || draftError} /> : null}
            {blocked ? <Alert showIcon type="warning" title="歌曲工作流尚未就绪" description={blocked} /> : null}
            </div>
            <div className="app-studio-columns">
                <section className={`${panel} app-workbench-panel`} aria-label="歌曲创作设置">
                    <div className="app-panel-heading" data-fixed-title><h2 className="font-medium">创作内容</h2><Button size="small" type="link" disabled={locked} onClick={() => patch(example)}>填入原创示例</Button></div>
                    <div className="app-scroll-body thin-scrollbar space-y-3" data-scroll-body>
                    <div className="space-y-2"><label htmlFor="song-title" className="block text-sm font-medium">歌曲名称</label><Input id="song-title" maxLength={120} value={draft.title} disabled={locked} placeholder="为这首歌起个名字" onChange={e => patch({ title: e.target.value })} /></div>
                    <div className="space-y-2 pb-3"><label htmlFor="song-caption" className="block text-sm font-medium">音乐描述 <span className="font-normal text-muted-foreground">Caption</span></label><Input.TextArea id="song-caption" value={draft.caption} disabled={locked} onChange={e => patch({ caption: e.target.value })} autoSize={{ minRows: 4, maxRows: 10 }} maxLength={20000} showCount placeholder="描述曲风、BPM、情绪、乐器、人声和编曲走向。例如：温暖的独立流行，86 BPM，原声吉他与钢琴，清晰女声，副歌逐步展开。" /></div>
                    <div className="space-y-2 pb-3"><label htmlFor="song-lyrics" className="block text-sm font-medium">歌词 <span className="font-normal text-muted-foreground">Lyrics</span></label><Input.TextArea id="song-lyrics" value={draft.lyrics} disabled={locked} onChange={e => patch({ lyrics: e.target.value })} autoSize={{ minRows: 7, maxRows: 18 }} maxLength={20000} showCount placeholder={"[Verse]\n输入主歌歌词\n\n[Chorus]\n输入副歌歌词\n\n[Outro]\n输入结尾"} /><p className="pt-2 text-xs text-muted-foreground">支持段落标签；纯器乐可留空，并在音乐描述中明确 instrumental / no vocals。</p></div>
                    <section aria-label="歌词预检" className="rounded-xl border border-border bg-background p-3 text-xs text-muted-foreground">
                        <p className="font-medium text-foreground">歌词负荷</p>
                        <p className="mt-1">{lyricCheck.lineCount} 个非空行（含标签） · {lyricCheck.sectionCount} 段／标签 · {lyricCheck.hanCharacters} 个汉字 · {lyricCheck.wordCount} 个字母／数字词组（含标签）</p>
                        {lyricCheck.warnings.map((warning, index) => <p className="mt-2 leading-5" key={index}>{warning}</p>)}
                        <details className="app-help mt-2"><summary>预检说明</summary><p>仅作负荷提醒，不保证逐字唱全，也不会阻止按原参数生成。保留尾奏空间，过长时建议分段。</p></details>
                    </section>
                    <div className="grid grid-cols-2 gap-4"><div className="space-y-2"><label htmlFor="song-duration" className="block text-sm font-medium">最长时长（秒）</label><InputNumber id="song-duration" className="!w-full" min={0.04} max={360} step={1} value={draft.params.max_duration} disabled={locked} onChange={v => v !== null && param("max_duration", v)} /></div><div className="space-y-2"><label htmlFor="song-seed" className="block text-sm font-medium">随机种子</label><Input id="song-seed" value={draft.seed} disabled={locked} placeholder="留空随机，0 为有效种子" onChange={e => patch({ seed: e.target.value })} /></div><p className="col-span-2 text-xs text-muted-foreground">最长时长是上限，模型可提前结束。</p></div>
                    <Collapse ghost items={[{ key: "sampling", label: <span className="flex items-center gap-2 text-sm"><SlidersHorizontal className="size-4" />采样与解码</span>, children: <div className="grid grid-cols-2 gap-4">
                        {numericFields.map(([key, label, min, max, step]) => <div key={key}><label htmlFor={`song-${key}`} className="mb-2 block text-xs text-muted-foreground">{label}</label><InputNumber id={`song-${key}`} className="!w-full" min={min} max={max} step={step} value={draft.params[key]} disabled={locked} onChange={v => v !== null && param(key, v)} /></div>)}
                        <div><label htmlFor="song-sampler" className="mb-2 block text-xs text-muted-foreground">采样器</label><Select id="song-sampler" className="w-full" disabled={locked} value={draft.params.sampler_name} options={(options?.samplers || ["euler"]).map(value => ({ value, label: value }))} onChange={v => param("sampler_name", v)} /></div>
                        <div><label htmlFor="song-scheduler" className="mb-2 block text-xs text-muted-foreground">调度器</label><Select id="song-scheduler" className="w-full" disabled={locked} value={draft.params.scheduler} options={(options?.schedulers || ["simple"]).map(value => ({ value, label: value }))} onChange={v => param("scheduler", v)} /></div>
                        <div className="flex items-center gap-3"><Switch id="song-tiled" checked={draft.params.tiled} disabled={locked} onChange={v => param("tiled", v)} /><label htmlFor="song-tiled" className="text-sm">分块解码</label></div>
                        {draft.params.tiled ? <>{([ ["tile_size", "分块大小", 32, 8192], ["overlap", "重叠大小", 0, 1024] ] as const).map(([key, label, min, max]) => <div key={key}><label htmlFor={`song-${key}`} className="mb-2 block text-xs text-muted-foreground">{label}</label><InputNumber id={`song-${key}`} className="!w-full" min={min} max={max} step={8} disabled={locked} value={draft.params[key]} onChange={v => v !== null && param(key, v)} /></div>)}</> : null}
                        <p className="col-span-2 text-xs text-muted-foreground">文本引导与采样 CFG 独立设置。默认沿用原工作流：30步 / Euler / Simple / 分块1536、重叠64。</p>
                    </div> }, { key: "weights", label: "固定模型与工作流", children: <div className="space-y-2 break-all text-xs text-muted-foreground">{Object.entries(capabilities?.weights || { unet: "minimax_music3_dit_int8_convrot.safetensors", clip: "minimax_music3_text_encoder_pruned_int8_convrot.safetensors", vae: "minimax_music3_dav.safetensors" }).map(([key, value]) => <p key={key}><span className="font-medium text-foreground">{key.toUpperCase()}</span> · {value}</p>)}<p>源工作流：audio_minimax_music_3.json；模型精度与设备沿用 default，CLIP 类型 minimax。缺少依赖时阻止生成，不下载、不替换权重。</p></div> }]} />
                    <div className="grid grid-cols-2 gap-4 border-t border-border pt-4"><div className="space-y-2"><label htmlFor="song-format" className="block text-sm font-medium">输出格式</label><Select id="song-format" className="w-full" disabled={locked} value={draft.params.format} options={formats.map(v => ({ value: v, label: v.toUpperCase() }))} onChange={format => patch({ params: { ...draft.params, format, quality: format === "mp3" ? "V0" : format === "opus" ? "128k" : "" } })} /></div><div className="space-y-2"><label htmlFor="song-quality" className="block text-sm font-medium">音质</label><Select id="song-quality" className="w-full" disabled={locked || !qualities.length} value={qualities.length ? draft.params.quality : "lossless"} options={qualities.length ? qualities.map(v => ({ value: v, label: v })) : [{ value: "lossless", label: "无损" }]} onChange={v => param("quality", v)} /></div></div>
                    <p className="text-xs text-muted-foreground">提交后可切页或刷新。只续查原任务，不重新生成；关闭网关会中断任务。</p>
                    </div>
                </section>
                <div className="app-studio-stack">
                    <section className={`${panel} app-workbench-panel`} aria-label="歌曲试听与结果"><div className="app-panel-heading" data-fixed-title><h2 className="flex items-center gap-2 font-medium"><Music2 className="size-4" />试听与结果</h2>{active ? <Tag color={active.status === "success" ? "success" : active.status === "failed" ? "error" : "processing"}>{deleted ? "文件已删除" : labels[active.status]}</Tag> : null}</div>
                        <div className="app-scroll-body thin-scrollbar" data-scroll-body>
                        {!active ? <div className="py-10"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="你的下一首歌，从这里开始" /></div> : <div className="space-y-4">
                            <div className="rounded-xl border border-violet-200/70 bg-violet-50/60 p-4 dark:border-violet-800 dark:bg-violet-950/30"><p className="font-semibold">{active.draft.title || "未命名歌曲"}</p><p className="mt-2 line-clamp-4 text-sm leading-6 text-muted-foreground">{active.draft.caption}</p><p className="mt-3 text-xs text-muted-foreground">上限 {active.draft.params.max_duration} 秒 · {active.draft.params.format.toUpperCase()} · 种子 {active.draft.seed}</p></div>
                            {generationIsActive(active) || active.cancelRequested ? <div><Progress percent={Math.min(99, Math.round((active.progress || 0) * 100))} status="active" /><p className="text-xs text-muted-foreground">{active.cancelRequested ? "已请求停止，等待后台确认" : active.phase === "preparing" ? "准备模型与文本编码" : "后台执行中，离开页面不会取消"}</p></div> : null}
                            {active.error ? <Alert showIcon type={active.status === "failed" ? "error" : "warning"} title={active.error} /> : null}
                            {deleted ? <Alert type="info" title="音频已被显式删除，不会自动取回或重新生成。" /> : audio?.url ? <><audio ref={player} controls src={audio.url} preload="metadata" className="w-full" /><p className="flex items-center gap-1.5 text-xs text-violet-700 dark:text-violet-300"><CheckCircle2 className="size-3.5" />{active.status === "success" ? "已保存到我的资产" : "音频已保存，归档待完成"} · {((audio.durationMs || 0) / 1000).toFixed(1)} 秒 · {((audio.bytes || 0) / 1024).toFixed(0)} KB</p><Button icon={<Download className="size-4" />} onClick={() => void download(active)}>下载歌曲</Button></> : null}
                            {active.status === "success" && !deleted && audio?.url ? <section aria-label="音频质量检查" className="space-y-3 rounded-xl border border-border p-3">
                                <p className="text-sm font-medium">音频质量检查 <span className="text-xs font-normal text-muted-foreground">仅本机分析，不上传、不重生成</span></p>
                                <div className="flex flex-wrap gap-2">
                                    <Button size="small" loading={qualityBusy === active.id} disabled={Boolean(qualityBusy)} onClick={() => void qualityAction(active)}>{quality ? "重新检查原音频" : "检查原音频"}</Button>
                                    <Button size="small" disabled={Boolean(qualityBusy)} onClick={() => setHeadroomConfirm(active)}>导出低峰值 WAV 副本</Button>
                                    {qualityBusy ? <Button size="small" onClick={() => qualityController.current?.abort()}>取消本地检查</Button> : null}
                                </div>
                                {qualityError ? <Alert showIcon type="warning" title={qualityError} /> : null}
                                {quality ? <>
                                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                        <p>实际时长：{quality.durationSeconds.toFixed(3)} 秒</p><p>{quality.sampleRate} Hz · {quality.channels} 声道</p>
                                        <p>采样峰值：{level(quality.samplePeakDbfs)}</p><p>整体 RMS：{level(quality.rmsDbfs)}</p>
                                        <p className="col-span-2">末段 RMS：{level(quality.tailRmsDbfs)}</p>
                                    </div>
                                    {quality.warnings.length ? <Alert showIcon type="warning" title="请复核以下项目" description={<ul className="list-disc space-y-1 pl-4">{quality.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>} /> : <p className="text-xs text-muted-foreground">本次检查未触发信号告警，不代表歌词、旋律或听感已合格。</p>}
                                </> : <p className="text-xs text-muted-foreground">已有历史可手动检查。刷新保留已保存报告；检查中离开仅取消本地分析，不影响生成任务。</p>}
                                <details className="app-help"><summary>检测范围与副本说明</summary><p>仅检测浏览器解码后的采样峰值和尾部能量，不是真峰值／LUFS检测，不判断漏唱、音准和情感。副本仅衰减至不高于 −3 dBFS 采样峰值，不补歌词、不修复截尾或已有失真；原始“下载歌曲”保留。</p></details>
                            </section> : null}
                            <p className="break-all font-mono text-[11px] text-muted-foreground">{active.task.id}</p>
                        </div>}
                        </div>
                    </section>
                    <section className={`${panel} app-workbench-panel`} aria-label="歌曲创作历史"><h2 className="mb-3 flex shrink-0 items-center gap-2 font-medium" data-fixed-title><History className="size-4" />创作记录 <span className="text-xs text-muted-foreground">{logs.length}</span></h2>{!logs.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无歌曲" /> : <div className="app-scroll-body thin-scrollbar space-y-2" data-scroll-body>{logs.map(log => <div key={log.id} className={`rounded-xl border p-3 ${active?.id === log.id ? "border-violet-400 bg-violet-50/40 dark:bg-violet-950/20" : "border-border"}`}><button type="button" className="w-full text-left" onClick={() => { player.current?.pause(); setSelected(log.id); }}><div className="flex items-center justify-between gap-2"><p className="truncate text-sm font-medium">{log.draft.title || "未命名歌曲"}</p><span className="shrink-0 text-xs text-muted-foreground">{stamp(log.createdAt)}</span></div><p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">{log.draft.caption}</p></button><div className="mt-2 flex items-center justify-between gap-2"><span className="text-xs text-muted-foreground">{log.artifactDeleted ? "文件已删除" : labels[log.status]}</span><div className="flex gap-1"><Button size="small" type="text" disabled={locked} onClick={() => { patch(structuredClone(log.draft)); setSelected(log.id); }}>载入参数</Button>{log.resumeAvailable && !songGenerationLogs.isRunning(log.id) && !log.artifactDeleted ? <Button size="small" onClick={() => resume(log)}>续查</Button> : null}<Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} aria-label={`删除歌曲记录 ${log.draft.title || log.id}`} disabled={!canDelete(log)} onClick={() => void requestDelete(log)} /></div></div></div>)}</div>}</section>
                </div>
            </div>
        </div>
        <Modal open={Boolean(headroomConfirm)} title="导出独立低峰值副本" okText="生成并下载副本" cancelText="取消" onCancel={() => setHeadroomConfirm(null)} onOk={() => { if (headroomConfirm) void qualityAction(headroomConfirm, true); }}>
            <p>只使用本机已有音频，输出 44.1 kHz／16-bit WAV。仅在需要时降低音量，将采样峰值保留到 −3 dBFS；不会放大、加淡出、拼接或补唱。</p>
            <p className="mt-3">原始文件和资产不变。该操作不能修复已有削波、漏段或截尾，也不承诺真峰值合格。WAV 文件通常比原 MP3 大。</p>
        </Modal>
        <Modal open={Boolean(recordOnly)} title="移除无产物记录" okText="移除记录" cancelText="取消" onCancel={() => setRecordOnly(null)} onOk={() => {
            if (!recordOnly) return;
            void deleteSongGenerationLog(recordOnly.id).then(() => { if (selected === recordOnly.id) setSelected(null); setRecordOnly(null); }, error => message.error(errorText(error)));
        }}><p>该任务已结束且未保存音频，仅移除本地创作记录，不删除文件或其他资产。</p></Modal>
        <MediaDeleteDialog gatewayBaseUrl={deleting?.task.baseUrl} targets={deleting ? [{ kind: "audio", storageKey: deleting.audio?.storageKey || deleting.outputStorageKey, url: deleting.audio?.url, taskId: deleting.submissionAttempted ? deleting.task.id : undefined, label: deleting.draft.title || "歌曲创作" }] : null} onCancel={() => setDeleting(null)} beforeDelete={() => { if (deleting) guardSongDeletion(deleting.id); }} onDeleted={deleteRecord} />
    </main>;
}
