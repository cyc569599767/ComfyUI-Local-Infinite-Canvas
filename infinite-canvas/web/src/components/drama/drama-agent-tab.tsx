import { useEffect, useRef, useState } from "react";
import { Alert, Button, Input, InputNumber, Progress, Segmented, Select, Tag, Tooltip } from "antd";
import { Bot, Cloud, Cpu, PauseCircle, Play, Send, Settings2, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useDramaDraft } from "@/lib/drama/use-drama-draft";
import { LOCAL_GATEWAY_MODELS } from "@/constant/app-mode";
import type { DramaController } from "@/lib/drama/use-drama-project";
import { automaticDramaProgress, needsAutomaticDramaModel } from "@/lib/drama/pipeline";
import type { DramaEngine } from "@/services/api/drama";
import { getLocalLlmSettings, isLocalLlmSettings, LOCAL_LLM_SETTINGS_CHANGED_EVENT } from "@/services/api/local-llm";
import { useConfigStore } from "@/stores/use-config-store";

const IMAGE_MODELS = LOCAL_GATEWAY_MODELS.filter((model) => model.capability === "image");
const VIDEO_MODELS = LOCAL_GATEWAY_MODELS.filter((model) => model.capability === "video");

/**
 * Agent 无限创作。
 *
 * 和工作台里那个 12 阶段 Agent 同一套思路：一次启动按阶段自动推进，
 * 每阶段先看已有产物、缺什么补什么，所以中断后再点就是断点续跑。
 * 差别只在产物落点——那边落画布卡片，这边落漫剧项目的章节/分镜/素材/成片。
 *
 * 引擎分两层：
 * - 剧本层（设定 / 正文 / 素材 / H3 草案）可切本地或云端大模型；分镜落地不调用模型；
 * - 画面层（首帧 / 视频 / 成片）始终走本地网关：漫剧是几十上百镜的批量生产，
 *   云端出图出片等于把成本乘上镜数，也只有本地模型能让同一角色跨镜不漂移。
 */
