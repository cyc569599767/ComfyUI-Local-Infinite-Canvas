import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isWorkbenchPath, sidebarGroupForPath, toggleSidebarGroup, workbenchTools, type SidebarGroup } from "../src/constant/navigation-tools";

// 侧栏必须活在布局层，不能只挂在首页里。
//
// 曾经的实现把侧栏写在首页组件内，进画布编辑器（/canvas/<id>）就整条消失，
// 画布独占全宽。现在侧栏由 UserLayout 渲染，画布只占右侧那一块。
// 这里对源码断言，防止有人为了「省事」把侧栏挪回页面级组件。

const SRC = path.resolve(import.meta.dir, "../src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

test("主要页面采用显式紧凑样式，保留专用编辑器布局", () => {
    for (const name of ["image", "video", "digital-human", "song-creation", "voice-design", "lip-sync", "assets", "prompts", "canvas", "truman", "drama", "config", "not-found"]) {
        expect(read(`pages/${name}/index.tsx`)).toContain("app-page-title");
    }
    for (const name of ["assets", "prompts", "canvas", "truman", "drama", "config", "song-creation", "voice-design", "lip-sync"]) {
        expect(read(`pages/${name}/index.tsx`)).toContain("app-page-content");
    }
    const css = read("styles/globals.css");
    expect(css).toContain(".app-panel");
    expect(css).toContain("var(--card-foreground)");
    expect(css).toContain("@media (max-width: 640px)");
    expect(css).not.toMatch(/\.app-page\s+(?:p|button|input)\s*\{[^}]*display:\s*none/);
    expect(read("pages/canvas/project.tsx")).not.toContain("app-page-content");
});

test("主页面固定标题与执行入口不落入内容滚动区", () => {
    const pages = ["image", "video", "digital-human", "song-creation", "voice-design", "lip-sync", "assets", "prompts", "canvas", "truman", "drama", "config"];
    const files = [...pages.map(name => `pages/${name}/index.tsx`), "pages/home/home-composer.tsx", ...(["agent", "novel", "h3", "assets", "storyboard", "film"].map(name => `components/drama/drama-${name}-tab.tsx`))];
    for (const file of files) {
        const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        let titles = 0;
        const attrs = (node: ts.JsxElement | ts.JsxSelfClosingElement) => ts.isJsxElement(node) ? node.openingElement.attributes.properties : node.attributes.properties;
        const has = (node: ts.JsxElement | ts.JsxSelfClosingElement, name: string) => attrs(node).some(attr => ts.isJsxAttribute(attr) && attr.name.getText(tree) === name);
        const walk = (node: ts.Node, inHeader = false, inScroller = false) => {
            if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
                if (has(node, "data-fixed-title")) {
                    expect({ file, inScroller }).toEqual({ file, inScroller: false });
                    inHeader = true;
                    titles++;
                }
                if (has(node, "data-execute-action")) expect({ file, inHeader }).toEqual({ file, inHeader: true });
                if (has(node, "data-scroll-body")) inScroller = true;
            }
            ts.forEachChild(node, child => walk(child, inHeader, inScroller));
        };
        walk(tree);
        expect(titles).toBeGreaterThan(0);
    }
});

