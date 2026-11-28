import { useEffect, useMemo, useState } from "react";
import { Button, Empty, Input, Segmented, Select, Skeleton, Tag } from "antd";
import { ArrowLeft, Bot, Clapperboard, Film, LayoutList, RefreshCw, ScrollText, Sparkles } from "lucide-react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";

import { DramaNovelTab } from "@/components/drama/drama-novel-tab";
import { DramaStoryboardTab } from "@/components/drama/drama-storyboard-tab";
import { DramaAssetsTab } from "@/components/drama/drama-assets-tab";
import { DramaFilmTab } from "@/components/drama/drama-film-tab";
import { DramaAgentTab } from "@/components/drama/drama-agent-tab";
import { DramaH3Tab } from "@/components/drama/drama-h3-tab";
import { useDramaProject } from "@/lib/drama/use-drama-project";
import { formatGenerationElapsed, generationPhaseLabel } from "@/lib/drama/generation-progress";
import { dramaNavigationKey, forgetLastDrama, readDramaTab, rememberLastDrama, type DramaTab } from "@/lib/drama/navigation";
import { useDramaDraft } from "@/lib/drama/use-drama-draft";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { dramaJobStatusLabel } from "@/services/api/drama-jobs";

type TabKey = DramaTab;

const TABS: Array<{ key: TabKey; label: string; icon: typeof ScrollText }> = [
    { key: "novel", label: "小说与章节", icon: ScrollText },
    { key: "assets", label: "素材", icon: Clapperboard },
    { key: "h3", label: "H3 提示词", icon: Sparkles },
    { key: "storyboard", label: "分镜", icon: LayoutList },
    { key: "film", label: "成片", icon: Film },
    { key: "agent", label: "Agent 无限创作", icon: Bot },
];

/** 单个漫剧项目：小说 → 素材 → H3 提示词 → 分镜 → 成片，加一条 Agent 自动流水线。 */
export default function DramaProjectPage() {
    const { id = "" } = useParams();
    const config = useEffectiveConfig();
    // 项目/网关变化时隔离未提交的组件状态和过期的 GET 响应。
    return <DramaProjectEditor key={dramaNavigationKey(config.baseUrl, id)} id={id} />;
}

