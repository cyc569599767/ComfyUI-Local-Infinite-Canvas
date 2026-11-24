import { useEffect, useMemo, useRef, useState } from "react";
import { Image as ImageIcon, LayoutGrid, Maximize2, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { UserStatusActions } from "@/components/layout/user-status-actions";
import { LOCAL_ONLY } from "@/constant/app-mode";
import { navigationTools } from "@/constant/navigation-tools";
import CanvasPage from "@/pages/canvas";
import AssetsPage from "@/pages/assets";
import { HomeFogBackground } from "@/pages/home/home-fog-background";
import { HomePanel } from "@/pages/home/home-panel";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { hasResumedThisSession, markResumedThisSession, readLastCanvas, resolveResumeCanvasId } from "@/lib/canvas/last-canvas";
import { cn } from "@/lib/utils";

type HomeSection = "home" | "canvas" | "assets";

const SECTIONS = [
    { id: "home" as const, labelKey: "home.sections.home", icon: LayoutGrid },
    { id: "canvas" as const, labelKey: "home.sections.canvas", icon: Maximize2 },
    { id: "assets" as const, labelKey: "home.sections.assets", icon: ImageIcon },
];

/** 顶栏在首页被隐藏，云端模式下的生图 / 视频 / 提示词库入口要在这里补上，否则无处可进。 */
const TOOL_SECTIONS = LOCAL_ONLY
    ? []
    : navigationTools.filter((tool) => ["image", "video", "prompts"].includes(tool.slug)).map((tool) => ({ ...tool, to: `/${tool.slug}` }));

/** 首页外壳：左侧导航 + 右侧内容。三个面板共用同一条侧栏，不再各占一个顶级路由。 */
export default function HomeShellPage() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const [section, setSection] = useState<HomeSection>(() => readSection(searchParams));
    const [collapsed, setCollapsed] = useState(false);
    const [scrollTop, setScrollTop] = useState(0);
    const scrollRef = useRef<HTMLDivElement>(null);
    const projects = useCanvasStore((state) => state.projects);
    const hydrated = useCanvasStore((state) => state.hydrated);

    // 启动时恢复上次打开的画布。必须在 store 水合之后判断，否则 projects 还是空的，
    // 会被误判成「画布已删除」而放弃恢复；每个会话只自动跳一次，否则首页入口会被永久弹走。
    // 显式要求某个面板时（?section=canvas/assets，含旧地址 /canvas 的重定向）不自动恢复，
    // 否则从画布里点「返回画布库」会被立刻弹回同一张画布。
    const resumeId = useMemo(() => {
        if (!hydrated || hasResumedThisSession() || searchParams.get("section")) return "";
        return resolveResumeCanvasId(readLastCanvas(), projects.map((project) => project.id));
    }, [hydrated, projects, searchParams]);

    useEffect(() => {
        // 直接落在某个面板（?section=，含旧地址 /canvas、/assets 的重定向）说明用户是想逛库，
        // 这时把「本会话已恢复过」标记掉，之后点侧栏「首页」才不会被弹回上次的画布。
        if (searchParams.get("section") && !hasResumedThisSession()) markResumedThisSession();
    }, [searchParams]);

    useEffect(() => {
        if (!resumeId) return;
        markResumedThisSession();
        navigate(`/canvas/${resumeId}`, { replace: true });
    }, [navigate, resumeId]);

    // 侧栏切换写回 ?section=，刷新和前进后退都能落回同一面板，链接也能直接分享。
    const showSection = (next: HomeSection) => {
        setSection(next);
        const params = new URLSearchParams(searchParams);
        if (next === "home") params.delete("section");
        else params.set("section", next);
        setSearchParams(params, { replace: true });
        scrollRef.current?.scrollTo({ top: 0 });
        setScrollTop(0);
    };

    useEffect(() => {
        setSection(readSection(searchParams));
    }, [searchParams]);

    return (
        <div
            className={cn(
                "relative grid h-full min-h-0 overflow-hidden bg-background text-stone-950 transition-[grid-template-columns] duration-200 dark:text-stone-100",
                collapsed ? "grid-cols-[72px_minmax(0,1fr)]" : "grid-cols-[240px_minmax(0,1fr)]",
            )}
        >
            {/* 背景只铺在内容区，侧栏保持纯色，视觉上把两栏分开。 */}
            <div className="pointer-events-none absolute inset-y-0 right-0 overflow-hidden" style={{ left: collapsed ? 72 : 240 }}>
                <HomeFogBackground scrollTop={scrollTop} />
            </div>

            <aside className="relative z-10 flex min-h-0 flex-col overflow-x-hidden overflow-y-auto border-r border-stone-200 px-3 pb-4 pt-5 dark:border-stone-800" aria-label={t("home.sidebarLabel")}>
                <div className="relative mb-6 flex h-[30px] shrink-0 items-center gap-2 px-2">
                    {/* 收起后不给 logo 留位置：72px 宽度里两个元素会叠在一起，展开按钮反而点不到。 */}
                    {collapsed ? (
                        <button
                            type="button"
                            className="mx-auto grid size-7 cursor-pointer place-items-center rounded-md text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-white/10 dark:hover:text-white"
                            onClick={() => setCollapsed(false)}
                            aria-label={t("home.expandSidebar")}
                            title={t("home.expandSidebar")}
                            aria-expanded={false}
                        >
                            <PanelLeftOpen className="size-[18px]" />
                        </button>
                    ) : (
                        <>
                            <div className="flex min-w-0 items-center gap-[9px] overflow-hidden">
                                <span className="size-[30px] shrink-0 bg-current" style={{ mask: "url(/logo.svg) center / contain no-repeat", WebkitMask: "url(/logo.svg) center / contain no-repeat" }} />
                                <span className="max-w-[150px] truncate whitespace-nowrap text-xl font-semibold tracking-tight">{t("meta.title")}</span>
                            </div>
                            <button
                                type="button"
                                className="absolute right-0 grid size-7 cursor-pointer place-items-center rounded-md text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-white/10 dark:hover:text-white"
                                onClick={() => setCollapsed(true)}
                                aria-label={t("home.collapseSidebar")}
                                title={t("home.collapseSidebar")}
                                aria-expanded
                            >
                                <PanelLeftClose className="size-[18px]" />
                            </button>
                        </>
                    )}
                </div>

                <nav className="flex flex-col gap-1" aria-label={t("home.sidebarLabel")}>
                    {SECTIONS.map((item) => {
                        const Icon = item.icon;
                        const active = section === item.id;
                        return (
                            <button
                                key={item.id}
                                type="button"
                                onClick={() => showSection(item.id)}
                                aria-current={active ? "page" : undefined}
                                aria-label={t(item.labelKey)}
                                title={t(item.labelKey)}
                                className={cn(
                                    "flex min-h-[42px] w-full shrink-0 cursor-pointer items-center rounded-lg text-sm transition",
                                    collapsed ? "justify-center px-3.5" : "gap-2.5 px-3",
                                    active
                                        ? "bg-stone-200/70 font-medium text-stone-950 dark:bg-white/10 dark:text-stone-100"
                                        : "text-stone-600 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-100",
                                )}
                            >
                                <Icon className="size-[18px] shrink-0" />
                                <span className={cn("truncate whitespace-nowrap transition-all", collapsed ? "max-w-0 opacity-0" : "max-w-[180px] opacity-100")}>{t(item.labelKey)}</span>
                            </button>
                        );
                    })}
                    {TOOL_SECTIONS.length ? <hr className="my-3 border-0 border-t border-stone-200 dark:border-stone-800" /> : null}
                    {TOOL_SECTIONS.map((tool) => {
                        const Icon = tool.icon;
                        return (
                            <button
                                key={tool.slug}
                                type="button"
                                onClick={() => navigate(tool.to)}
                                aria-label={t(`navigation.${tool.slug}`)}
                                title={t(`navigation.${tool.slug}`)}
                                className={cn(
                                    "flex min-h-[42px] w-full shrink-0 cursor-pointer items-center rounded-lg text-sm text-stone-600 transition hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-100",
                                    collapsed ? "justify-center px-3.5" : "gap-2.5 px-3",
                                )}
                            >
                                <Icon className="size-[18px] shrink-0" />
                                <span className={cn("truncate whitespace-nowrap transition-all", collapsed ? "max-w-0 opacity-0" : "max-w-[180px] opacity-100")}>{t(`navigation.${tool.slug}`)}</span>
                            </button>
                        );
                    })}
                </nav>

                <div className="mt-auto shrink-0 pt-6">
                    {/* 顶栏那排图标在 240px 侧栏里会横向溢出并把版本号裁掉，
                        这里让它占满宽度并允许换行；收起时只留图标，把「打赏加群」文字隐掉。 */}
                    <div
                        className={cn(
                            "[&>div]:w-full [&>div]:flex-wrap [&>div]:gap-1",
                            collapsed ? "[&>div]:justify-center [&>div_button>span]:hidden" : "[&>div]:justify-start",
                        )}
                    >
                        <UserStatusActions showConfig />
                    </div>
                </div>
            </aside>

            <div className="relative z-10 flex min-h-0 min-w-0 flex-col">
                {section === "home" ? (
                    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto" onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
                        <HomePanel onShowLibrary={() => showSection("canvas")} />
                    </div>
                ) : null}
                {/* 画布库与资产页自带数据和滚动；切走即卸载，回首页不留后台状态。 */}
                {section === "canvas" ? <CanvasPage embedded /> : null}
                {section === "assets" ? <AssetsPage embedded /> : null}
            </div>
        </div>
    );
}

function readSection(params: URLSearchParams): HomeSection {
    const value = params.get("section");
    return value === "canvas" || value === "assets" ? value : "home";
}
