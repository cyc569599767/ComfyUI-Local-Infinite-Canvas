import { ArrowRight, FileText, Plus, SearchX } from "lucide-react";
import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { HomeComposer } from "@/pages/home/home-composer";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";

/** 首页主面板：一句对话开一张新画布（带附件与模型），下面列出最近画布。 */
export function HomePanel({ onShowLibrary }: { onShowLibrary: () => void }) {
    const { t, i18n } = useTranslation();
    const navigate = useNavigate();
    const projects = useCanvasStore((state) => state.projects);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const recent = useMemo(() => [...projects].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 3), [projects]);
    const openProject = (project: CanvasProject) => navigate(`/canvas/${project.id}`);

    return (
        <div className="mx-auto w-full max-w-5xl px-6 pb-16 pt-10 sm:px-10">
            <section aria-label={t("home.heroTitle")}>
                <div className="flex items-center gap-3">
                    {/* 和 Toonflow 首页一致：标题前放一枚小图标，弱化「大标题」的存在感，让输入框成为视觉焦点。 */}
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-stone-900/5 text-stone-700 dark:bg-white/10 dark:text-stone-200" aria-hidden="true">
                        <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M4 20s.6-3.2 2.6-5.2l8-8a2.4 2.4 0 0 1 3.4 0l.6.6a2.4 2.4 0 0 1 0 3.4l-8 8C8.6 20.8 4 20 4 20Z" />
                            <path d="M13.5 7.5 16.5 10.5" />
                        </svg>
                    </span>
                    <h1 className="text-balance text-2xl font-semibold tracking-tight text-stone-950 sm:text-3xl dark:text-stone-100">{t("home.heroTitle")}</h1>
                </div>
                <p className="mt-3 max-w-2xl text-sm leading-6 text-stone-500 dark:text-stone-400">{t("home.heroDescription")}</p>

                <HomeComposer />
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
                    <div className="grid min-h-32 place-items-center rounded-2xl border border-dashed border-stone-200 text-sm text-stone-500 dark:border-stone-800">{t("canvas.loading")}</div>
                ) : (
                    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                        <button
                            type="button"
                            onClick={onShowLibrary}
                            className="flex min-h-40 cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-stone-300 bg-transparent text-stone-600 transition hover:border-stone-400 hover:bg-stone-50 dark:border-stone-700 dark:text-stone-300 dark:hover:border-stone-500 dark:hover:bg-white/5"
                        >
                            <span className="grid size-9 place-items-center rounded-full bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900">
                                <Plus className="size-4" />
                            </span>
                            <span className="text-sm font-medium">{t("canvas.create")}</span>
                        </button>
                        {recent.map((project) => (
                            <button
                                key={project.id}
                                type="button"
                                onClick={() => openProject(project)}
                                className="flex min-h-40 cursor-pointer flex-col justify-between rounded-2xl bg-[#f1eee8] p-4 text-left transition hover:bg-[#ebe6dc] dark:bg-white/5 dark:hover:bg-white/10"
                            >
                                <span className="grid size-9 place-items-center rounded-lg bg-white/70 text-stone-500 dark:bg-white/10 dark:text-stone-300">
                                    <FileText className="size-4" />
                                </span>
                                <span className="min-w-0">
                                    <span className="block truncate text-base font-semibold text-stone-950 dark:text-stone-100">{project.title}</span>
                                    <span className="mt-1 block text-xs text-stone-500 dark:text-stone-400">
                                        {t("canvas.project.stats", { nodes: project.nodes.length, connections: project.connections.length })} ·{" "}
                                        {new Date(project.updatedAt).toLocaleString(i18n.resolvedLanguage, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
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
