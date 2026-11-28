import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";

import {
    LAST_TRUMAN_SCENE_KEY,
    forgetLastTrumanScene,
    readLastTrumanScene,
    rememberLastTrumanScene,
    resolveTrumanMenuPath,
} from "../src/lib/truman/last-scene";

const page = fs.readFileSync(new URL("../src/pages/truman/index.tsx", import.meta.url), "utf8");
const localStore = new Map<string, string>();
let originalWindow: PropertyDescriptor | undefined;

beforeEach(() => {
    originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    localStore.clear();
    Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
            localStorage: {
                getItem: (key: string) => localStore.get(key) ?? null,
                setItem: (key: string, value: string) => localStore.set(key, value),
                removeItem: (key: string) => localStore.delete(key),
            },
        },
    });
});

afterEach(() => {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
});

test("最后打开的场景独立保存，并随打开顺序更新", () => {
    expect(readLastTrumanScene()).toBe("");
    rememberLastTrumanScene("scene-a");
    expect(localStore.get(LAST_TRUMAN_SCENE_KEY)).toBe("scene-a");
    expect(readLastTrumanScene()).toBe("scene-a");
    rememberLastTrumanScene("scene-b");
    expect(readLastTrumanScene()).toBe("scene-b");
    expect(localStore.size).toBe(1);
});

test("空白 id 不覆盖记录，首尾空格归一化", () => {
    rememberLastTrumanScene(" scene-a ");
    rememberLastTrumanScene("");
    rememberLastTrumanScene("   ");
    expect(readLastTrumanScene()).toBe("scene-a");
});

test("清除记录后菜单回到列表", () => {
    rememberLastTrumanScene("scene-a");
    forgetLastTrumanScene();
    expect(readLastTrumanScene()).toBe("");
    expect(resolveTrumanMenuPath({ trumanActive: false, hydrated: true, lastId: readLastTrumanScene(), sceneIds: ["scene-a"] })).toBe("/truman");
});

test("从其它菜单返回最后实际打开的场景，而非列表第一项", () => {
    rememberLastTrumanScene("scene-a");
    const menuPath = () => resolveTrumanMenuPath({ trumanActive: false, hydrated: true, lastId: readLastTrumanScene(), sceneIds: ["scene-b", "scene-a"] });
    expect(menuPath()).toBe("/truman?scene=scene-a");
    rememberLastTrumanScene("scene-b");
    expect(menuPath()).toBe("/truman?scene=scene-b");
});

test("已在白模预演区域时，点击同一菜单仍返回列表", () => {
    for (const hydrated of [true, false]) {
        expect(resolveTrumanMenuPath({ trumanActive: true, hydrated, lastId: "scene-a", sceneIds: ["scene-a"] })).toBe("/truman");
    }
});

test("hydration 前不恢复也不清空记录，完成后才校验场景", () => {
    rememberLastTrumanScene("scene-a");
    for (const sceneIds of [[], ["scene-a"]]) {
        expect(resolveTrumanMenuPath({ trumanActive: false, hydrated: false, lastId: readLastTrumanScene(), sceneIds })).toBe("/truman");
        expect(readLastTrumanScene()).toBe("scene-a");
    }
    expect(resolveTrumanMenuPath({ trumanActive: false, hydrated: true, lastId: readLastTrumanScene(), sceneIds: ["scene-a"] })).toBe("/truman?scene=scene-a");
});

test("记录为空、场景被删除或场景库为空均回列表，不猜测其它场景", () => {
    for (const [lastId, sceneIds] of [["", ["scene-a"]], ["   ", ["scene-a"]], ["gone", ["scene-a"]], ["scene-a", []]] as [string, string[]][]) {
        expect(resolveTrumanMenuPath({ trumanActive: false, hydrated: true, lastId, sceneIds })).toBe("/truman");
    }
});

test("场景 id 编码为单个 query 值并可正确还原", () => {
    const id = "场景/a?b#c&x=1+2%";
    const destination = resolveTrumanMenuPath({ trumanActive: false, hydrated: true, lastId: id, sceneIds: [id] });
    expect(destination).toBe(`/truman?scene=${encodeURIComponent(id)}`);
    const query = new URLSearchParams(destination.slice(destination.indexOf("?")));
    expect(query.get("scene")).toBe(id);
    expect([...query.keys()]).toEqual(["scene"]);
});

