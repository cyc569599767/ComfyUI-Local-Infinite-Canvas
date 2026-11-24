import { ArrowRight, FileText, Plus, SearchX } from "lucide-react";
import { Button, Input } from "antd";
import { nanoid } from "nanoid";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { NODE_DEFAULT_SIZE, NODE_SPECS } from "@/constant/canvas";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { cn } from "@/lib/utils";

/** 首页主面板：一句话开一张新画布 + 最近画布预览。 */
export function HomePanel({ onShowLibrary }: { onShowLibrary: () => void }) {
    const { t, i18n } = useTranslation();
    const navigate = useNavigate();
    const projects = useCanvasStore((state) => state.projects);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const createProject = useCanvasStore((state) => state.createProject);
    const updateProject = useCanvasStore((state) => state.updateProject);
    const [prompt, setPrompt] = useState("");

    const recent = useMemo(() => [...projects].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 3), [projects]);

    /** 输入了内容就把它落成画布里的第一张文本卡，再进画布继续往下接；空输入直接开空白画布。 */
    const startCanvas = () => {
        const text = prompt.trim();
        const title = text ? text.split("\n")[0]!.slice(0, 24) : t("canvas.defaultTitle", { count: projects.length + 1 });
        const id = createProject(title);
        if (text) {
            const spec = NODE_SPECS[CanvasNodeType.Text];
            const node: CanvasNodeData = {
                id: nanoid(),
                // 节点标题保持通用「文本」：卡片左上角会显示标题，用提示词原文会和正文重复。
                type: CanvasNodeType.Text,
                title: t("canvas.nodeTypes.text"),
                position: { x: 120, y: 120 },
                width: NODE_DEFAULT_SIZE[CanvasNodeType.Text].width,
                height: NODE_DEFAULT_SIZE[CanvasNodeType.Text].height,
                metadata: { ...spec.metadata, content: text },
            };
            updateProject(id, { nodes: [node] });
        }
        navigate(`/canvas/${id}`);
    };

    const openProject = (project: CanvasProject) => navigate(`/canvas/${project.id}`);

    return (
        <div className="mx-auto w-full max-w-5xl px-6 pb-16 pt-10 sm:px-10">
            <section aria-label={t("home.heroTitle")}>
                <h1 className="text-balance text-3xl font-semibold tracking-tight text-stone-950 sm:text-4xl dark:text-stone-100">{t("home.heroTitle")}</h1>
                <p className="mt-3 max-w-2xl text-sm leading-6 text-stone-500 dark:text-stone-400">{t("home.heroDescription")}</p>

                <div className="mt-7 rounded-3xl border border-stone-200 bg-white/70 p-2 shadow-sm backdrop-blur transition focus-within:border-stone-300 dark:border-stone-800 dark:bg-white/[.03] dark:focus-within:border-stone-700">
                    <Input.TextArea
                        value={prompt}
                        onChange={(event) => setPrompt(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                                event.preventDefault();
                                startCanvas();
                            }
                        }}
                        variant="borderless"
                        autoSize={{ minRows: 3, maxRows: 8 }}
                        placeholder={t("home.promptPlaceholder")}
                        aria-label={t("home.promptPlaceholder")}
                        className="!px-3 !py-2 !text-[15px] !leading-7"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-3 px-2 pb-1 pt-2">
                        <span className="text-xs text-stone-400 dark:text-stone-500">{prompt.trim() ? t("home.promptSeedsText") : t("home.promptEmptyHint")}</span>
                        <Button type="primary" icon={<ArrowRight className="size-4" />} iconPlacement="end" disabled={!hydrated} onClick={startCanvas}>
                            {t("home.startCanvas")}
                        </Button>
                    </div>
                </div>
            </section>

            <section className="mt-12" aria-labelledby="homeRecentTitle">
                <div className="mb-4 flex items-center justify-between gap-4">
                    <h2 id="homeRecentTitle" className="text-lg font-semibold text-stone-950 dark:text-stone-100">
                        {t("home.recentTitle")}
                    </h2>
                    <button type="button" className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-stone-100 px-3 py-1.5 text-sm font-medium text-stone-700 transition hover:bg-stone-200 dark:bg-white/5 dark:text-stone-300 dark:hover:bg-white/10" onClick={onShowLibrary}>
                        {t("home.recentMore")}
                        <ArrowRight className="size-4" />
                    </button>
                </div>

                {!hydrated ? (
                    <div className="grid min-h-32 place-items-center rounded-2xl border border-dashed border-stone-200 text-sm text-stone-500 dark:border-stone-800">
                        {t("canvas.loading")}
                    </div>
                ) : (
                    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                        <button
                            type="button"
                            onClick={() => navigate(`/canvas/${createProject(t("canvas.defaultTitle", { count: projects.length + 1 }))}`)}
                            className="flex min-h-40 cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-stone-300 bg-transparent text-stone-600 transition hover:border-stone-400 hover:bg-stone-50 dark:border-stone-700 dark:text-stone-300 dark:hover:border-stone-500 dark:hover:bg-white/5"
                        >
                            <span className="grid size-9 place-items-center rounded-full bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900">
                                <Plus className="size-4" />
                            </span>
                            <span className="text-sm font-medium">{t("canvas.create")}</span>
                        </button>
                        {recent.map((project) => (
                            <button key={project.id} type="button" onClick={() => openProject(project)} className={cn("flex min-h-40 cursor-pointer flex-col justify-between rounded-2xl bg-[#f1eee8] p-4 text-left transition hover:bg-[#ebe6dc] dark:bg-white/5 dark:hover:bg-white/10")}>
                                <span className="grid size-9 place-items-center rounded-lg bg-white/70 text-stone-500 dark:bg-white/10 dark:text-stone-300">
                                    <FileText className="size-4" />
                                </span>
                                <span className="min-w-0">
                                    <span className="block truncate text-base font-semibold text-stone-950 dark:text-stone-100">{project.title}</span>
                                    <span className="mt-1 block text-xs text-stone-500 dark:text-stone-400">
                                        {t("canvas.project.stats", { nodes: project.nodes.length, connections: project.connections.length })} · {new Date(project.updatedAt).toLocaleString(i18n.resolvedLanguage, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                                    </span>
                                </span>
                            </button>
                        ))}
                        {!recent.length ? (
                            <div className="grid min-h-40 place-items-center rounded-2xl border border-dashed border-stone-200 p-4 text-center text-sm text-stone-500 sm:col-span-2 xl:col-span-3 dark:border-stone-800">
                                <span className="inline-flex flex-col items-center gap-2">
                                    <SearchX className="size-5 text-stone-400" />
                                    {t("home.recentEmpty")}
                                </span>
                            </div>
                        ) : null}
                    </div>
                )}
            </section>
        </div>
    );
}
