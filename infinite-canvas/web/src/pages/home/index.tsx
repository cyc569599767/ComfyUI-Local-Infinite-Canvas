import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";

import CanvasPage from "@/pages/canvas";
import AssetsPage from "@/pages/assets";
import { HomeFogBackground } from "@/pages/home/home-fog-background";
import { HomePanel } from "@/pages/home/home-panel";

type HomeSection = "home" | "canvas" | "assets";

/**
 * 首页内容区。左侧导航由布局层提供（AppSidebar），这里只负责三个面板本身：
 * 首页对话面板、我的画布（内嵌画布库）、我的资产。
 *
 * 面板状态走 ?section=，刷新和前进后退都能落回同一面板，链接也能直接分享。
 */
export default function HomeShellPage() {
    const [searchParams, setSearchParams] = useSearchParams();
    const [section, setSection] = useState<HomeSection>(() => readSection(searchParams));
    const [scrollTop, setScrollTop] = useState(0);
    const scrollRef = useRef<HTMLDivElement>(null);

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
        <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background text-stone-950 dark:text-stone-100">
            {/* 背景只铺内容区，侧栏保持纯色，视觉上把两栏分开。 */}
            <div className="pointer-events-none absolute inset-0 overflow-hidden">
                <HomeFogBackground scrollTop={scrollTop} />
            </div>

            <div className="relative z-10 flex min-h-0 min-w-0 flex-1 flex-col">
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