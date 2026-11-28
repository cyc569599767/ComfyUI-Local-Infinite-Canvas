import { useEffect, useState } from "react";
import { AudioLines, BookOpen, Boxes, ChevronDown, Clapperboard, Image as ImageIcon, LayoutGrid, Maximize2, Music2, PanelLeftClose, PanelLeftOpen, PanelsTopLeft, UserRound } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { UserStatusActions } from "@/components/layout/user-status-actions";
import { isWorkbenchPath, sidebarGroupForPath, toggleSidebarGroup, workbenchTools, type SidebarGroup } from "@/constant/navigation-tools";
import { readLastCanvas, resolveCanvasMenuPath } from "@/lib/canvas/last-canvas";
import { cn } from "@/lib/utils";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { resolveDramaMenuPath } from "@/lib/drama/navigation";
import { readLastTrumanScene, resolveTrumanMenuPath } from "@/lib/truman/last-scene";
import { useTrumanStore } from "@/stores/use-truman-store";

type SidebarItem = { to: string; labelKey: string; icon: typeof LayoutGrid };

type SidebarGroupItem = SidebarItem;

const IMAGE_WORKSHOP_ITEMS: SidebarGroupItem[] = [{ to: "/image-workshop/anime-to-real", labelKey: "navigation.animeToReal", icon: ImageIcon }];

const VOICE_WORKSHOP_ITEMS: SidebarGroupItem[] = [
    { to: "/voice-workshop/song-creation", labelKey: "navigation.songCreation", icon: Music2 },
    { to: "/voice-workshop/voice-design", labelKey: "navigation.voiceDesign", icon: AudioLines },
    { to: "/voice-workshop/digital-human", labelKey: "navigation.digitalHuman", icon: UserRound },
    { to: "/voice-workshop/lip-sync", labelKey: "navigation.lipSync", icon: Clapperboard },
];

/** 主入口。提示词库独立放在我的资产上方，工作台保留生图 / 视频。 */
const PRIMARY_ITEMS: SidebarItem[] = [
    { to: "/", labelKey: "home.sections.home", icon: LayoutGrid },
    { to: "/canvas", labelKey: "home.sections.canvas", icon: Maximize2 },
    { to: "/drama", labelKey: "home.sections.drama", icon: Clapperboard },
    { to: "/truman", labelKey: "home.sections.truman", icon: Boxes },
    { to: "/prompts", labelKey: "navigation.prompts", icon: BookOpen },
    { to: "/assets", labelKey: "home.sections.assets", icon: ImageIcon },
];

/** 独立功能保留，统一归入工作台子菜单；本地与完整模式一致。 */
const TOOL_ITEMS: SidebarItem[] = workbenchTools.map((tool) => ({ to: `/${tool.slug}`, labelKey: `navigation.${tool.slug}`, icon: tool.icon }));

/**
 * 判断当前路由属于哪一项。
 *
 * 画布编辑器（/canvas/<id>）也算「我的画布」：侧栏在编辑器里必须保留，
 * 高亮也跟着留在画布上，否则用户会以为已经离开了画布区。
 * 首页的面板状态在 ?section= 上（/?section=canvas 就是画布库），要一起看。
 */
function activeItemOf(pathname: string, section: string | null) {
    if (pathname.startsWith("/canvas")) return "/canvas";
    if (pathname.startsWith("/drama")) return "/drama";
    if (pathname.startsWith("/truman")) return "/truman";
    if (pathname.startsWith("/voice-workshop")) return "/voice-workshop";
    if (pathname.startsWith("/assets")) return "/assets";
    if (pathname === "/") return section === "canvas" || section === "assets" ? `/${section}` : "/";
    return pathname;
}

/**
 * 应用侧栏。挂在 UserLayout 上而不是首页里 —— 进画布编辑器时它不能消失，
 * 画布只占右侧这一块，和首页、画布库、资产页共用同一条导航。
 *
 * 收起状态用组件内 state：UserLayout 在路由切换时不会重建，
 * 所以在画布和首页之间来回走，收起/展开的选择会保留。
 */