test("工作坊独立滚动、窄屏分栏有界，标题和参数均保留", () => {
    const css = read("styles/globals.css");
    expect(css).toMatch(/\.app-fixed-header\s*\{[^}]*flex: 0 0 auto/);
    expect(css).toMatch(/\.app-workbench-panel\s*\{[^}]*min-height: 0;[^}]*overflow: hidden/);
    expect(css).toMatch(/\.app-studio-columns\s*\{[^}]*grid-template-rows: minmax\(0, 1.15fr\) minmax\(0, 1fr\)/);
    for (const name of ["song-creation", "voice-design", "lip-sync"]) {
        const page = read(`pages/${name}/index.tsx`);
        expect(page).toContain("app-studio-columns");
        expect(page).toContain("app-studio-stack");
        expect(page).toContain("app-workbench-panel");
        expect(page).toContain("data-scroll-body");
    }
    for (const name of ["agent", "novel", "assets", "h3", "storyboard", "film"]) {
        expect(read(`components/drama/drama-${name}-tab.tsx`)).toContain("app-tab-toolbar");
    }
    for (const name of ["image", "video"]) {
        expect(read(`pages/${name}/index.tsx`)).toMatch(/<Drawer title=\{t\("workbench.logs"\)\}[^\n]*styles=\{\{ body: \{ display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden"/);
    }
    expect(read("pages/prompts/index.tsx")).toContain("onScroll={handleListScroll}");
});

test("常驻宣传说明移除，参数风险和可展开帮助保留", () => {
    for (const [file, token] of [["image", "animeWorkshop.subtitle"], ["digital-human", "digitalHumanWorkshop.description"], ["assets", "assets.description"], ["truman", "truman.description"]]) {
        expect(read(`pages/${file}/index.tsx`)).not.toContain(`t("${token}")`);
    }
    const song = read("pages/song-creation/index.tsx");
    expect(song).toContain("<summary>预检说明</summary>");
    expect(song).toContain("<summary>检测范围与副本说明</summary>");
    expect(song).toContain("quality.warnings.map");
    expect(song).toContain("模型可提前结束");
    expect(read("pages/voice-design/index.tsx")).toContain("我拥有该声音的使用授权");
    expect(read("pages/lip-sync/index.tsx")).toContain("长音频会显著增加显存占用");
    expect(read("pages/prompts/index.tsx")).toContain('t("common.addToAssets")');
    expect(read("components/canvas/canvas-node-hover-toolbar.tsx")).toContain('t("common.addToAssets")');
});

test("子菜单具有高对比选中底色、侧边标记与子路由匹配", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    expect(sidebar).toContain('aria-current={active ? "page" : undefined}');
    expect(sidebar).toContain("data-sidebar-active-indicator");
    expect(sidebar).toContain("!bg-violet-100");
    expect(sidebar).toContain("dark:!bg-violet-950");
    expect(sidebar).toContain("font-semibold");
    expect(sidebar.match(/active=\{pathname === item.to \|\| pathname.startsWith\(`\$\{item.to\}\/`\)\}/g)).toHaveLength(3);
});

test("侧栏挂在布局层，并覆盖画布编辑器路由", () => {
    const layout = read("layouts/user-layout.tsx");
    expect(layout).toContain("AppSidebar");
    // 路由正则必须包含 /canvas/<id>，否则编辑器里侧栏又会被摘掉。
    const route = layout.match(/const SIDEBAR_ROUTE = (\/.*\/);/)?.[1];
    expect(route).toBeTruthy();
    const pattern = new RegExp(route!.slice(1, -1));
    expect(pattern.test("/")).toBe(true);
    expect(pattern.test("/canvas")).toBe(true);
    expect(pattern.test("/canvas/abc123")).toBe(true);
    expect(pattern.test("/assets")).toBe(true);
    // 工作台子页保留主侧栏；配置页仍保留原顶栏布局。
    expect(pattern.test("/image")).toBe(true);
    expect(pattern.test("/video")).toBe(true);
    expect(pattern.test("/prompts")).toBe(true);
    expect(pattern.test("/config")).toBe(false);
});

test("音工坊新增对口型视频且保留数字人入口，共用侧栏无重复顶栏", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    expect(sidebar).toContain('to: "/voice-workshop/digital-human"');
    expect(sidebar).toContain('to: "/voice-workshop/lip-sync"');
    expect(sidebar).toContain('labelKey: "navigation.lipSync"');
    expect(read("router.tsx")).toContain('{ path: "/voice-workshop/lip-sync", element: <LipSyncPage /> }');
    expect(read("components/layout/app-top-nav.tsx")).toContain('pathname === "/voice-workshop/lip-sync"');
    const route = read("layouts/user-layout.tsx").match(/const SIDEBAR_ROUTE = (\/.*\/);/)![1];
    expect(new RegExp(route.slice(1, -1)).test("/voice-workshop/lip-sync")).toBe(true);
});

test("音工坊新增音色设计双模式页面且保留既有入口", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    for (const route of ["voice-design", "digital-human", "lip-sync"]) expect(sidebar).toContain(`to: "/voice-workshop/${route}"`);
    expect(sidebar).toContain('labelKey: "navigation.voiceDesign"');
    expect(read("router.tsx")).toContain('{ path: "/voice-workshop/voice-design", element: <VoiceDesignPage /> }');
    expect(read("components/layout/app-top-nav.tsx")).toContain('pathname === "/voice-workshop/voice-design"');
    const page = read("pages/voice-design/index.tsx");
    for (const contract of ['aria-label="音色功能"', 'aria-label="参考音频区域"', 'kinds={["audio"]}', '<MediaDeleteDialog', 'beforeDelete=', 'runVoiceGeneration(log, true)', 'onDrop={drop}', 'guard.current.invalidate()', '确认停止', '不自动下载']) expect(page).toContain(contract);
    expect(page).not.toContain("generateCanvasAudio");
    expect(page).not.toContain("abortOnDisconnect");
});

