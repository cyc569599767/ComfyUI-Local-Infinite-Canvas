import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { dramaNavigationKey, forgetLastDrama, isDramaNotFound, normalizeDramaSearch, readDramaProjectPath, readDramaTab, rememberLastDrama, resolveDramaMenuPath, resolveDramaSelection } from "../src/lib/drama/navigation";

const storage = new Map<string, string>();
let previous: PropertyDescriptor | undefined;
const baseUrl = "http://127.0.0.1:23111/v1";
const menu = (dramaActive = false, gateway = baseUrl) => resolveDramaMenuPath({ dramaActive, baseUrl: gateway });
const read = (file: string) => fs.readFileSync(path.resolve(import.meta.dir, "../src", file), "utf8");
beforeEach(() => {
    storage.clear();
    previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
        getItem: (key: string) => storage.get(key) || null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
    } } });
});
afterEach(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
});

test("首次进入列表；从其它菜单返回原项目和标签", () => {
    expect(menu()).toBe("/drama");
    rememberLastDrama(baseUrl, "a", "tab=h3&h3Chapter=c2");
    expect(menu()).toBe("/drama/a?tab=h3&h3Chapter=c2");
    expect(menu(true)).toBe("/drama");
});
test("最后项目更新，每个项目的章节位置独立保留", () => {
    rememberLastDrama(baseUrl, "a", "tab=novel&novelChapter=a2");
    rememberLastDrama(baseUrl, "b", "tab=storyboard&storyboardChapter=b3");
    expect(menu()).toBe("/drama/b?tab=storyboard&storyboardChapter=b3");
    expect(readDramaProjectPath(baseUrl, "a")).toBe("/drama/a?tab=novel&novelChapter=a2");
});
test("章节筛选和素材分类随标签切换保留，不保存任意参数", () => {
    expect(normalizeDramaSearch("tab=assets&novelChapter=n2&h3Chapter=h2&storyboardChapter=all&assetKind=scenes&apiKey=secret&url=https://invalid.test"))
        .toBe("tab=assets&novelChapter=n2&h3Chapter=h2&storyboardChapter=all&assetKind=scenes");
    expect(normalizeDramaSearch("tab=unknown&assetKind=bad")).toBe("tab=novel");
    expect(readDramaTab("agent")).toBe("agent");
    expect(readDramaTab(null)).toBe("novel");
});
test("网关隔离且存储键不含凭据查询和片段", () => {
    rememberLastDrama(baseUrl, "a", "tab=film");
    expect(menu(false, "http://127.0.0.1:24111/v1")).toBe("/drama");
    expect(menu(false, "http://127.0.0.1:23111/")).toBe("/drama/a?tab=film");
    expect(dramaNavigationKey("http://user:secret@127.0.0.1:23111/v1?token=x#hash")).toBe(dramaNavigationKey(baseUrl));
    expect(dramaNavigationKey("javascript:alert(1)")).toBe("");
});
test("删除其它项目不清当前记录，删除当前项目回列表", () => {
    rememberLastDrama(baseUrl, "a", "tab=agent");
    rememberLastDrama(baseUrl, "b", "tab=film");
    forgetLastDrama(baseUrl, "a");
    expect(menu()).toBe("/drama/b?tab=film");
    forgetLastDrama(baseUrl, "b");
    expect(menu()).toBe("/drama");
    expect(readDramaProjectPath(baseUrl, "b")).toBe("/drama/b?tab=novel");
});
test("非法保存数据及特殊ID不能变成外站跳转", () => {
    rememberLastDrama(baseUrl, "a?x#1", "tab=agent");
    expect(menu()).toBe("/drama/a%3Fx%231?tab=agent");
    storage.set(dramaNavigationKey(baseUrl, "a?x#1"), "https://evil.test?token=secret");
    expect(menu()).toBe("/drama/a%3Fx%231?tab=novel");
});
test("章节删除时回退当前项目有效项，不串项目章节", () => {
    expect(resolveDramaSelection("a2", ["a1", "a2"], "a1")).toBe("a2");
    expect(resolveDramaSelection("a2", ["b1"], "b1")).toBe("b1");
    expect(resolveDramaSelection("gone", ["all", "b1"], "all")).toBe("all");
    expect(resolveDramaSelection(null, [], "")).toBe("");
});
test("只对明确项目不存在回退，不把断网/超时/其它404误当删除", () => {
    expect(isDramaNotFound({ code: "drama_not_found" })).toBe(true);
    for (const error of [new Error("offline"), { code: "generation_timeout" }, { status: 404 }, null]) expect(isDramaNotFound(error)).toBe(false);
});
test("隐私/配额存储异常不影响导航使用", () => {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { get localStorage() { throw new Error("denied"); } } });
    expect(() => rememberLastDrama(baseUrl, "a", "tab=agent")).not.toThrow();
    expect(() => forgetLastDrama(baseUrl, "a")).not.toThrow();
    expect(menu()).toBe("/drama");
});
test("漫剧详情用URL作为标签唯一来源，加载成功才记录，404返回列表", () => {
    const source = read("pages/drama/project.tsx");
    expect(source).toContain('readDramaTab(searchParams.get("tab"))');
    expect(source).not.toContain("useState<TabKey>");
    expect(source).toContain('params.set("tab", next)');
    expect(source).toContain("project?.id === id && !drama.loading && !drama.notFound");
    expect(source).toContain("rememberLastDrama(drama.effectiveConfig.baseUrl, id, navigationSearch)");
    expect(source).toContain('navigate("/drama", { replace: true })');
    expect(source).toContain("key={dramaNavigationKey(config.baseUrl, id)}");
    const list = read("pages/drama/index.tsx");
    expect(list).toContain("forgetLastDrama(config.baseUrl, id)");
    expect(list.match(/readDramaProjectPath\(config.baseUrl, item.id\)/g)?.length).toBe(3);
    expect(read("lib/drama/use-drama-project.ts")).toContain("setNotFound(isDramaNotFound(cause))");
});
test("三种章节选择和素材分类使用可恢复query，首页不自动跳转", () => {
    for (const [file, key] of [["novel", "novelChapter"], ["h3", "h3Chapter"], ["storyboard", "storyboardChapter"], ["assets", "assetKind"]]) {
        expect(read(`components/drama/drama-${file}-tab.tsx`)).toContain(`useDramaSelection("${key}"`);
    }
    expect(read("components/layout/app-sidebar.tsx")).toContain("resolveDramaMenuPath({ dramaActive:");
    expect(read("pages/home/index.tsx")).not.toContain("resolveDramaMenuPath");
});