export function AppSidebar() {
    const { t } = useTranslation();
    const { pathname, search } = useLocation();
    const [collapsed, setCollapsed] = useState(false);
    const workbenchActive = isWorkbenchPath(pathname);
    const [openGroup, setOpenGroup] = useState<SidebarGroup | null>(() => sidebarGroupForPath(pathname));
    const workbenchOpen = openGroup === "workbench";
    const imageWorkshopOpen = openGroup === "image-workshop";
    const voiceWorkshopOpen = openGroup === "voice-workshop";
    const imageWorkshopActive = pathname.startsWith("/image-workshop/");
    const toggleGroup = (group: SidebarGroup) => setOpenGroup((current) => toggleSidebarGroup(current, group));
    useEffect(() => {
        const routeGroup = sidebarGroupForPath(pathname);
        if (routeGroup) setOpenGroup(routeGroup);
    }, [pathname]);
    const active = activeItemOf(pathname, new URLSearchParams(search).get("section"));
    const voiceWorkshopActive = active === "/voice-workshop" || active.startsWith("/voice-workshop/");
    const config = useEffectiveConfig();
    const dramaDestination = resolveDramaMenuPath({ dramaActive: active === "/drama", baseUrl: config.baseUrl });
    const trumanDestination = useTrumanStore((state) =>
        resolveTrumanMenuPath({
            trumanActive: active === "/truman",
            hydrated: state.hydrated,
            lastId: readLastTrumanScene(),
            sceneIds: state.scenes.map((scene) => scene.id),
        }),
    );
    // 路由切换时重新读取最后打开记录，hydration / 删除项目时同步更新目标。
    // selector 只返回地址字符串，拖动节点等项目内容更新不会重渲染整条侧栏。
    const canvasDestination = useCanvasStore((state) =>
        resolveCanvasMenuPath({
            canvasActive: active === "/canvas",
            hydrated: state.hydrated,
            lastId: readLastCanvas(),
            projectIds: state.projects.map((project) => project.id),
        }),
    );
    // 底部操作固定贴在侧栏底部；不因页面路由重复渲染或消失。
    const showFooterActions = true;

    // 窗口窄到放不下 240px 时自动收起，避免内容区被挤到无法操作。
    useEffect(() => {
        const query = window.matchMedia("(max-width: 900px)");
        const apply = () => query.matches && setCollapsed(true);
        apply();
        query.addEventListener("change", apply);
        return () => query.removeEventListener("change", apply);
    }, []);

    return (
        <aside
            className={cn(
                "relative z-20 flex min-h-0 shrink-0 flex-col overflow-x-hidden overflow-y-auto border-r border-stone-200 bg-background px-3 pb-4 pt-5 text-stone-950 transition-[width] duration-200 dark:border-stone-800 dark:text-stone-100",
                collapsed ? "w-[72px]" : "w-[240px]",
            )}
            aria-label={t("home.sidebarLabel")}
        >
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
                        <Link to="/" className="flex min-w-0 items-center gap-[9px] overflow-hidden">
                            <span className="size-[30px] shrink-0 bg-current" style={{ mask: "url(/logo.svg) center / contain no-repeat", WebkitMask: "url(/logo.svg) center / contain no-repeat" }} />
                            <span className="max-w-[150px] truncate whitespace-nowrap text-xl font-semibold tracking-tight">{t("meta.title")}</span>
                        </Link>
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
                {PRIMARY_ITEMS.map((item) => (
                    <SidebarLink
                        key={item.to}
                        item={item}
                        destination={item.to === "/canvas" ? canvasDestination : item.to === "/drama" ? dramaDestination : item.to === "/truman" ? trumanDestination : item.to}
                        collapsed={collapsed}
                        active={active === item.to}
                        label={t(item.labelKey)}
                    />
                ))}
                <div className="mt-2 border-t border-stone-200 pt-2 dark:border-stone-800">
                    <button
                        type="button"
                        aria-label={t("navigation.voiceWorkshop")}
                        title={t("navigation.voiceWorkshop")}
                        aria-expanded={voiceWorkshopOpen}
                        aria-controls="voice-workshop-submenu"
                        onClick={() => toggleGroup("voice-workshop")}
                        className={cn(
                            "flex min-h-[42px] w-full cursor-pointer items-center rounded-lg text-sm transition",
                            collapsed ? "justify-center px-3.5" : "gap-2.5 px-3",
                            voiceWorkshopActive ? "bg-stone-200/70 font-medium text-stone-950 dark:bg-white/10 dark:text-stone-100" : "text-stone-600 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5",
                        )}
                    >
                        <AudioLines className="size-[18px] shrink-0" />
                        {!collapsed ? (
                            <>
                                <span className="flex-1 text-left">{t("navigation.voiceWorkshop")}</span>
                                <ChevronDown className={cn("size-4 transition-transform", !voiceWorkshopOpen && "-rotate-90")} />
                            </>
                        ) : null}
                    </button>
                    <ul id="voice-workshop-submenu" aria-label={t("navigation.voiceWorkshop")} hidden={!voiceWorkshopOpen} className={cn("mt-1 space-y-1", !collapsed && "ml-5 border-l border-stone-200 pl-2 dark:border-stone-800")}>
                        {VOICE_WORKSHOP_ITEMS.map((item) => (
                            <li key={item.to}>
                                <SidebarLink item={item} collapsed={collapsed} active={pathname === item.to || pathname.startsWith(`${item.to}/`)} label={t(item.labelKey)} />
                            </li>
                        ))}
                    </ul>
                </div>
                <div className="mt-2 border-t border-stone-200 pt-2 dark:border-stone-800">
                    <button
                        type="button"
                        aria-label={t("navigation.imageWorkshop")}
                        title={t("navigation.imageWorkshop")}
                        aria-expanded={imageWorkshopOpen}
                        aria-controls="image-workshop-submenu"
                        onClick={() => toggleGroup("image-workshop")}
                        className={cn(
                            "flex min-h-[42px] w-full cursor-pointer items-center rounded-lg text-sm transition",
                            collapsed ? "justify-center px-3.5" : "gap-2.5 px-3",
                            imageWorkshopActive ? "bg-stone-200/70 font-medium text-stone-950 dark:bg-white/10 dark:text-stone-100" : "text-stone-600 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5",
                        )}
                    >
                        <ImageIcon className="size-[18px] shrink-0" />
                        {!collapsed ? (
                            <>
                                <span className="flex-1 text-left">{t("navigation.imageWorkshop")}</span>
                                <ChevronDown className={cn("size-4 transition-transform", !imageWorkshopOpen && "-rotate-90")} />
                            </>
                        ) : null}
                    </button>
                    <ul id="image-workshop-submenu" aria-label={t("navigation.imageWorkshop")} hidden={!imageWorkshopOpen} className={cn("mt-1 space-y-1", !collapsed && "ml-5 border-l border-stone-200 pl-2 dark:border-stone-800")}>
                        {IMAGE_WORKSHOP_ITEMS.map((item) => (
                            <li key={item.to}>
                                <SidebarLink item={item} collapsed={collapsed} active={pathname === item.to || pathname.startsWith(`${item.to}/`)} label={t(item.labelKey)} />
                            </li>
                        ))}
                    </ul>
                </div>
                <div className="mt-2 border-t border-stone-200 pt-2 dark:border-stone-800">
                    <button
                        type="button"
                        aria-label={t("navigation.workbench")}
                        title={t("navigation.workbench")}
                        aria-expanded={workbenchOpen}
                        aria-controls="workbench-submenu"
                        onClick={() => toggleGroup("workbench")}
                        className={cn(
                            "flex min-h-[42px] w-full cursor-pointer items-center rounded-lg text-sm transition",
                            collapsed ? "justify-center px-3.5" : "gap-2.5 px-3",
                            workbenchActive ? "bg-stone-200/70 font-medium text-stone-950 dark:bg-white/10 dark:text-stone-100" : "text-stone-600 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5",
                        )}
                    >
                        <PanelsTopLeft className="size-[18px] shrink-0" />
                        {!collapsed ? (
                            <>
                                <span className="flex-1 text-left">{t("navigation.workbench")}</span>
                                <ChevronDown className={cn("size-4 transition-transform", !workbenchOpen && "-rotate-90")} />
                            </>
                        ) : null}
                    </button>
                    <ul id="workbench-submenu" aria-label={t("navigation.workbench")} hidden={!workbenchOpen} className={cn("mt-1 space-y-1", !collapsed && "ml-5 border-l border-stone-200 pl-2 dark:border-stone-800")}>
                        {TOOL_ITEMS.map((item) => (
                            <li key={item.to}>
                                <SidebarLink item={item} collapsed={collapsed} active={pathname === item.to || pathname.startsWith(`${item.to}/`)} label={t(item.labelKey)} />
                            </li>
                        ))}
                    </ul>
                </div>
            </nav>

            <div className="mt-auto shrink-0 pt-6">
                {/* 侧栏底部操作始终保留；打赏入口仅从这里移除，顶栏入口不受影响。 */}
                {showFooterActions ? (
                    <div className={cn("[&>div]:w-full [&>div]:flex-wrap [&>div]:gap-1", collapsed ? "[&>div]:justify-center [&>div_button>span]:hidden" : "[&>div]:justify-start")}>
                        <UserStatusActions showConfig showDonation={false} />
                    </div>
                ) : null}
            </div>
        </aside>
    );
}

