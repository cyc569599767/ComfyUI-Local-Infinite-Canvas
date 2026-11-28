import { Bot, Menu } from "lucide-react";
import { Button, Tooltip } from "antd";
import { Link, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { isWorkbenchPath, navigationTools, type NavigationToolSlug } from "@/constant/navigation-tools";
import { AppConfigModal } from "@/components/layout/app-config-modal";
import { ResourceSetupGate } from "@/components/layout/resource-setup-gate";
import { MobileNavDrawer } from "@/components/layout/mobile-nav-drawer";
import { UserStatusActions } from "@/components/layout/user-status-actions";
import { cn } from "@/lib/utils";
import { useEffect, useRef, useState } from "react";
import { useAgentStore } from "@/stores/use-agent-store";
import { LOCAL_ONLY } from "@/constant/app-mode";
import { readLastCanvas, resolveCanvasMenuPath } from "@/lib/canvas/last-canvas";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";

export function AppTopNav() {
    const { t } = useTranslation();
    const { pathname, search } = useLocation();
    const canvasActive = pathname.startsWith("/canvas") || (pathname === "/" && new URLSearchParams(search).get("section") === "canvas");
    const canvasDestination = useCanvasStore((state) => resolveCanvasMenuPath({ canvasActive, hydrated: state.hydrated, lastId: readLastCanvas(), projectIds: state.projects.map((project) => project.id) }));
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const autoConnectRef = useRef(false);
    const agentToken = useAgentStore((state) => state.token);
    const agentEnabled = useAgentStore((state) => state.enabled);
    const agentConnected = useAgentStore((state) => state.connected);
    const connectAgent = useAgentStore((state) => state.connectAgent);
    const togglePanel = useAgentStore((state) => state.togglePanel);
    const panelOpen = useAgentStore((state) => state.panelOpen);
    // 首页自带左侧导航（首页 / 我的画布 / 白模预演 / 我的资产），顶栏再挂一遍是重复入口；
    // 画布工作区、白模预演、AI 漫剧和数字人工作台都占满内容区，页面自带标题与操作，不再重复挂全局顶栏。
    const hideHeader = pathname === "/" || /^\/canvas\/[^/]+/.test(pathname) || pathname.startsWith("/truman") || pathname.startsWith("/drama") || pathname === "/voice-workshop/digital-human" || pathname === "/voice-workshop/lip-sync" || pathname === "/voice-workshop/song-creation" || pathname === "/voice-workshop/voice-design" || pathname === "/image-workshop/anime-to-real";
    const workbenchPage = isWorkbenchPath(pathname);
    const promptsPage = pathname === "/prompts" || pathname.startsWith("/prompts/");
    const slug = pathname.split("/").filter(Boolean)[0];
    const activeToolSlug = navigationTools.some((tool) => tool.slug === slug) ? (slug as NavigationToolSlug) : undefined;

    useEffect(() => {
        if (autoConnectRef.current || agentEnabled || agentConnected || !agentToken.trim()) return;
        autoConnectRef.current = true;
        connectAgent({ silent: true });
    }, [agentConnected, agentEnabled, agentToken, connectAgent]);

    return (
        <>
            {!hideHeader ? (
                <header className="sticky top-0 z-20 h-12 shrink-0 border-b border-stone-200 bg-background/90 backdrop-blur-xl dark:border-stone-800">
                    <div className="mx-auto flex h-full w-full max-w-[1440px] items-stretch justify-between gap-3 px-4">
                        {workbenchPage || promptsPage ? (
                            <div className="flex min-w-0 items-center gap-2 text-sm">
                                {workbenchPage ? (
                                    <>
                                        <span className="text-stone-500">{t("navigation.workbench")}</span>
                                        <span aria-hidden="true" className="text-stone-400">
                                            /
                                        </span>
                                    </>
                                ) : null}
                                <span className="truncate font-medium">{t(`navigation.${activeToolSlug}`)}</span>
                            </div>
                        ) : (
                            <div className="flex min-w-0 items-center">
                                <Link to="/" className="flex h-full shrink-0 items-center gap-2 text-sm font-semibold leading-none tracking-tight text-stone-950 transition hover:text-stone-600 dark:text-stone-100 dark:hover:text-stone-300">
                                    <span
                                        className="size-5 shrink-0 bg-current"
                                        style={{
                                            mask: "url(/logo.svg) center / contain no-repeat",
                                            WebkitMask: "url(/logo.svg) center / contain no-repeat",
                                        }}
                                    />
                                    <span className="text-base font-medium">{t("meta.title")}</span>
                                </Link>

                                <button
                                    type="button"
                                    className="ml-3 inline-flex size-8 shrink-0 items-center justify-center text-stone-600 transition hover:text-stone-950 md:hidden dark:text-stone-300 dark:hover:text-white"
                                    onClick={() => setMobileNavOpen(true)}
                                    aria-label={t("topNav.openMenu")}
                                    title={t("topNav.menu")}
                                >
                                    <Menu className="size-5" />
                                </button>

                                <nav className="hide-scrollbar ml-8 hidden h-12 min-w-0 items-center gap-7 overflow-x-auto md:flex">
                                    {navigationTools.map((tool) => {
                                        const Icon = tool.icon;
                                        const active = tool.slug === activeToolSlug;
                                        return (
                                            <Link
                                                key={tool.slug}
                                                to={tool.slug === "canvas" ? canvasDestination : `/${tool.slug}`}
                                                aria-current={active ? "page" : undefined}
                                                className={cn(
                                                    "relative flex h-12 shrink-0 items-center gap-2 text-sm leading-6 transition after:absolute after:inset-x-0 after:bottom-0 after:h-px",
                                                    active
                                                        ? "font-medium text-stone-950 after:bg-stone-950 dark:text-stone-100 dark:after:bg-stone-100"
                                                        : "text-stone-500 after:bg-transparent hover:text-stone-950 dark:text-stone-400 dark:hover:text-stone-100",
                                                )}
                                            >
                                                <Icon className="size-4" />
                                                <span className="truncate">{t(`navigation.${tool.slug}`)}</span>
                                            </Link>
                                        );
                                    })}
                                </nav>
                            </div>
                        )}

                        <div className={cn("my-auto flex h-9 min-w-0 items-center justify-end gap-2 justify-self-end whitespace-nowrap", workbenchPage && "[&>div>button>span]:max-sm:hidden")}>
                            {!LOCAL_ONLY ? (
                                <Tooltip title={t(panelOpen ? "topNav.closeAgent" : "topNav.openAgent")}>
                                    <Button type="text" shape="circle" className="!h-8 !w-8 !min-w-8" icon={<Bot className="size-4" />} onClick={togglePanel} aria-label={t(panelOpen ? "topNav.closeAgent" : "topNav.openAgent")} />
                                </Tooltip>
                            ) : null}
                            <UserStatusActions />
                        </div>
                    </div>
                </header>
            ) : null}

            <MobileNavDrawer open={mobileNavOpen} activeToolSlug={activeToolSlug} canvasDestination={canvasDestination} onClose={() => setMobileNavOpen(false)} />
            <AppConfigModal />
            <ResourceSetupGate />
        </>
    );
}