test("菜单解析只使用显式参数，不读写存储", () => {
    rememberLastTrumanScene("stored-scene");
    expect(resolveTrumanMenuPath({ trumanActive: false, hydrated: true, lastId: "scene-a", sceneIds: ["scene-a"] })).toBe("/truman?scene=scene-a");
    expect(resolveTrumanMenuPath({ trumanActive: false, hydrated: true, lastId: "gone", sceneIds: [] })).toBe("/truman");
    expect(readLastTrumanScene()).toBe("stored-scene");
});

test("没有 window 时读取为空且写入、清理不会抛错", () => {
    Reflect.deleteProperty(globalThis, "window");
    expect(readLastTrumanScene()).toBe("");
    expect(() => rememberLastTrumanScene("scene-a")).not.toThrow();
    expect(() => forgetLastTrumanScene()).not.toThrow();
});

test("存储访问或方法抛错时仍可安全使用菜单", () => {
    const denied = () => { throw new Error("denied"); };
    for (const value of [{ get localStorage() { return denied(); } }, { localStorage: { getItem: denied, setItem: denied, removeItem: denied } }]) {
        Object.defineProperty(globalThis, "window", { configurable: true, value });
        expect(readLastTrumanScene()).toBe("");
        expect(() => rememberLastTrumanScene("scene-a")).not.toThrow();
        expect(() => forgetLastTrumanScene()).not.toThrow();
        expect(resolveTrumanMenuPath({ trumanActive: false, hydrated: true, lastId: readLastTrumanScene(), sceneIds: ["scene-a"] })).toBe("/truman");
    }
});

test("页面以 URL query 为唯一场景来源，裸 /truman 不自动恢复", () => {
    expect(page).toContain('const [searchParams] = useSearchParams();');
    expect(page).toContain('const openSceneId = searchParams.get("scene") || "";');
    expect(page).not.toMatch(/\[openSceneId,\s*setOpenSceneId\]/);
    expect(page).not.toContain("resolveTrumanMenuPath");
    expect(page).not.toContain("setOpenSceneId");
});

test("页面等待 hydration 并确认场景存在后才记住，缺失 query 替换回列表", () => {
    expect(page).toContain("const sceneExists = scenes.some((scene) => scene.id === openSceneId);");
    const effect = page.match(/useEffect\(\(\) => \{([\s\S]*?)\}, \[hydrated, navigate, openSceneId, sceneExists\]\);/)?.[1];
    expect(effect).toBeDefined();
    expect(effect).toMatch(/if \(!hydrated \|\| !openSceneId\) return;\s*if \(!sceneExists\) \{/);
    expect(effect).toContain("if (readLastTrumanScene() === openSceneId) forgetLastTrumanScene();");
    expect(effect).toMatch(/navigate\("\/truman", \{ replace: true \}\);\s*return;\s*\}\s*rememberLastTrumanScene\(openSceneId\);/);
    expect(page.match(/rememberLastTrumanScene\(/g)).toHaveLength(1);
});

test("query 恢复时先显示加载中，仅为有效场景挂载编辑器，返回按钮明确回列表", () => {
    const loading = page.indexOf("if (openSceneId && !hydrated) return");
    const editor = page.indexOf("if (openSceneId && sceneExists) return");
    expect(loading).toBeGreaterThan(-1);
    expect(editor).toBeGreaterThan(loading);
    expect(page).toContain('<TrumanSceneEditor key={openSceneId} sceneId={openSceneId} onBack={() => navigate("/truman")} />');
});

test("生成、空白新建、打开与复制均进入编码后的场景 query", () => {
    expect(page).toContain('const openScene = (id: string) => navigate(`/truman?scene=${encodeURIComponent(id)}`);');
    expect(page).toMatch(/const id = createScene\(\{ prompt: text, aspect, duration \}\);\s*setPrompt\(""\);\s*openScene\(id\);/);
    expect(page).toContain('onClick={() => openScene(createEmptyScene(t("truman.blankScene")))}');
    expect(page).toContain("onOpen={() => openScene(scene.id)}");
    expect(page).toMatch(/const id = duplicateScene\(scene.id\);\s*if \(id\) openScene\(id\);/);
});
