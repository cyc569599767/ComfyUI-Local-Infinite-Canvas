import type { ReactNode } from "react";
import { useLocation } from "react-router-dom";

import { AgentPet } from "@/components/agent/agent-pet";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { AppTopNav } from "@/components/layout/app-top-nav";

/**
 * 主菜单覆盖首页、项目与工作台子页；进入生图/视频/提示词库也不能卸载侧栏。
 * 配置页保留既有顶栏布局，旧页面地址继续可用。
 */
const SIDEBAR_ROUTE = /^\/$|^\/canvas(\/|$)|^\/truman(\/|$)|^\/assets(\/|$)|^\/drama(\/|$)|^\/voice-workshop(\/|$)|^\/image-workshop(\/|$)|^\/(image|video|prompts)(\/|$)/;

export default function UserLayout({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    const withSidebar = SIDEBAR_ROUTE.test(pathname);
    const isCanvasEditor = /^\/canvas\/[^/]+\/?$/.test(pathname);

    return (
        <div className="flex h-dvh overflow-hidden bg-background text-foreground">
            {/* 侧栏挂在布局层：进画布编辑器时它必须还在，画布只占右侧这一块。 */}
            {withSidebar ? <AppSidebar /> : null}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <AppTopNav />
                <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
            </div>
            <AgentPet showLauncher={!isCanvasEditor} />
        </div>
    );
}