test("音色页在裁切型布局内自持满高滚动，不能只靠非flex父级的flex-1", () => {
    const page = read("pages/voice-design/index.tsx");
    const main = page.match(/<main\b[^>]*data-voice-studio[^>]*>/)?.[0] || "";
    const classes = main.match(/className="([^"]+)"/)?.[1].split(/\s+/) || [];
    expect(classes).toContain("app-fixed-layout");
    expect(page).toContain("data-fixed-title");
    expect(page).toContain("data-scroll-body");
    const css = read("styles/globals.css");
    expect(css).toMatch(/\.app-fixed-layout\s*\{[^}]*height: 100%;[^}]*min-height: 0;[^}]*overflow: hidden;/);
    expect(css).toMatch(/\.app-scroll-body\s*\{[^}]*min-height: 0;[^}]*overflow: auto;/);
    expect(classes).not.toContain("h-screen");
    expect(classes).not.toContain("h-dvh");
    // 保留全部表单和历史；不能靠隐藏底部控件解决溢出。
    for (const label of ["输出语言", "随机种子", "高级采样参数", "生成语音", 'aria-label="音色生成历史"']) expect(page).toContain(label);
});

test("歌曲创作新增子菜单、右侧完整参数和后台续查，保留旧音工坊入口", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    for (const route of ["song-creation", "voice-design", "digital-human", "lip-sync"]) expect(sidebar).toContain(`to: "/voice-workshop/${route}"`);
    expect(read("router.tsx")).toContain('{ path: "/voice-workshop/song-creation", element: <SongCreationPage /> }');
    expect(read("components/layout/app-top-nav.tsx")).toContain('pathname === "/voice-workshop/song-creation"');
    const page = read("pages/song-creation/index.tsx");
    for (const token of ["max_duration", "cfg_scale", "top_k", "steps", '"cfg"', "sampler_name", "scheduler", "denoise", "tile_size", "overlap", "quality", "song-lyrics", "song-caption", "song-seed", "runSongGeneration(log, true)", "<MediaDeleteDialog", "guardSongDeletion", 'aria-label="歌曲创作历史"']) expect(page).toContain(token);
    expect(page).toMatch(/<main[^>]+app-fixed-layout[^>]+data-song-studio/);
    expect(page).toMatch(/<header[^>]+data-fixed-title>[\s\S]*data-execute-action[\s\S]*<\/header>/);
    expect(page).toContain("app-studio-columns");
    expect(page).toContain("data-scroll-body");
    expect(page).not.toContain("generateCanvasAudio");
    expect(page).not.toContain("requestLocalAudioGeneration");
    expect(read("i18n/locales/zh-CN.ts")).toContain('songCreation: "歌曲创作"');
});

