import { createBrowserRouter, Navigate, Outlet, useLocation } from "react-router-dom";

import { AnalyticsTracker } from "@/components/layout/analytics-tracker";
import UserLayout from "@/layouts/user-layout";
import CanvasProjectPage from "@/pages/canvas/project";
import ConfigPage from "@/pages/config";
import DramaListPage from "@/pages/drama";
import DramaProjectPage from "@/pages/drama/project";
import HomePage from "@/pages/home";
import ImagePage from "@/pages/image";
import NotFound from "@/pages/not-found";
import PromptsPage from "@/pages/prompts";
import TrumanMapPage from "@/pages/truman";
import VideoPage from "@/pages/video";
import DigitalHumanPage from "@/pages/digital-human";
import LipSyncPage from "@/pages/lip-sync";
import VoiceDesignPage from "@/pages/voice-design";
import SongCreationPage from "@/pages/song-creation";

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
            { path: "/image", element: <ImagePage /> },
            { path: "/image-workshop/anime-to-real", element: <ImagePage key="anime-to-real" workshop="anime-to-real" /> },
            { path: "/video", element: <VideoPage /> },
            { path: "/voice-workshop/song-creation", element: <SongCreationPage /> },
            { path: "/voice-workshop/voice-design", element: <VoiceDesignPage /> },
            { path: "/voice-workshop/digital-human", element: <DigitalHumanPage /> },
            { path: "/voice-workshop/lip-sync", element: <LipSyncPage /> },
            { path: "/assets", element: <HomeSectionRedirect section="assets" /> },
            { path: "/prompts", element: <PromptsPage /> },
            { path: "/canvas", element: <HomeSectionRedirect section="canvas" /> },
            { path: "/canvas/:id", element: <CanvasProjectPage /> },
            { path: "/truman", element: <TrumanMapPage /> },
            { path: "/drama", element: <DramaListPage /> },
            { path: "/drama/:id", element: <DramaProjectPage /> },
            { path: "/config", element: <ConfigPage /> },
        ],
    },
    { path: "*", element: <NotFound /> },
]);
