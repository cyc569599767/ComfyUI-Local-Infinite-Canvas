import type { ReactNode } from "react";
import { useLocation } from "react-router-dom";

import { AgentPet } from "@/components/agent/agent-pet";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { AppTopNav } from "@/components/layout/app-top-nav";

/**
 * 侧栏只服务「工作台」这条主线：首页、画布库、画布编辑器、白模预演、资产页。
 * 生图 / 视频 / 提示词库 / 配置仍走顶栏，避免两条导航同时列同一批入口。
 */
const SIDEBAR_ROUTE = /^\/$|^\/canvas(\/|$)|^\/truman(\/|$)|^\/assets(\/|$)/;

export default function UserLayout({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    const withSidebar = SIDEBAR_ROUTE.test(pathname);

    return (
        <div className="flex h-dvh overflow-hidden bg-background text-foreground">
            {/* 侧栏挂在布局层：进画布编辑器时它必须还在，画布只占右侧这一块。 */}
            {withSidebar ? <AppSidebar /> : null}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <AppTopNav />
                <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
            </div>
            <AgentPet />
        </div>
    );
}