test("本地模式工作台保留生图和视频子入口", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    expect(sidebar).not.toContain("LOCAL_ONLY");
    expect(sidebar).toMatch(/const TOOL_ITEMS: SidebarItem\[\] = workbenchTools/);
    expect(sidebar).toContain("TOOL_ITEMS.map((item) => (");
    expect(sidebar).toContain('aria-controls="workbench-submenu"');
    expect(sidebar).toContain('id="workbench-submenu"');
    expect(sidebar).toContain("hidden={!workbenchOpen}");
    expect(sidebar).toContain("aria-expanded={workbenchOpen}");
    expect(sidebar).toContain("if (routeGroup) setOpenGroup(routeGroup)");
    expect(workbenchTools.map((tool) => tool.slug)).toEqual(["image", "video"]);
});

test("侧栏子菜单仅一个展开，重复点击收起，路由恢复到对应组", () => {
    const groups: SidebarGroup[] = ["voice-workshop", "image-workshop", "workbench"];
    for (const current of [null, ...groups]) {
        for (const next of groups) expect(toggleSidebarGroup(current, next)).toBe(current === next ? null : next);
    }
    for (const [route, group] of [["/image", "workbench"], ["/video/detail", "workbench"], ["/image-workshop/anime-to-real", "image-workshop"], ["/voice-workshop/voice-design", "voice-workshop"], ["/voice-workshop", "voice-workshop"]]) {
        expect(sidebarGroupForPath(route)).toBe(group);
    }
    for (const route of ["/", "/assets", "/voice-workshop-other", "/image-workshop-other", "/image-other"]) expect(sidebarGroupForPath(route)).toBeNull();
    const sidebar = read("components/layout/app-sidebar.tsx");
    expect(sidebar).toContain("useState<SidebarGroup | null>(() => sidebarGroupForPath(pathname))");
    expect(sidebar).toContain("setOpenGroup((current) => toggleSidebarGroup(current, group))");
    expect(sidebar).not.toMatch(/set(?:Workbench|VoiceWorkshop|ImageWorkshop)Open/);
    for (const group of groups) expect(sidebar).toContain(`onClick={() => toggleGroup("${group}")}`);
});

test("工作台仅匹配生图视频，提示词库独立且不误匹配同名前缀", () => {
    for (const route of ["/image", "/video", "/image/detail"]) expect(isWorkbenchPath(route)).toBe(true);
    for (const route of ["/", "/canvas", "/config", "/prompts", "/prompts/detail", "/image-other", "/videography", "/prompts-library"]) expect(isWorkbenchPath(route)).toBe(false);
});

test("提示词库在我的资产正上方且不是工作台子菜单", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    const primary = sidebar.match(/const PRIMARY_ITEMS:[\s\S]*?\];/)?.[0] || "";
    expect(primary).toMatch(/to: "\/prompts"[^\n]+\n\s*\{ to: "\/assets"/);
    expect(primary.match(/to: "\/prompts"/g)).toHaveLength(1);
    expect(workbenchTools.some((tool) => tool.slug === "prompts")).toBe(false);
});

test("工作台子页顶栏用面包屑避免重复导航，保留设置等操作", () => {
    const topNav = read("components/layout/app-top-nav.tsx");
    expect(topNav).toContain("const workbenchPage = isWorkbenchPath(pathname)");
    expect(topNav).toContain("{workbenchPage || promptsPage ? (");
    expect(topNav).toContain('t("navigation.workbench")');
    expect(topNav).toContain("<UserStatusActions />");
});

test("顶栏和移动菜单不再按本地模式隐藏三个独立功能入口", () => {
    const topNav = read("components/layout/app-top-nav.tsx");
    const mobile = read("components/layout/mobile-nav-drawer.tsx");
    for (const source of [topNav, mobile]) {
        expect(source).toContain("navigationTools.map((tool) =>");
        expect(source).not.toMatch(/LOCAL_ONLY\s*\?\s*navigationTools\.filter/);
    }
    // 只恢复功能入口，不取消云端 Agent 等既有模式限制。
    expect(topNav).toContain("!LOCAL_ONLY ? (");
});

