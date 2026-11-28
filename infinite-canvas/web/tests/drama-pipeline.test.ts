import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { DramaChapter, DramaProject, DramaShot } from "../src/services/api/drama";
import { automaticDramaProgress, automaticDramaStages, needsAutomaticDramaModel, DEFAULT_DRAMA_STAGES, DRAMA_PIPELINE_ORDER, hasChapterH3, hasDramaAssets, initialDramaChapters, needsDramaModel, orderedDramaShots, pendingH3Chapters, pendingStoryboardChapters, requireDramaMedia, selectedDramaStages } from "../src/lib/drama/pipeline";

const chapter = (id: string, patch: Partial<DramaChapter> = {}): DramaChapter => ({ id, seq: 1, title: id, outline: "雨夜重逢", content: "", status: "outlined", shotCount: 0, ...patch });
const shot = (chapterId: string, h3 = true): DramaShot => ({ id: `${chapterId}-s1`, chapterId, seq: 1, title: "重逢", duration: 8, shotType: "中景", cameraAngle: "平视", storyBeat: "相遇", actionProgression: "走近", dialogue: "", positive: "雨夜", negative: "", videoMode: "ref2va", refs: { characters: [], scene: "", props: [] }, status: "idle", h3Prompt: h3 ? { subject_definitions: "人物", summary: "重逢", retention_analysis: "悬念", detailed_description: "走近", overall_soundscape: "雨声", non_diegetic_music: "无" } : null });
const project = (patch: Partial<DramaProject> = {}): DramaProject => ({ id: "p", version: 1, name: "雨夜", idea: "旧友重逢", synopsis: "", settings: { engine: "local", style: "国漫", aspectRatio: "16:9", resolution: "720p", maxShotSeconds: 8, musicEnabled: false, imageModel: "", videoModel: "" }, chapters: [], shots: [], assets: { characters: [], scenes: [], props: [], audios: [], musics: [] }, films: [], pipeline: { stage: "", note: "", updatedAt: "" }, createdAt: "", updatedAt: "", ...patch });
const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("自动流水线拒绝无镜头和不完整媒体，不修改已有结果", () => {
    expect(() => requireDramaMedia(project(), "image")).toThrow("没有可生产的分镜");
    const first = { ...shot("c1"), imageStorageKey: "image-1", videoStorageKey: "video-1" };
    const second: DramaShot = { ...shot("c2"), imageUrl: "image-2" };
    const value = project({ shots: [first, second] });
    expect(() => requireDramaMedia(value, "image")).not.toThrow();
    expect(() => requireDramaMedia(value, "video")).toThrow("缺 1/2 镜");
    expect(value.shots[0]).toBe(first);
    second.videoUrl = "video-2";
    expect(() => requireDramaMedia(value, "video")).not.toThrow();
    const backend = readFileSync(new URL("../../../comfyui-gateway/src/drama-jobs.js", import.meta.url), "utf8");
    expect(backend).toContain("视频未全部完成，禁止合成部分结果后误报完成");
});

test("成片按真实章节序号排序，不把第10章放在第2章之前", () => {
    const value = project({ chapters: [chapter("ch-2", { seq: 2 }), chapter("ch-10", { seq: 10 })], shots: [{ ...shot("ch-10"), id: "s10" }, { ...shot("ch-2"), id: "s2b", seq: 2 }, { ...shot("ch-2"), id: "s2a", seq: 1 }] });
    expect(orderedDramaShots(value, ["ch-10", "ch-2"]).map((item) => item.id)).toEqual(["s2a", "s2b", "s10"]);
    expect(value.shots[0].id).toBe("s10");
});

test("默认仅选素材、H3、分镜和首帧，阶段顺序及计数忽略兼容 locks", () => {
    expect(DEFAULT_DRAMA_STAGES).toEqual({ novel: false, write: false, assets: true, h3: true, storyboard: true, shotImage: true, shotVideo: false, film: false });
    expect(DRAMA_PIPELINE_ORDER).toEqual(["novel", "write", "assets", "h3", "storyboard", "shotImage", "shotVideo", "film"]);
    expect(selectedDramaStages({ ...DEFAULT_DRAMA_STAGES, locks: true })).toEqual(["assets", "h3", "storyboard", "shotImage"]);
});