export function DramaAgentTab({ drama }: { drama: DramaController }) {
    const { t } = useTranslation();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const isConfigOpen = useConfigStore((state) => state.isConfigOpen);
    const [localModel, setLocalModel] = useState<string | null>(null);
    const [localModelError, setLocalModelError] = useState("");
    const project = drama.project!;
    const [idea, setIdea] = useDramaDraft(project.id, "agent.idea", project.idea);
    const [chapterCount, setChapterCount] = useDramaDraft(project.id, "agent.chapterCount", Math.max(project.chapters.length || 6, 6));
    const [targetWords, setTargetWords] = useDramaDraft(project.id, "agent.targetWords", 1200);
    const [targetShotCount, setTargetShotCount] = useDramaDraft(project.id, "agent.targetShotCount", 0);
    const [imageModel, setImageModel] = useDramaDraft(project.id, "agent.imageModel", project.settings.imageModel);
    const [videoModel, setVideoModel] = useDramaDraft(project.id, "agent.videoModel", project.settings.videoModel);
    // 旧 agent.stages 草稿保留但不再参与新自动任务，避免旧勾选跳过前置阶段。

    const logPane = useRef<HTMLDivElement>(null);
    const followLog = useRef(true);
    useEffect(() => {
        if (followLog.current && logPane.current) logPane.current.scrollTop = logPane.current.scrollHeight;
    }, [drama.log]);

    // 引擎跟项目设置走：换设备、刷新后仍是上次选的那条。
    const engine = project.settings.engine;
    const cloudApi = drama.cloudApi;
    const cloudReady = drama.cloudConfigured;
    const runningLocalModel = drama.generation?.engine === "local" && drama.generation.status === "running" ? drama.generation.model : undefined;
    const displayedLocalModel = runningLocalModel || localModel;

    useEffect(() => {
        if (engine !== "local") return;
        let active = true;
        let changed = false;
        const onSettingsChanged = (event: Event) => {
            const saved: unknown = (event as CustomEvent).detail;
            if (!isLocalLlmSettings(saved)) return;
            changed = true;
            setLocalModel(saved.model);
            setLocalModelError("");
        };
        window.addEventListener(LOCAL_LLM_SETTINGS_CHANGED_EVENT, onSettingsChanged);
        if (!isConfigOpen) {
            setLocalModel(null);
            setLocalModelError("");
            void getLocalLlmSettings().then((saved) => {
                if (active && !changed) setLocalModel(saved.model);
            }).catch((error: unknown) => {
                if (active && !changed) setLocalModelError(error instanceof Error ? error.message : String(error));
            });
        }
        return () => {
            active = false;
            window.removeEventListener(LOCAL_LLM_SETTINGS_CHANGED_EVENT, onSettingsChanged);
        };
    }, [engine, isConfigOpen]);

    /** UI 为即时预览，点击后以网关最新项目再次检测，不以页面勾选决定执行。 */
    const scriptStagesOn = needsAutomaticDramaModel(project);
    const cloudBlocked = engine === "cloud" && scriptStagesOn && !cloudReady;
    const progressItems = automaticDramaProgress(project);
    const nextStage = progressItems.find((item) => item.state === "next");
    const doneCount = progressItems.filter((item) => item.done).length;
    const continuingChapters = project.textGeneration?.chapters?.done === false;
    const continuingWriting = project.chapters.some((chapter) => chapter.writing?.done === false);

    const start = () => {
        void drama.runPipeline({
            idea,
            chapterCount,
            targetWords,
            targetShotCount,
            automatic: true,
            shotSettings: { imageModel, videoModel },
            engine,
        });
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
            <header className="app-tab-toolbar" data-fixed-title>
                <h2 className="app-section-title">Agent 无限创作</h2>
                <div className="app-header-actions">
                    <Tooltip title={cloudBlocked ? "云端大模型未配置" : undefined}>
                        <Button data-execute-action type="primary" icon={<Play className="size-4" />} loading={drama.running} disabled={Boolean(drama.busy) || cloudBlocked || !progressItems.length} onClick={start}>开始 / 继续创作</Button>
                    </Tooltip>
                    {drama.running ? <Button danger icon={<PauseCircle className="size-4" />} onClick={drama.stop}>停止</Button> : null}
                </div>
            </header>
            <div className="grid min-h-0 flex-1 grid-rows-2 gap-3 overflow-hidden xl:grid-cols-[380px_minmax(0,1fr)] xl:grid-rows-1">
            <div className="thin-scrollbar flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto pr-1" data-scroll-body>
                <section className="rounded-xl border border-border bg-card p-4">
                    <div className="app-sticky-heading mb-2 flex items-center gap-2 text-sm font-medium">
                        <Sparkles className="size-4 text-amber-500" />
                        Agent 无限创作
                    </div>
                    <p className="mb-2 text-[11px] leading-5 text-muted-foreground">自动检测项目进度：素材 → 定妆图 → H3 → 分镜 → 首帧 → 视频 → 成片。上一阶段完整保存后再进入下一阶段；已有结果跳过，失败立即停在当前阶段。默认直接使用故事原文，不额外扩写小说；已开始但未完成的章纲和正文会先接着完成。</p>
                    <Input.TextArea value={idea} onChange={(event) => setIdea(event.target.value)} autoSize={{ minRows: 5, maxRows: 12 }} placeholder="故事想法 / 小说原文片段" maxLength={20000} />
                    <div className="mt-2 grid grid-cols-3 gap-2">
                        <label className="text-[11px] text-muted-foreground">
                            章节数
                            <InputNumber size="small" className="mt-1 w-full" disabled={!continuingChapters} min={1} max={60} value={chapterCount} onChange={(value) => setChapterCount(Number(value) || 6)} />
                        </label>
                        <label className="text-[11px] text-muted-foreground">
                            每章字数
                            <InputNumber size="small" className="mt-1 w-full" disabled={!continuingWriting} min={300} max={6000} step={100} value={targetWords} onChange={(value) => setTargetWords(Number(value) || 1200)} />
                        </label>
                        <label className="text-[11px] text-muted-foreground">
                            每章镜头
                            <InputNumber size="small" className="mt-1 w-full" min={0} max={24} value={targetShotCount} onChange={(value) => setTargetShotCount(Number(value) || 0)} placeholder="自动" />
                        </label>
                    </div>
                </section>

                <section className="rounded-xl border border-border bg-card p-4">
                    <div className="app-sticky-heading mb-2 flex items-center justify-between gap-2">
                        <span className="text-sm font-medium">剧本引擎</span>
                        <Segmented
                            size="small"
                            value={engine}
                            onChange={(value) => void drama.setEngine(value as DramaEngine)}
                            disabled={drama.running || Boolean(drama.busy)}
                            options={[
                                {
                                    value: "local",
                                    label: (
                                        <span className="inline-flex items-center gap-1">
                                            <Cpu className="size-3.5" />
                                            本地
                                        </span>
                                    ),
                                },
                                {
                                    value: "cloud",
                                    label: (
                                        <span className="inline-flex items-center gap-1">
                                            <Cloud className="size-3.5" />
                                            云端
                                        </span>
                                    ),
                                },
                            ]}
                        />
                    </div>
                    <div className="text-[11px] leading-5 text-muted-foreground">
                        {engine === "local"
                            ? t("config.localLlm.agentDescription")
                            : cloudReady
                              ? "用「设置 → 云端 API」里选中的那条大模型跑设定、正文、素材和 H3 草案，质量更高、速度取决于服务商。"
                              : "云端大模型还没配好：先补 Base URL / API Key / 模型，或切回本地。"}
                    </div>
                    {engine === "local" ? (
                        <div className="mt-2 flex items-start gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2 text-[11px] text-muted-foreground">
                            <Cpu className="mt-0.5 size-3.5 shrink-0" />
                            <div className="min-w-0 flex-1 break-all">
                                {displayedLocalModel ? (
                                    <span>{t(runningLocalModel ? "config.localLlm.runningModel" : "config.localLlm.configuredModel")} · {displayedLocalModel}</span>
                                ) : localModelError ? (
                                    <span className="text-red-500">{t("config.localLlm.unavailable")}：{localModelError}</span>
                                ) : <span>{t(localModel === null ? "config.localLlm.loading" : "config.localLlm.notConfigured")}</span>}
                                <div className="mt-1">{t("config.localLlm.progressHint")}</div>
                            </div>
                            <Button size="small" type="link" className="shrink-0 px-1" icon={<Settings2 className="size-3.5" />} onClick={() => openConfigDialog(false, "local-llm")}>
                                {t("config.localLlm.configure")}
                            </Button>
                        </div>
                    ) : <div className="mt-2 flex items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2 text-[11px]">
                        <Cloud className="size-3.5 shrink-0 text-muted-foreground" />
                        <span
                            className={`min-w-0 flex-1 truncate ${cloudReady ? "text-foreground/80" : "text-muted-foreground"}`}
                            title={cloudApi ? `${cloudApi.name} · ${cloudApi.baseUrl} · ${cloudApi.apiFormat || "openai"}` : undefined}
                        >
                            {cloudApi ? (
                                <>
                                    {cloudApi.name}
                                    <span className="text-muted-foreground"> · {cloudApi.model || "未填模型"}</span>
                                </>
                            ) : (
                                "未配置云端大模型"
                            )}
                        </span>
                        {cloudReady ? (
                            <Tag className="m-0 shrink-0 text-[10px]" color="green">
                                可用
                            </Tag>
                        ) : (
                            <Button size="small" type="link" className="shrink-0 px-1" icon={<Settings2 className="size-3.5" />} onClick={() => drama.openCloudSettings()}>
                                去配置
                            </Button>
                        )}
                    </div>}
                    <div className="mt-2 text-[11px] leading-4 text-muted-foreground/80">画面层的首帧、镜头视频和成片始终走本地网关：同一角色跨镜不漂移，也不按镜数计费。</div>
                </section>

                <section className="rounded-xl border border-border bg-card p-4">
                    <div className="app-sticky-heading mb-2 flex items-center justify-between text-sm font-medium"><span>执行流程</span><Tag className="m-0" color="blue">自动检测</Tag></div>
                    <p className="mb-3 text-[11px] leading-5 text-muted-foreground">无需勾选。点击后按网关最新进度检查，上一阶段完成并保存后才会继续；执行中刷新不会重新提交。</p>
                    <ol aria-label="自动执行阶段" className="space-y-2">
                        {progressItems.map((item, index) => (
                            <li key={item.key} className="flex items-center gap-2 text-xs">
                                <span className={`flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] ${item.done ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : item.state === "next" ? "bg-blue-500/15 text-blue-600 dark:text-blue-300" : "bg-muted text-muted-foreground"}`}>{index + 1}</span>
                                <span className="min-w-0 flex-1">{item.label}</span>
                                <span className={`shrink-0 text-[10px] ${item.done ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}`}>{item.done ? "已完成" : item.state === "next" ? "待继续" : "等待前序"}</span>
                            </li>
                        ))}
                    </ol>
                    <div className="mt-3 rounded-lg bg-muted/50 px-2.5 py-2 text-[11px] leading-5" aria-live="polite">{nextStage ? `下次继续：${nextStage.label}` : "当前流程已完成，再次点击只检查，不重复生成。"}<br /><span className="text-muted-foreground">若有中断任务，优先恢复原任务；已有单项生成、重做和编辑入口仍在各对应页面。</span></div>
                    <div className="mt-3 grid grid-cols-2 gap-2 border-t border-border/60 pt-3">
                        <label className="text-[11px] text-muted-foreground">
                            图片模型
                            <Select size="small" className="mt-1 w-full" value={imageModel} onChange={setImageModel} options={IMAGE_MODELS.map((model) => ({ value: model.name, label: model.label }))} />
                        </label>
                        <label className="text-[11px] text-muted-foreground">
                            视频模型
                            <Select size="small" className="mt-1 w-full" value={videoModel} onChange={setVideoModel} options={VIDEO_MODELS.map((model) => ({ value: model.name, label: model.label }))} />
                        </label>
                    </div>
                    {cloudBlocked ? (
                        <Alert
                            className="mt-3"
                            type="warning"
                            showIcon
                            message="云端大模型未配置"
                            description={<span className="text-[11px] leading-5">自动检测到待生成的章纲 / 正文 / 素材 / H3，需要云端模型。点上面「去配置」补全云端 API，或把引擎切回本地；已有草案生成分镜无需模型。</span>}
                        />
                    ) : null}
                </section>
            </div>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden">
                <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card p-4">
                    <div className="flex shrink-0 flex-wrap items-center justify-between" data-fixed-title>
                        <span className="flex items-center gap-2 text-sm font-medium">
                            <Bot className="size-4 text-violet-600" />
                            流水线进度
                        </span>
                        <div className="flex items-center gap-2">
                            <Tag color={engine === "cloud" ? "blue" : "default"} className="m-0">
                                {engine === "cloud" ? `剧本 · ${cloudApi?.name || "云端"}` : "剧本 · 本地"}
                            </Tag>
                            <Tag color={doneCount === progressItems.length ? "green" : "processing"}>
                                {doneCount}/{progressItems.length} 阶段
                            </Tag>
                        </div>
                    </div>
                    <div className="app-scroll-body thin-scrollbar" data-scroll-body>
                    <Progress className="mt-2" percent={progressItems.length ? Math.round((doneCount / progressItems.length) * 100) : 0} status={drama.running ? "active" : undefined} />
                    <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
                        {progressItems.map((item) => (
                            <div key={item.key} className="flex items-center gap-2 text-xs">
                                <span className={`size-1.5 rounded-full ${item.done ? "bg-emerald-500" : "bg-muted-foreground/40"}`} />
                                <span className={item.done ? "text-foreground" : "text-muted-foreground"}>{item.label}</span>
                                <span className="ml-auto tabular-nums text-muted-foreground">{item.detail}</span>
                            </div>
                        ))}
                    </div>
                    {drama.progress ? <div className="mt-3 rounded-lg bg-violet-500/10 px-3 py-2 text-xs text-violet-700 dark:text-violet-300">{drama.progress}</div> : null}
                    </div>
                </section>

                <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card">
                    <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-4 py-2 text-sm font-medium" data-fixed-title>
                        <Send className="size-4 text-muted-foreground" />
                        执行日志
                    </div>
                    <div ref={logPane} role="log" aria-label="执行日志" aria-live="polite" onScroll={(event) => {
                        const pane = event.currentTarget;
                        followLog.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48;
                    }} className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs leading-5 text-muted-foreground">
                        {drama.log.length ? (
                            <ol className="space-y-1">
                                {drama.log.map((line, index) => (
                                    <li key={`${index}-${line}`} className="flex gap-2">
                                        <span className="shrink-0 tabular-nums text-muted-foreground/70">{String(index + 1).padStart(2, "0")}</span>
                                        <span className="break-all">{line}</span>
                                    </li>
                                ))}
                            </ol>
                        ) : (
                            <div className="py-10 text-center text-muted-foreground/70">还没有日志。点「开始 / 继续创作」，Agent 会把每一个阶段写在这里。</div>
                        )}
                    </div>
                </section>
            </div>
            </div>
        </div>
    );
}