for (const [route, component] of [["image", "ImagePage"], ["video", "VideoPage"], ["prompts", "PromptsPage"]]) {
    test(`本地模式可直接进入 /${route}，不能只恢复链接却返回 404`, () => {
        const router = read("router.tsx");
        expect(router).toContain(`{ path: "/${route}", element: <${component} /> }`);
        expect(router).not.toContain("LOCAL_ONLY");
        expect(router).toContain('{ path: "*", element: <NotFound /> }');
    });
}

test("侧栏底部固定显示剩余操作且移除打赏加群入口", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    expect(sidebar).toContain("const showFooterActions = true;");
    expect(sidebar).toContain("<UserStatusActions showConfig showDonation={false} />");
});
test("画布按指定范围移除冗余控件，保留缩放、Agent和顶部菜单", () => {
    const topBar = read("components/canvas/canvas-top-bar.tsx");
    expect(topBar).not.toContain("CompactAgentStatus");
    expect(topBar).not.toContain("compactAgentStatus");
    expect(topBar).toContain('<UserStatusActions variant="canvas" showDonation={false}');
    expect(topBar).toContain("onClick={onToggleAgent}");
    expect(topBar).toContain("data-canvas-agent-keep-open");
    expect(topBar).toContain('aria-label={t("canvas.openMenu")}');
    const project = read("pages/canvas/project.tsx");
    expect(project).not.toContain("<CanvasToolbar");
    expect(project).toContain("<CanvasZoomControls");
    expect(project).toContain("<CanvasNodeHoverToolbar");
    expect(project).toContain("<CanvasSelectionToolbar");
    expect(project).toContain("<CanvasNodeContextMenu");
    const panel = read("components/canvas/canvas-side-panel.tsx");
    expect(panel).not.toContain('t("canvas.styleRecipes.tab")');
    expect(panel).not.toContain("<CanvasStyleRecipesTab");
    expect(panel).toContain('t("canvas.sidePanel.workflow")');
    expect(panel).toContain('t("canvas.sidePanel.workflowApp")');
});

for (const localOnly of [true, false]) {
    test(`释放 GPU 入口在${localOnly ? "本地" : "完整"}模式都可见`, () => {
        const source = read("components/canvas/canvas-top-bar.tsx");
        const ast = ts.createSourceFile("canvas-top-bar.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        let count = 0;
        function visit(node: ts.Node) {
            if (ts.isConditionalExpression(node)) {
                const condition = node.condition.getText(ast);
                if (condition === "LOCAL_ONLY" || condition === "!LOCAL_ONLY") {
                    visit((condition === "LOCAL_ONLY" ? localOnly : !localOnly) ? node.whenTrue : node.whenFalse);
                    return;
                }
            }
            if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "CanvasSystemStatus") count += 1;
            ts.forEachChild(node, visit);
        }
        visit(ast);
        expect(count).toBe(1);
    });
}

test("释放 GPU 使用显式文字入口，保留原清理、状态和重启确认", () => {
    const source = read("components/canvas/canvas-system-status.tsx");
    expect(source).toContain('aria-label="释放 GPU / 系统资源"');
    expect(source).toContain("<span>释放 GPU</span>");
    expect(source).toContain("onClick={() => setOpen(true)}");
    expect(source).toContain('fetch(`${gatewayRoot}/api/system/free-memory`, { method: "POST" })');
    expect(source).toContain("onClick={() => void freeMemory()}");
    expect(source).toContain("disabled={!stats?.comfy.reachable || restarting}");
    expect(source).toContain("loading={freeing}");
    expect(source).toContain("清理显存内存");
    expect(source).toContain("freeResult.freedVramMb");
    expect(source).toContain("{freeError}");
    expect(source).toContain("onClick={() => setConfirming(true)}");
    expect(source).toContain("当前任务会中断，是否继续？");
});