test("故事想法直接建立 ch-1，不覆盖已有章纲或正文", () => {
    const empty = project();
    expect(initialDramaChapters(empty, " 原始故事 ", false)).toEqual([chapter("ch-1", { title: "雨夜", outline: "原始故事" })]);
    expect(initialDramaChapters(empty, "故事", true)).toBe(empty.chapters);
    expect(initialDramaChapters(empty, "   ", false)).toBe(empty.chapters);
    const existing = project({ chapters: [chapter("c", { content: "原正文不可覆盖" })] });
    expect(initialDramaChapters(existing, "新想法", false)).toBe(existing.chapters);
});

test("只为既无草案又无分镜的章节生成 H3，分镜保留已有结果", () => {
    const value = project({ chapters: [chapter("draft", { h3Plan: [shot("draft")] }), chapter("legacy"), chapter("new"), chapter("old-no-h3")], shots: [shot("legacy"), shot("old-no-h3", false)] });
    expect(pendingH3Chapters(value).map((item) => item.id)).toEqual(["new"]);
    expect(pendingStoryboardChapters(value).map((item) => item.id)).toEqual(["draft", "new"]);
    expect(hasChapterH3(value, value.chapters[0])).toBe(true);
    expect(hasChapterH3(value, value.chapters[1])).toBe(true);
    expect(hasChapterH3(value, value.chapters[3])).toBe(false);
});

test("已有素材及旧分镜 H3 时跳过模型；草案落地不要求云端配置", () => {
    const value = project({ chapters: [chapter("old", { content: "已有正文" })], shots: [shot("old")] });
    value.assets.scenes.push({ id: "scene", kind: "scenes", name: "雨夜", description: "", prompt: "" });
    expect(hasDramaAssets(value)).toBe(true);
    expect(needsDramaModel(value, { ...DEFAULT_DRAMA_STAGES, novel: true, write: true })).toBe(false);
    expect(needsDramaModel(project({ chapters: [chapter("draft", { h3Plan: [shot("draft")] })] }), { ...DEFAULT_DRAMA_STAGES, assets: false })).toBe(false);
    expect(needsDramaModel(project(), DEFAULT_DRAMA_STAGES)).toBe(true);
});

test("partial chapters, prose, assets and H3 remain eligible for automatic continuation", () => {
    const value = project({ chapters: [chapter("partial", { content: "第一段", writing: { targetWords: 1200, completedParts: 1, totalParts: 3, done: false }, h3Plan: [shot("partial")], h3Generation: { done: false, targetShotCount: 3 } })], textGeneration: { chapters: { targetCount: 6, done: false }, assets: { done: false } } });
    value.assets.scenes.push({ id: "scene", name: "雨夜", kind: "scenes", description: "", prompt: "雨夜" });
    expect(pendingH3Chapters(value).map(item => item.id)).toEqual(["partial"]);
    expect(hasChapterH3(value, value.chapters[0])).toBe(false);
    const none = { ...DEFAULT_DRAMA_STAGES, assets: false, h3: false, storyboard: false, shotImage: false };
    for (const stage of ["novel", "write", "assets", "h3"] as const) expect(needsDramaModel(value, { ...none, [stage]: true })).toBe(true);
});

test("流水线调度迁到后台，前端仅提交一次，后台顺序仍是素材先行", () => {
    const hook = source("lib/drama/use-drama-project.ts");
    const backend = readFileSync(new URL("../../../comfyui-gateway/src/drama-jobs.js", import.meta.url), "utf8");
    expect(hook).toContain('return submit("pipeline", input)');
    expect(hook).not.toContain("await generateDramaLoop(");
    const pipeline = backend.slice(backend.indexOf("const pipeline = async"), backend.indexOf("try {\n      check(); await change"));
    expect(pipeline.indexOf('"pipeline:costume"')).toBeLessThan(pipeline.indexOf('step: "h3plan"'));
    expect(pipeline.indexOf('step: "h3plan"')).toBeLessThan(pipeline.indexOf('step: "storyboard"'));
    expect(pipeline).toContain("素材提取尚未完成");
    expect(pipeline).toContain("视频未全部完成");
    expect(pipeline).not.toMatch(/step: "(?:h3|locks)"/);
    expect(hook).toContain('if (!localStoryboard && engine === "cloud"');
});