function SidebarLink({ item, destination = item.to, collapsed, active, label }: { item: SidebarItem; destination?: string; collapsed: boolean; active: boolean; label: string }) {
    const Icon = item.icon;
    const navigate = useNavigate();
    return (
        <Link
            to={destination}
            // 已在当前项时仍回列表页；从其它菜单返回画布才使用上次打开的地址。
            onClick={(event) => {
                if (!active || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                navigate(destination);
            }}
            aria-current={active ? "page" : undefined}
            aria-label={label}
            title={label}
            className={cn(
                "relative flex min-h-[42px] w-full shrink-0 items-center rounded-lg border border-transparent text-sm transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500",
                collapsed ? "justify-center px-3.5" : "gap-2.5 px-3",
                active ? "!border-violet-300 !bg-violet-100 font-semibold !text-violet-900 shadow-sm dark:!border-violet-600 dark:!bg-violet-950 dark:!text-violet-100" : "text-stone-600 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-100",
            )}
        >
            {active ? <span aria-hidden="true" data-sidebar-active-indicator className="absolute left-0 top-1/2 h-5 w-1 -translate-y-1/2 rounded-r bg-violet-600 dark:bg-violet-300" /> : null}
            <Icon className="size-[18px] shrink-0" />
            <span className={cn("truncate whitespace-nowrap transition-all", collapsed ? "max-w-0 opacity-0" : "max-w-[180px] opacity-100")}>{label}</span>
        </Link>
    );
}
