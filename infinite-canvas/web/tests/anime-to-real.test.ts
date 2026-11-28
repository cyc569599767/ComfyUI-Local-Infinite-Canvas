import { test, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ANIME_TO_REAL_LOCAL6_WORKFLOW, ANIME_TO_REAL_SIGMAS, ANIME_TO_REAL_WORKFLOW, ANIME_TO_REAL_PROMPT, ANIME_TO_REAL_NEGATIVE_PROMPT, animeToRealPromptDefaults, animeToRealConfig, isAnimeToRealModel } from "../src/lib/anime-to-real";
import type { AiConfig } from "../src/stores/use-config-store";
const read = (name: string) => fs.readFileSync(path.resolve(import.meta.dir, "../src", name), "utf8");

test("通用正负提示词不绑定特定人物或四视图，并保留参考特征", () => {
    for (const text of ["年龄", "脸部特征", "神态", "发型", "服装", "视图数量及排布", "不美化年轻化"]) expect(ANIME_TO_REAL_PROMPT).toContain(text);
    for (const text of ["顾长老", "灰袍", "七十岁", "四视图", "纯白背景"]) expect(ANIME_TO_REAL_PROMPT).not.toContain(text);
    expect(ANIME_TO_REAL_NEGATIVE_PROMPT).toContain("altered age");
    expect(ANIME_TO_REAL_NEGATIVE_PROMPT).toContain("inconsistent identity across views");
    expect(ANIME_TO_REAL_NEGATIVE_PROMPT).not.toMatch(/young face|beard/);
});

test("新草稿和显式恢复同时设置正负提示词，不更改采样参数或输入对象", () => {
    const params = { seed: 42, steps: 6, cfg: 1, realismStrength: 0.7, negativePrompt: "custom" };
    const defaults = animeToRealPromptDefaults(params);
    expect(defaults.prompt).toBe(ANIME_TO_REAL_PROMPT);
    expect(defaults.params).toEqual({ ...params, negativePrompt: ANIME_TO_REAL_NEGATIVE_PROMPT });
    expect(params.negativePrompt).toBe("custom");
    expect(animeToRealPromptDefaults().params.negativePrompt).toBe(ANIME_TO_REAL_NEGATIVE_PROMPT);
});

test("两版请求使用草稿默认值，历史缺失或用户清空负向时不强行补写", () => {
    for (const model of [ANIME_TO_REAL_WORKFLOW, ANIME_TO_REAL_LOCAL6_WORKFLOW]) {
        const build = (params?: Record<string, unknown>) => animeToRealConfig({} as AiConfig, "http://localhost:8190/v1", { model, size: "auto", count: "1", params });
        expect(build(animeToRealPromptDefaults().params).params?.negativePrompt).toBe(ANIME_TO_REAL_NEGATIVE_PROMPT);
        expect(build({ negativePrompt: "old negative" }).params?.negativePrompt).toBe("old negative");
        expect(build({ negativePrompt: "" }).params?.negativePrompt).toBe("");
        expect(build().params?.negativePrompt).toBeUndefined();
    }
});

test("默认值仅用于初始化、新建和显式恢复，上传不重写用户或历史提示词", () => {
    const source = read("pages/image/index.tsx");
    expect(source).toContain("params: animeToRealPromptDefaults({ steps: 6, cfg: 1, realismStrength: 1 }).params");
    expect(source).toContain('useState(animeMode ? ANIME_TO_REAL_PROMPT : "")');
    const reset = source.slice(source.indexOf("const restoreAnimePrompts ="), source.indexOf("const deleteSelectedLogs ="));
    expect(reset).toContain("setPrompt(ANIME_TO_REAL_PROMPT)");
    expect(reset).toContain("animeToRealPromptDefaults(settings.params).params");
    expect(reset).toContain("if (animeMode) restoreAnimePrompts()");
    const upload = source.slice(source.indexOf("const addReferences ="), source.indexOf("const generate ="));
    expect(upload).not.toContain("setPrompt");
    expect(upload).not.toContain("setAnimeSettings");
    expect(source).toContain("setPrompt(restoredLog.prompt)");
    expect(source).toContain("setPrompt(log.prompt)");
    expect(source).toContain("disabled={running} onClick={restoreAnimePrompts}");
    expect(source).toContain("animeWorkshop.customPromptHint");
});