test("仅画布编辑器隐藏机器人悬浮入口，保留对话组件及其他页面", () => {
    const layout = read("layouts/user-layout.tsx");
    const route = layout.match(/const isCanvasEditor = (\/.*\/).test\(pathname\)/)?.[1];
    expect(route).toBeTruthy();
    const pattern = new RegExp(route!.slice(1, -1));
    for (const name of ["/canvas/abc", "/canvas/abc/"]) expect(pattern.test(name)).toBe(true);
    for (const name of ["/", "/canvas", "/image", "/video", "/drama/abc", "/canvas-other/abc"]) expect(pattern.test(name)).toBe(false);
    expect(layout).toContain("<AgentPet showLauncher={!isCanvasEditor} />");
    const pet = read("components/agent/agent-pet.tsx");
    expect(pet).toContain("showLauncher = true");
    expect(pet).toContain("{showLauncher ? <motion.button");
    expect(pet).toContain("{showLauncher && agentFocus ? (");
    expect(pet).toContain("<AgentCloudChat />");
    expect(pet).toContain('display: panelOpen ? "flex" : "none"');
});

test("首页不再自带侧栏，只渲染内容面板", () => {
    const home = read("pages/home/index.tsx");
    expect(home).not.toContain("<aside");
    expect(home).not.toContain("PanelLeftClose");
    expect(home).not.toContain("UserStatusActions");
    // 三个面板仍在：首页对话、内嵌画布库、内嵌资产页。
    expect(home).toContain("HomePanel");
    expect(home).toContain("<CanvasPage embedded />");
    expect(home).toContain("<AssetsPage embedded />");
});

test("画布编辑器也算「我的画布」，高亮不能丢", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    expect(sidebar).toContain("pathname.startsWith(\"/canvas\")");
    expect(sidebar).toContain("pathname.startsWith(\"/assets\")");
    // 首页的三个面板靠 ?section= 区分，高亮要一起看。
    expect(sidebar).toContain("get(\"section\")");
    // 已在当前项时点一下也要能回列表（画布里点「我的画布」应退出编辑器）。
    expect(sidebar).toContain("event.preventDefault()");
});

test("从其它菜单返回画布时使用经过校验的最后画布地址", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    expect(sidebar).toContain("useCanvasStore((state) =>");
    expect(sidebar).toContain("resolveCanvasMenuPath({");
    expect(sidebar).toContain('canvasActive: active === "/canvas"');
    expect(sidebar).toContain("hydrated: state.hydrated");
    expect(sidebar).toContain("lastId: readLastCanvas()");
    expect(sidebar).toContain("projectIds: state.projects.map((project) => project.id)");
    expect(sidebar).toContain('destination={item.to === "/canvas" ? canvasDestination :');
    expect(sidebar).toContain('item.to === "/drama" ? dramaDestination :');
    expect(sidebar).toContain('item.to === "/truman" ? trumanDestination :');
    expect(sidebar).toContain("to={destination}");
    expect(sidebar).toContain("navigate(destination)");
});

test("顶栏和移动菜单使用相同的画布恢复目标", () => {
    const topNav = read("components/layout/app-top-nav.tsx");
    const mobile = read("components/layout/mobile-nav-drawer.tsx");
    expect(topNav).toContain("useCanvasStore((state) => resolveCanvasMenuPath({");
    expect(topNav).toContain("lastId: readLastCanvas()");
    expect(topNav).toContain("hydrated: state.hydrated");
    expect(topNav).toContain('get("section") === "canvas"');
    expect(topNav).toContain("canvasDestination={canvasDestination}");
    for (const source of [topNav, mobile]) {
        expect(source).toContain('to={tool.slug === "canvas" ? canvasDestination : `/${tool.slug}`}');
    }
});
