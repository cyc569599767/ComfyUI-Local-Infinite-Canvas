import { createBrowserRouter, Navigate, Outlet, useLocation } from "react-router-dom";

import { AnalyticsTracker } from "@/components/layout/analytics-tracker";
import { LOCAL_ONLY } from "@/constant/app-mode";
import UserLayout from "@/layouts/user-layout";
import CanvasProjectPage from "@/pages/canvas/project";
import ConfigPage from "@/pages/config";
import HomePage from "@/pages/home";
import ImagePage from "@/pages/image";
import NotFound from "@/pages/not-found";
import PromptsPage from "@/pages/prompts";
import TrumanMapPage from "@/pages/truman";
import VideoPage from "@/pages/video";

/**
 * 画布库与资产页现在是首页左栏的两个面板（我的画布 / 我的资产）。
 * 旧地址保留为别名并带上 ?section=，让书签、外部链接和画布页里的「返回画布库」继续可用。
 */
function HomeSectionRedirect({ section }: { section: "canvas" | "assets" }) {
    const { search } = useLocation();
    const params = new URLSearchParams(search);
    // 保留 mode 等参数：画布库内嵌后仍要认 ?mode=new/recent 的自动进入逻辑。
    params.set("section", section);
    return <Navigate to={`/?${params.toString()}`} replace />;
}

export const router = createBrowserRouter([
    {
        element: (
            <UserLayout>
                <AnalyticsTracker />
                <Outlet />
            </UserLayout>
        ),
        children: [
            { path: "/", element: <HomePage /> },
            { path: "/image", element: LOCAL_ONLY ? <NotFound /> : <ImagePage /> },
            { path: "/video", element: LOCAL_ONLY ? <NotFound /> : <VideoPage /> },
            { path: "/assets", element: <HomeSectionRedirect section="assets" /> },
            { path: "/prompts", element: LOCAL_ONLY ? <NotFound /> : <PromptsPage /> },
            { path: "/canvas", element: <HomeSectionRedirect section="canvas" /> },
            { path: "/canvas/:id", element: <CanvasProjectPage /> },
            { path: "/truman", element: <TrumanMapPage /> },
            { path: "/config", element: <ConfigPage /> },
        ],
    },
    { path: "*", element: <NotFound /> },
]);