test("动漫转真人强制本地隔离配置，不沿用云端和其他工作流参数", () => {
    const base = {
        model: "cloud",
        imageModel: "cloud",
        channels: [{ id: "cloud" }],
        models: ["cloud"],
        systemPrompt: "system",
        apiKey: "secret",
        baseUrl: "https://example.com",
        imageMode: "outpaint",
        outpaint: {},
        layout: {},
        params: { denoise: 0.2 },
    } as unknown as AiConfig;
    const config = animeToRealConfig(base, "http://127.0.0.1:8190/v1", { size: "auto", count: "1" });
    expect(config.model).toBe(ANIME_TO_REAL_WORKFLOW);
    expect(config.channels).toEqual([]);
    expect(config.baseUrl).toBe("http://127.0.0.1:8190/v1");
    expect(config.params).toEqual({ steps: 8, cfg: 1, fixedSize: false });
    expect(config.systemPrompt).toBe("");
    expect(config.outpaint).toBeUndefined();
    expect(config.layout).toBeUndefined();
    expect(base.model).toBe("cloud");
});
test("尺寸明确切换latent分支，固定种子0与用户采样设置保留", () => {
    const config = animeToRealConfig({} as AiConfig, "http://localhost:8190/v1", { size: "864x1152", count: "2", params: { seed: 0, steps: 12, cfg: 2, negativePrompt: "blur" } });
    expect(config.params).toEqual({ fixedSize: true, seed: 0, steps: 12, cfg: 2, negativePrompt: "blur" });
    expect(ANIME_TO_REAL_PROMPT).toContain("动漫转真人");
});
test("历史按工作流独立展示，不匹配其他Qwen入口", () => {
    expect(isAnimeToRealModel(`local-gateway::${ANIME_TO_REAL_WORKFLOW}`)).toBe(true);
    expect(isAnimeToRealModel(ANIME_TO_REAL_WORKFLOW)).toBe(true);
    expect(isAnimeToRealModel("creation-image-qwen21-edit")).toBe(false);
    const source = read("pages/image/index.tsx");
    expect(source).toContain("logs: allLogs");
    expect(source).toContain("isAnimeToRealModel(log.model) === animeMode");
    expect(source).toContain("params: log.config?.params");
    expect(source).toContain("setAnimeSettings({ size: restoredLog.config.size");
});
test("复用后台任务，ID先落盘且恢复分支只查询，入资产与GC沿用原日志", () => {
    const source = read("pages/image/index.tsx");
    const runner = source.slice(source.indexOf("export function runAsyncImageGeneration"), source.indexOf("export async function stopImageGeneration"));
    expect(runner.indexOf("await imageGenerationLogs.update(log.id, { results })")).toBeLessThan(runner.indexOf("await requestEdit("));
    expect(runner).toMatch(/if \(!resume\) \{\s*const options = \{\s*task,\s*submitOnly: true/);
    expect(runner).toContain("waitForImageTask(task");
    expect(runner).toContain("archiveGenerationOutput");
    expect(runner).toContain('"anime-to-real" : "image-page"');
    expect(source).toContain('storeName: "image_generation_logs"');
    expect(source).toContain("multiple={!animeMode}");
    expect(source).toContain("contain={animeMode}");
    expect(source).toContain('contain ? "!h-auto !w-full object-contain" : "aspect-square object-cover"');
    expect(source).toContain("if (animeMode || !imageCommand");
    expect(read("services/api/image.ts")).toContain('formData.set("negative", options.negative)');
});
test("本地六步配置锁定采样契约，并保留原版和显式强度", () => {
    const config = animeToRealConfig({} as AiConfig, "http://localhost:8190/v1", { model: ANIME_TO_REAL_LOCAL6_WORKFLOW, size: "512x704", count: "1", params: { steps: 50, cfg: 9, sigmas: "bad", seed: 0, realismStrength: 0.7 } });
    expect(config.model).toBe(ANIME_TO_REAL_LOCAL6_WORKFLOW);
    expect(config.params).toMatchObject({ steps: 6, cfg: 1, sigmas: ANIME_TO_REAL_SIGMAS, seed: 0, realismStrength: 0.7, fixedSize: true });
    expect(isAnimeToRealModel(ANIME_TO_REAL_LOCAL6_WORKFLOW)).toBe(true);
    expect(isAnimeToRealModel(`${ANIME_TO_REAL_LOCAL6_WORKFLOW}-copy`)).toBe(false);
    expect(() => animeToRealConfig({} as AiConfig, "http://localhost:8190/v1", { model: "other", size: "auto", count: "1" })).toThrow();
    expect(animeToRealConfig({} as AiConfig, "http://localhost:8190/v1", { size: "auto", count: "1" }).model).toBe(ANIME_TO_REAL_WORKFLOW);
});
test("页面有原始/本地六步版本选择，检查状态按ID隔离，历史保留原ID", () => {
    const source = read("pages/image/anime-settings.tsx");
    expect(source).toContain("value: ANIME_TO_REAL_WORKFLOW");
    expect(source).toContain("value: ANIME_TO_REAL_LOCAL6_WORKFLOW");
    expect(source).toContain("fetchWorkflowModels(workflowId)");
    expect(source).toContain("disabled={local6}");
    expect(source).toContain("realismStrength");
    const page = read("pages/image/index.tsx");
    expect(page).toContain("animeReadyModel === model");
    expect(page).toContain("model: restoredLog.model");
    expect(page).toContain("{ model: log.model, size: log.config.size");
});

test("图工坊路由与子菜单，音工坊改名，保留旧工作台", () => {
    const sidebar = read("components/layout/app-sidebar.tsx");
    expect(sidebar).toContain('aria-controls="image-workshop-submenu"');
    expect(sidebar).toContain('to: "/image-workshop/anime-to-real"');
    const route = read("layouts/user-layout.tsx").match(/const SIDEBAR_ROUTE = (\/.*\/);/)![1];
    expect(new RegExp(route.slice(1, -1)).test("/image-workshop/anime-to-real")).toBe(true);
    expect(read("router.tsx")).toContain('workshop="anime-to-real"');
    expect(read("router.tsx")).toContain('{ path: "/image", element: <ImagePage /> }');
    expect(read("i18n/locales/zh-CN.ts")).toContain('voiceWorkshop: "音工坊"');
    expect(read("components/layout/app-top-nav.tsx")).toContain('pathname === "/image-workshop/anime-to-real"');
});