test("Agent 不再勾选阶段，显示自动检测且保留各单项页面", () => {
    const agent = source("components/drama/drama-agent-tab.tsx");
    expect(agent).not.toContain("<Checkbox");
    expect(agent).toContain("automatic: true");
    expect(agent).toContain("automaticDramaProgress(project)");
    expect(agent).toContain("上一阶段完成并保存后才会继续");
    expect(agent).not.toContain('key: "locks"');
    const tabs = source("pages/drama/project.tsx").split("const TABS:")[1].split("];", 1)[0];
    expect([...tabs.matchAll(/key: "(\w+)"/g)].map((match) => match[1])).toEqual(["novel", "assets", "h3", "storyboard", "film", "agent"]);
});

test("自动进度检查完整状态，不把一条素材、一镜草案或部分落镜算完整", () => {
    const draft1 = shot("c1"), draft2 = { ...shot("c1"), id: "draft-2", seq: 2 };
    const value = project({ chapters: [chapter("c1", { h3Plan: [draft1, draft2], h3Generation: { done: false, targetShotCount: 2 } })], shots: [{ ...draft1, id: "c1-h3-1" }], textGeneration: { assets: { done: false } } });
    value.assets.scenes.push({ id: "scene", kind: "scenes", name: "雨夜", description: "", prompt: "雨夜" });
    let progress = automaticDramaProgress(value);
    expect(progress.find((item) => item.state === "next")?.key).toBe("assets");
    expect(progress.find((item) => item.key === "h3")?.done).toBe(false);
    expect(progress.find((item) => item.key === "storyboard")?.done).toBe(false);
    value.textGeneration!.assets!.done = true;
    value.chapters[0].h3Generation!.done = true;
    progress = automaticDramaProgress(value);
    expect(progress.find((item) => item.state === "next")?.key).toBe("costume");
    expect(needsAutomaticDramaModel(value)).toBe(false);
    value.chapters[0].h3Plan![1].h3Prompt!.summary = "";
    expect(needsAutomaticDramaModel(value)).toBe(true);
});

test("自动流程全链启用，默认不扩写正文，已有未完成写作才续跑", () => {
    expect(automaticDramaStages(project())).toEqual({ novel: false, write: false, assets: true, h3: true, storyboard: true, shotImage: true, shotVideo: true, film: true });
    const value = project({ textGeneration: { chapters: { targetCount: 2, done: false } }, chapters: [chapter("c", { writing: { targetWords: 800, completedParts: 1, totalParts: 2, done: false } })] });
    expect(automaticDramaStages(value)).toMatchObject({ novel: true, write: true });
    expect(automaticDramaProgress(value).find((item) => item.state === "next")?.key).toBe("source");
});

test("全部已有结果检测完成，部分成片不能跳过最终合成", () => {
    const s = { ...shot("c1"), imageUrl: "/files/image.png", videoUrl: "/files/video.mp4" };
    const value = project({ chapters: [chapter("c1")], shots: [s], films: [{ id: "film", chapterIds: ["c1"], shotCount: 1, title: "成片", duration: 8, createdAt: "", url: "/files/film.mp4" }] });
    value.assets.scenes.push({ id: "scene", kind: "scenes", name: "雨夜", description: "", prompt: "雨夜", url: "/files/scene.png" });
    expect(automaticDramaProgress(value).every((item) => item.done)).toBe(true);
    value.shots.push({ ...s, id: "second", seq: 2 });
    expect(automaticDramaProgress(value).find((item) => item.state === "next")?.key).toBe("film");
});

test("H3 页面仅编辑章节草案，兼容旧提示词但没有审计和旧生成请求", () => {
    const h3 = source("components/drama/drama-h3-tab.tsx");
    expect(h3).toContain('step: "h3plan"');
    expect(h3).toContain('step: "storyboard"');
    expect(h3).toContain("drama.patch({ chapters:");
    expect(h3).toContain("legacyShots");
    expect(h3).toContain("onOpenAssets");
    expect(h3).toContain("shot.continuity.openingState");
    expect(h3).toContain("shot.continuity.closingState");
    expect(h3).toContain("shot.continuity.screenDirection");
    expect(h3).not.toMatch(/step: "(?:h3|locks)"|auditDrama|updateShot|patch\(\{ shots/);
    for (const field of ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"]) expect(h3).toContain(field);
});

test("单步分镜按钮要求草案且不启用 legacy 或续补模型", () => {
    const novel = source("components/drama/drama-novel-tab.tsx");
    const board = source("components/drama/drama-storyboard-tab.tsx");
    expect(novel).toContain("!chapter.h3Plan?.length");
    expect(board).toContain("!planChapter");
    expect(novel + board).not.toMatch(/legacy: true|append: true/);
    expect(board).toContain("素材 → H3 提示词");
});