function DramaProjectEditor({ id }: { id: string }) {
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const drama = useDramaProject(id);
    const project = drama.project;
    // URL 是唯一标签状态，快捷按钮、后退和菜单恢复不会各自停在不同标签。
    const tab = readDramaTab(searchParams.get("tab"));
    const setTab = (next: TabKey) => setSearchParams((current) => {
        const params = new URLSearchParams(current);
        params.set("tab", next);
        return params;
    }, { replace: true });
    const navigationSearch = searchParams.toString();
    const [nameDraft, setNameDraft] = useDramaDraft<string | null>(id, "project.name", null);
    const [historyId, setHistoryId] = useDramaDraft(id, "jobs.historyId", "");
    const historyJob = drama.jobHistory.find((job) => job.id === historyId);
    useEffect(() => {
        const fail = (event: Event) => drama.setError(String((event as CustomEvent).detail || "编辑草稿保存失败"));
        window.addEventListener("drama-draft-storage-error", fail);
        return () => window.removeEventListener("drama-draft-storage-error", fail);
    }, [drama.setError]);

    useEffect(() => {
        if (project?.id === id && !drama.loading && !drama.notFound) {
            rememberLastDrama(drama.effectiveConfig.baseUrl, id, navigationSearch);
        }
    }, [project?.id, id, drama.loading, drama.notFound, drama.effectiveConfig.baseUrl, navigationSearch]);

    useEffect(() => {
        if (!drama.notFound) return;
        forgetLastDrama(drama.effectiveConfig.baseUrl, id);
        navigate("/drama", { replace: true });
    }, [drama.notFound, drama.effectiveConfig.baseUrl, id, navigate]);


    const counts = useMemo(
        () => ({
            chapters: project?.chapters.length || 0,
            shots: project?.shots.length || 0,
            assets: project ? ["characters", "scenes", "props", "audios", "musics"].reduce((sum, kind) => sum + (project.assets[kind as "characters"]?.length || 0), 0) : 0,
            films: project?.films.length || 0,
        }),
        [project],
    );

    if (!id) return null;

    if (drama.loading && !project) {
        return (
            <div className="h-full overflow-y-auto bg-background p-8">
                <div className="mx-auto max-w-[1200px] rounded-xl border border-border bg-card p-6">
                    <Skeleton active paragraph={{ rows: 6 }} />
                </div>
            </div>
        );
    }

    if (!project) {
        return (
            <div className="flex h-full items-center justify-center bg-background">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={drama.error || "找不到这个漫剧项目"}>
                    <Button onClick={() => void drama.load()} icon={<RefreshCw className="size-4" />} className="mr-2">重试</Button>
                    <Button onClick={() => navigate("/drama")} icon={<ArrowLeft className="size-4" />}>
                        返回漫剧项目
                    </Button>
                </Empty>
            </div>
        );
    }

    return (
        <div className="flex h-full flex-col overflow-hidden bg-background">
            <header className="shrink-0 border-b border-border bg-card px-4 py-2" data-fixed-title>
                <div className="mx-auto flex w-full max-w-[1400px] flex-wrap items-center gap-2">
                    <Button size="small" type="text" icon={<ArrowLeft className="size-4" />} onClick={() => navigate("/drama")} aria-label="返回漫剧项目列表" />
                    <Input
                        className="min-w-[120px] max-w-[280px] flex-1 font-medium"
                        value={nameDraft ?? project.name}
                        onChange={(event) => setNameDraft(event.target.value)}
                        onBlur={() => {
                            const submitted = nameDraft;
                            if (!drama.mutationBlocked && submitted?.trim() && submitted.trim() !== project.name) void drama.patch({ name: submitted.trim() }).then(() => setNameDraft((current) => current === submitted ? null : current)).catch(() => undefined);
                        }}
                        maxLength={80}
                    />
                    <Tag color="purple">{project.settings.aspectRatio}</Tag>
                    <Tag color="geekblue">{project.settings.resolution}</Tag>
                    {project.settings.musicEnabled === false ? <Tag>无 BGM</Tag> : null}
                    {project.pipeline.stage ? <Tag color="blue">{project.pipeline.stage}</Tag> : null}
                    <span className="text-[11px] text-muted-foreground">
                        {counts.chapters} 章 · {counts.shots} 镜 · {counts.assets} 素材 · {counts.films} 成片
                    </span>
                    <div className="flex-1" />
                    <Button size="small" icon={<RefreshCw className="size-4" />} loading={drama.loading} disabled={drama.preparing} onClick={() => void drama.load()}>
                        刷新
                    </Button>
                    <Button size="small" type="primary" icon={<Sparkles className="size-4" />} onClick={() => setTab("agent")}>
                        Agent 创作
                    </Button>
                </div>
                <div className="mx-auto mt-2 flex w-full max-w-[1400px] items-center gap-2 overflow-x-auto">
                    <Segmented
                        value={tab}
                        onChange={(value) => setTab(value as TabKey)}
                        options={TABS.map((item) => {
                            const Icon = item.icon;
                            const count = item.key === "storyboard" ? counts.shots : item.key === "h3" ? project.chapters.reduce((sum, chapter) => sum + (chapter.h3Plan?.length || project.shots.filter((shot) => shot.chapterId === chapter.id && shot.h3Prompt).length), 0) : item.key === "assets" ? counts.assets : item.key === "film" ? counts.films : item.key === "novel" ? counts.chapters : 0;
                            return { value: item.key, label: <span className="inline-flex items-center gap-1.5">{<Icon className="size-3.5" />}{item.label}{count ? <span className="text-[11px] text-muted-foreground/70">{count}</span> : null}</span> };
                        })}
                    />
                </div>
                {Object.keys(drama.unsavedPatch).length ? <section className="mx-auto mt-2 w-full max-w-[1400px] rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900" aria-label="未保存编辑草稿">
                    <div>检测到尚未写入网关的编辑，草稿已保留。后台运行时不会覆盖新结果；请展开核对后再保存。</div>
                    <details><summary>查看未保存内容</summary><pre className="max-h-40 overflow-auto whitespace-pre-wrap">{JSON.stringify(drama.unsavedPatch, null, 2)}</pre></details>
                    <Button size="small" disabled={drama.mutationBlocked} onClick={() => void drama.retryUnsaved().catch(() => undefined)}>保存保留的编辑</Button>
                </section> : null}
                {drama.lastJob || drama.submission || drama.preparing ? (
                    <section aria-label="后台任务状态" className="mx-auto mt-3 w-full max-w-[1400px] rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                            <Tag color={drama.activeJob ? "processing" : drama.lastJob?.status === "completed" ? "success" : "default"}>
                                {drama.preparing ? "准备 / 上传中" : drama.submission && ["submitting", "unknown"].includes(drama.submission.stage) ? "提交待确认" : drama.lastJob ? dramaJobStatusLabel(drama.lastJob.status) : "尚未提交后台任务"}
                            </Tag>
                            <span className="break-all font-mono text-muted-foreground">{drama.submission?.id || drama.lastJob?.id}</span>
                            <span className="ml-auto">{drama.lastJob?.progress.total ? `${drama.lastJob.progress.completed}/${drama.lastJob.progress.total}` : ""}</span>
                            {drama.canResume ? <Button size="small" type="primary" onClick={() => void drama.resume()}>恢复后台任务</Button> : null}
                            {drama.activeJob || drama.preparing || (drama.submission && drama.submission.stage !== "preparing") ? <Button size="small" danger loading={drama.stopping} onClick={() => void drama.stop()}>{drama.preparing && drama.submission?.stage === "preparing" ? "停止准备" : "停止任务"}</Button> : null}
                            <Button size="small" onClick={() => void drama.load()}>查询状态</Button>
                        </div>
                        <div role="status" aria-live="polite" className="mt-1.5 break-words text-muted-foreground">{drama.progress}</div>
                        <div className="mt-1 text-muted-foreground">{drama.activeJob ? "任务已由网关接收，离开或刷新页面不会停止。执行中暂不保存服务端修改。" : drama.preparing ? "媒体上传完成并收到网关接收确认后，任务才在后台执行。" : drama.canResume ? "任务已暂停；点击恢复才继续，不会自动重新采样。" : "页面仅查询已有任务，不会自动重新提交。"}</div>
                        {drama.log.length ? <details className="mt-2 border-t border-border/60 pt-1.5">
                            <summary className="cursor-pointer text-muted-foreground">后台执行日志（{drama.log.length} 条）</summary>
                            <ol aria-label="后台完整执行日志" className="thin-scrollbar mt-2 max-h-44 space-y-1 overflow-y-auto font-mono text-[11px] text-muted-foreground">
                                {drama.log.map((line, index) => <li key={`${index}-${line}`} className="break-all">{line}</li>)}
                            </ol>
                        </details> : null}
                    </section>
                ) : null}
                {drama.jobHistory.length ? <details className="mx-auto mt-2 w-full max-w-[1400px] text-xs" aria-label="后台历史任务">
                    <summary className="cursor-pointer text-muted-foreground">历史任务（{drama.jobHistory.length}）</summary>
                    <Select className="mt-2 w-full" placeholder="选择历史任务查看状态与完整日志（不会执行）" value={historyJob?.id} onChange={setHistoryId} options={drama.jobHistory.map((job) => ({ value: job.id, label: `${new Date(job.createdAt).toLocaleString("zh-CN", { hour12: false })} · ${dramaJobStatusLabel(job.status)} · ${job.id}` }))} />
                    {historyJob ? <div className="mt-2 rounded border border-border p-2">
                        <div>{dramaJobStatusLabel(historyJob.status)} · {historyJob.message || historyJob.phase}</div>
                        {historyJob.error ? <div className="mt-1 text-red-600 dark:text-red-400">{historyJob.error}</div> : null}
                        <ol className="mt-2 max-h-40 overflow-auto font-mono text-[11px] text-muted-foreground">{historyJob.logs.map((entry) => <li key={entry.seq}>{new Date(entry.at).toLocaleTimeString("zh-CN", { hour12: false })} · {entry.message}</li>)}</ol>
                    </div> : null}
                </details> : null}
                {drama.generation && !drama.lastJob ? (
                    <section aria-label="生成状态" className="mx-auto mt-3 w-full max-w-[1400px] rounded-lg border border-border bg-muted/30 px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                            <Tag className="m-0" color={drama.generation.status === "running" ? "processing" : drama.generation.status === "failed" ? "error" : drama.generation.status === "succeeded" ? "success" : "default"}>
                                {generationPhaseLabel(drama.generation.phase)}
                            </Tag>
                            <span className="font-medium">{drama.generation.step === "storyboard" ? "分镜落地" : drama.generation.engine === "local" ? "本地引擎" : "云端引擎"} · {drama.generation.label}</span>
                            {drama.generation.model ? <span className="break-all text-muted-foreground">{drama.generation.model}</span> : null}
                            <span className="ml-auto whitespace-nowrap tabular-nums text-muted-foreground">耗时 {formatGenerationElapsed(drama.generation.elapsedMs)}</span>
                            {drama.busy ? <Button size="small" danger onClick={drama.stop}>停止生成</Button> : null}
                        </div>
                        <div role="status" aria-live="polite" className="mt-1.5 break-words text-xs text-muted-foreground">{drama.generation.message}</div>
                        {tab !== "agent" && drama.log.length ? (
                            <details className="mt-2 border-t border-border/60 pt-1.5 text-xs">
                                <summary className="cursor-pointer text-muted-foreground">执行日志（最近 {Math.min(30, drama.log.length)} 条）</summary>
                                <ol aria-label="最近执行日志" className="thin-scrollbar mt-2 max-h-36 space-y-1 overflow-y-auto font-mono text-[11px] text-muted-foreground">
                                    {drama.log.slice(-30).map((line, index) => <li key={`${index}-${line}`} className="break-all">{line}</li>)}
                                </ol>
                            </details>
                        ) : null}
                    </section>
                ) : null}
                {drama.error ? (
                    <div className="mx-auto mt-2 flex w-full max-w-[1400px] items-center justify-between gap-2 rounded-lg bg-red-500/10 px-3 py-1.5 text-xs text-red-600 dark:text-red-400">
                        <span className="break-all">{drama.error}</span>
                        <Button size="small" type="text" onClick={() => drama.setError("")}>
                            忽略
                        </Button>
                    </div>
                ) : null}
            </header>

            <div className="mx-auto flex min-h-0 w-full max-w-[1400px] flex-1 flex-col overflow-hidden p-4">
                {tab === "novel" ? <DramaNovelTab drama={drama} /> : null}
                {tab === "storyboard" ? <DramaStoryboardTab drama={drama} onOpenH3={() => setTab("h3")} /> : null}
                {tab === "h3" ? <DramaH3Tab drama={drama} onOpenAssets={() => setTab("assets")} /> : null}
                {tab === "assets" ? <DramaAssetsTab drama={drama} /> : null}
                {tab === "film" ? <DramaFilmTab drama={drama} onOpenStoryboard={() => setTab("storyboard")} /> : null}
                {tab === "agent" ? <DramaAgentTab drama={drama} /> : null}
            </div>
        </div>
    );
}
