import { useEffect, useState } from "react";
import { Boxes, Image as ImageIcon, LayoutGrid, Maximize2, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { UserStatusActions } from "@/components/layout/user-status-actions";
import { LOCAL_ONLY } from "@/constant/app-mode";
import { navigationTools } from "@/constant/navigation-tools";
import { cn } from "@/lib/utils";

type SidebarItem = { to: string; labelKey: string; icon: typeof LayoutGrid };

/** 主入口。顺序固定：首页 → 我的画布 → 白模预演 → 我的资产。 */
const PRIMARY_ITEMS: SidebarItem[] = [
    { to: "/", labelKey: "home.sections.home", icon: LayoutGrid },
    { to: "/canvas", labelKey: "home.sections.canvas", icon: Maximize2 },
    { to: "/truman", labelKey: "home.sections.truman", icon: Boxes },
    { to: "/assets", labelKey: "home.sections.assets", icon: ImageIcon },
];

/** 顶栏已隐藏，云端模式下的生图 / 视频 / 提示词库入口补在侧栏，否则无处可进。 */
const TOOL_ITEMS: SidebarItem[] = LOCAL_ONLY
    ? []
    : navigationTools.filter((tool) => ["image", "video", "prompts"].includes(tool.slug)).map((tool) => ({ to: `/${tool.slug}`, labelKey: `navigation.${tool.slug}`, icon: tool.icon }));

/**
 * 判断当前路由属于哪一项。
 *
 * 画布编辑器（/canvas/<id>）也算「我的画布」：侧栏在编辑器里必须保留，
 * 高亮也跟着留在画布上，否则用户会以为已经离开了画布区。
 * 首页的面板状态在 ?section= 上（/?section=canvas 就是画布库），要一起看。
 */
function activeItemOf(pathname: string, section: string | null) {
    if (pathname.startsWith("/canvas")) return "/canvas";
    if (pathname.startsWith("/truman")) return "/truman";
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
    const navigate = useNavigate();
    const { pathname, search } = useLocation();
    const [collapsed, setCollapsed] = useState(false);
    const active = activeItemOf(pathname, new URLSearchParams(search).get("section"));
    // AppTopNav 在首页隐藏（入口都在侧栏），所以首页底部这排图标是唯一入口，必须保留。
    // 画布编辑器里 CanvasTopBar 自带一整套同样的操作，再来一份就是同一行图标出现两次。
    // 白模预演也自带顶栏那排（返回、导出、比例），同样跳过。
    const showFooterActions = !/^\/canvas\/[^/]+/.test(pathname) && !pathname.startsWith("/truman");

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
                    <SidebarLink key={item.to} item={item} collapsed={collapsed} active={active === item.to} label={t(item.labelKey)} />
                ))}
                {TOOL_ITEMS.length ? <hr className="my-3 border-0 border-t border-stone-200 dark:border-stone-800" /> : null}
                {TOOL_ITEMS.map((item) => (
                    <SidebarLink key={item.to} item={item} collapsed={collapsed} active={active === item.to} label={t(item.labelKey)} />
                ))}
            </nav>

            <div className="mt-auto shrink-0 pt-6">
                {/* 画布编辑器自带顶栏那排「打赏/语言/主题/版本/GitHub」，
                    侧栏底部再放一份就是同一行图标出现两次，所以只在没有顶栏的页面渲染。
                    顶栏的显隐规则和 AppTopNav 保持一致：首页隐藏、画布编辑器有自带的一份。 */}
                {showFooterActions ? (
                    // 240px 宽度里这排图标会横向溢出并把版本号裁掉，
                    // 这里让它占满宽度并允许换行；收起时只留图标，把「打赏加群」文字隐掉。
                    <div className={cn("[&>div]:w-full [&>div]:flex-wrap [&>div]:gap-1", collapsed ? "[&>div]:justify-center [&>div_button>span]:hidden" : "[&>div]:justify-start")}>
                        <UserStatusActions showConfig />
                    </div>
                ) : null}
            </div>
        </aside>
    );
}

function SidebarLink({ item, collapsed, active, label }: { item: SidebarItem; collapsed: boolean; active: boolean; label: string }) {
    const Icon = item.icon;
    const navigate = useNavigate();
    return (
        <Link
            to={item.to}
            // 已在当前项时也强制回到列表页：画布里点「我的画布」应该退出编辑器回库。
            onClick={(event) => {
                if (!active) return;
                event.preventDefault();
                navigate(item.to);
            }}
            aria-current={active ? "page" : undefined}
            aria-label={label}
            title={label}
            className={cn(
                "flex min-h-[42px] w-full shrink-0 items-center rounded-lg text-sm transition",
                collapsed ? "justify-center px-3.5" : "gap-2.5 px-3",
                active ? "bg-stone-200/70 font-medium text-stone-950 dark:bg-white/10 dark:text-stone-100" : "text-stone-600 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-100",
            )}
        >
            <Icon className="size-[18px] shrink-0" />
            <span className={cn("truncate whitespace-nowrap transition-all", collapsed ? "max-w-0 opacity-0" : "max-w-[180px] opacity-100")}>{label}</span>
        </Link>
    );
}
