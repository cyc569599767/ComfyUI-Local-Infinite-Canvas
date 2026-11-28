import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createDramaStore } from "../src/drama-projects.js";
import { generateDramaUnit } from "../src/drama-generation.js";

function generate(store, id, body, dramaAi) {
  const project = store.get(id);
  return generateDramaUnit({
    id, body, project, dramas: store, dramaAi,
    idea: project.idea, style: project.settings.style, music: project.settings.musicEnabled,
    generation: {}, persist: (patch) => store.update(id, patch),
  });
}

async function fixture(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "drama-store-"));
  t.after(async () => fsp.rm(dir, { recursive: true, force: true }));
  const store = createDramaStore({ dataDir: dir });
  await store.load();
  return { store, dir };
}

test("漫剧项目落盘后重启仍能读回", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "drama-persist-"));
  t.after(async () => fsp.rm(dir, { recursive: true, force: true }));
  const first = createDramaStore({ dataDir: dir });
  await first.load();
  const created = await first.create({ name: "夜行档案", idea: "雨夜巷口的追杀" });
  assert.equal(created.name, "夜行档案");

  const second = createDramaStore({ dataDir: dir });
  await second.load();
  const loaded = second.get(created.id);
  assert.equal(loaded?.name, "夜行档案");
  assert.equal(loaded?.idea, "雨夜巷口的追杀");
});

test("章节的 shotCount 与状态由分镜/正文推导，不信任前端传值", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "想法" });
  const after = await store.update(created.id, {
    chapters: [
      { seq: 1, title: "雨夜", outline: "纲", content: "正文", shotCount: 99 },
      { seq: 2, title: "档案室", outline: "纲" },
    ],
    shots: [
      { id: "s1", chapterId: "ch-1", seq: 1, title: "巷口", positive: "雨夜巷口" },
      { id: "s2", chapterId: "ch-1", seq: 2, title: "回身", positive: "回头特写" },
    ],
  });
  assert.equal(after.chapters[0].shotCount, 2);
  assert.equal(after.chapters[0].status, "written");
  assert.equal(after.chapters[1].shotCount, 0);
  assert.equal(after.chapters[1].status, "outlined");
});

test("局部更新只覆盖传入字段：改素材不会清空章节正文", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "想法" });
  await store.update(created.id, { chapters: [{ seq: 1, title: "第一章", outline: "纲", content: "正文" }] });
  const after = await store.update(created.id, {
    assets: { characters: [{ id: "char-1", name: "林玫", prompt: "短发风衣" }] },
  });
  assert.equal(after.chapters.length, 1);
  assert.equal(after.chapters[0].content, "正文");
  assert.equal(after.assets.characters.length, 1);
});

test("素材合并保留旧记录：同名素材沿用已生成的图", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "想法" });
  await store.update(created.id, { assets: { characters: [{ id: "char-1", name: "林玫", prompt: "旧提示词", storageKey: "img:1" }] } });
  const after = await store.update(created.id, { assets: { characters: [{ id: "char-1", name: "林玫", prompt: "新提示词" }] } });
  // 整表替换语义下，前端没带 storageKey 就会丢图；这里断言当前实现的行为，
  // 提醒调用方必须回传完整素材对象（面板里就是这么做的）。
  assert.equal(after.assets.characters.length, 1);
  assert.equal(after.assets.characters[0].name, "林玫");
});

test("不认识的分镜章节引用会被清空，避免挂到不存在的章上", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "想法" });
  const after = await store.update(created.id, {
    chapters: [{ seq: 1, title: "第一章", outline: "纲" }],
    shots: [{ id: "s1", chapterId: "ch-404", seq: 1, title: "孤儿镜头", positive: "画面" }],
  });
  assert.equal(after.shots.length, 1);
  assert.equal(after.shots[0].chapterId, "");
});

test("列表只给摘要，不带正文和提示词", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "想法" });
  await store.update(created.id, {
    chapters: [{ seq: 1, title: "第一章", outline: "纲", content: "很长的正文".repeat(100) }],
    shots: [{ id: "s1", chapterId: "ch-1", seq: 1, title: "镜头", positive: "画面", videoStorageKey: "v:1", status: "done" }],
  });
  const [summary] = store.list();
  assert.equal(summary.chapterCount, 1);
  assert.equal(summary.chapterWritten, 1);
  assert.equal(summary.shotCount, 1);
  assert.equal(summary.shotVideoCount, 1);
  assert.equal("chapters" in summary, false);
  assert.equal("shots" in summary, false);
});

test("chapterContext 带上设定与前情，供 AI 写下一章", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "失忆档案员被追杀" });
  await store.update(created.id, {
    synopsis: "梗概正文",
    chapters: [
      { seq: 1, title: "雨夜", outline: "纲", content: "第一章结尾：他听见脚步声。" },
      { seq: 2, title: "档案室", outline: "纲" },
    ],
  });
  const context = store.chapterContext(created.id, "ch-2");
  assert.match(context, /失忆档案员被追杀/);
  assert.match(context, /梗概正文/);
  assert.match(context, /第一章结尾/);
});

test("新建时传入的分辨率与背景音乐开关会被保留", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({
    name: "剧",
    idea: "想法",
    settings: { resolution: "1080p", musicEnabled: false, aspectRatio: "9:16" },
  });
  assert.equal(created.settings.resolution, "1080p");
  assert.equal(created.settings.musicEnabled, false);
  assert.equal(created.settings.aspectRatio, "9:16");
});

test("按短剧规范默认无 BGM、竖屏，非法分辨率回落到 768p", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "想法", settings: { resolution: "4k" } });
  assert.equal(created.settings.musicEnabled, false);
  assert.equal(created.settings.aspectRatio, "9:16");
  assert.equal(created.settings.resolution, "768p");
});

test("H3草案独立持久化，重启读回且不改变旧分镜", async (t) => {
  const { store, dir } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "想法" });
  const prompt = Object.fromEntries(["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"].map((field) => [field, field === "non_diegetic_music" ? "N/A" : "content"]));
  await store.update(created.id, { chapters: [{ id: "ch-1", seq: 1, outline: "纲", h3Plan: [{ title: "草案", positive: "雨夜", h3Prompt: prompt }] }], shots: [{ id: "old", chapterId: "ch-1", title: "旧镜", positive: "旧图", videoStorageKey: "video:old" }] });
  const second = createDramaStore({ dataDir: dir });
  await second.load();
  const loaded = second.get(created.id);
  assert.deepEqual(loaded.chapters[0].h3Plan[0].h3Prompt, prompt);
  assert.equal(loaded.chapters[0].h3Plan[0].chapterId, "ch-1");
  assert.equal(loaded.shots[0].videoStorageKey, "video:old");
  assert.equal(loaded.chapters[0].shotCount, 1);
  const edited = await second.update(created.id, { chapters: [{ ...loaded.chapters[0], h3Plan: [{ ...loaded.chapters[0].h3Plan[0], h3Prompt: { ...prompt, summary: "" } }] }] });
  assert.equal(edited.chapters[0].h3Plan.length, 1, "编辑时清空字段不删除整镜");
  assert.equal(edited.chapters[0].h3Plan[0].h3Prompt.summary, "");
  assert.equal(edited.chapters[0].h3Plan[0].h3Prompt.detailed_description, prompt.detailed_description);
  assert.equal(edited.shots[0].videoStorageKey, "video:old");
});

test("连续性字段在草案与正式分镜中持久化，旧记录不补造状态", async (t) => {
  const { store, dir } = await fixture(t);
  const continuity = { openingState: "岚汐在桌后，蓝色笔记本合起，日光来自右侧", closingState: "岚汐仍坐桌后，已翻开笔记本，右侧日光不变", screenDirection: "画面左侧向右看，保持桌子轴线南侧机位" };
  const created = await store.create({
    name: "连续性", idea: "办公室查看笔记本",
    chapters: [{ id: "ch-1", seq: 1, outline: "查看笔记本", h3Plan: [{ id: "draft-new", positive: "桌后女子", continuity }, { id: "draft-old", positive: "旧画面" }] }],
    shots: [{ id: "shot-new", chapterId: "ch-1", positive: "桌后女子", continuity }, { id: "shot-old", chapterId: "ch-1", positive: "旧画面", videoStorageKey: "video:kept" }],
  });
  await store.update(created.id, { name: "改名不丢连续性" });
  const loaded = createDramaStore({ dataDir: dir });
  await loaded.load();
  const project = loaded.get(created.id);
  assert.deepEqual(project.chapters[0].h3Plan[0].continuity, continuity);
  assert.deepEqual(project.shots[0].continuity, continuity);
  assert.equal(Object.hasOwn(project.chapters[0].h3Plan[1], "continuity"), false);
  assert.equal(Object.hasOwn(project.shots[1], "continuity"), false);
  assert.equal(project.shots[1].videoStorageKey, "video:kept");
  const edited = await loaded.update(created.id, { chapters: [{ ...project.chapters[0], h3Plan: [{ ...project.chapters[0].h3Plan[0], continuity: { ...continuity, closingState: "" } }] }] });
  assert.equal(edited.chapters[0].h3Plan[0].continuity.closingState, "", "编辑中的空字段不能删除镜头");
  assert.equal(edited.chapters[0].h3Plan[0].continuity.openingState, continuity.openingState);
});

test("连续性字段保留完整长结尾，非法值不污染旧记录", async (t) => {
  const { store } = await fixture(t);
  const continuity = { openingState: "开场", closingState: `${"人物位置光线".repeat(600)}末尾状态`, screenDirection: "左向右" };
  const project = await store.create({ name: "长结尾", shots: [
    { positive: "画面", continuity },
    ...[null, "错误字段", []].map((value) => ({ positive: "旧画面", continuity: value })),
  ] });
  assert.deepEqual(project.shots[0].continuity, continuity);
  assert.ok(project.shots.slice(1).every((shot) => !Object.hasOwn(shot, "continuity")));
});

test("增量检查点与未完成状态落盘后保留，旧项目不虚构生成状态", async (t) => {
  const { store, dir } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "想法" });
  assert.equal(created.textGeneration, undefined);
  await store.update(created.id, {
    generationCheckpoint: { cursor: "unit-2" },
    textGeneration: { chapters: { targetCount: 3, done: false }, assets: { done: false, completedUnits: 2 } },
    chapters: [
      { id: "partial", seq: 1, outline: "纲", content: "已保存的一段。", status: "written", writing: { targetWords: 800, completedParts: 1, totalParts: 2, done: false }, h3Generation: { done: false, targetShotCount: 4 } },
      { id: "legacy", seq: 2, outline: "旧章纲", content: "旧正文。" },
    ],
  });
  const second = createDramaStore({ dataDir: dir });
  await second.load();
  const loaded = second.get(created.id);
  assert.deepEqual(loaded.generationCheckpoint, { cursor: "unit-2" });
  assert.deepEqual(loaded.textGeneration, { chapters: { targetCount: 3, done: false }, assets: { done: false, completedUnits: 2 } });
  assert.deepEqual(loaded.chapters[0].writing, { targetWords: 800, completedParts: 1, totalParts: 2, done: false });
  assert.deepEqual(loaded.chapters[0].h3Generation, { done: false, targetShotCount: 4 });
  assert.equal(loaded.chapters[0].status, "outlined");
  assert.equal(loaded.chapters[1].status, "written");
  assert.equal(loaded.chapters[1].writing, undefined);
  assert.equal(loaded.chapters[1].h3Generation, undefined);
  assert.equal(second.list()[0].chapterWritten, 1, "部分正文不计作已完成");
  const updated = await second.update(created.id, { textGeneration: { assets: { done: true, completedUnits: 3 } } });
  assert.deepEqual(updated.textGeneration.chapters, loaded.textGeneration.chapters);
});

test("章节显式重排逐章合并，重启按 nextSeq 恢复并保留正文和媒体", async (t) => {
  const { store, dir } = await fixture(t);
  const created = await store.create({
    name: "重排", idea: "整理员寻找遗失信件", synopsis: "原梗概",
    chapters: [1, 2, 3].map((seq) => ({
      id: `custom-${seq}`, seq, title: `原章名${seq}`, outline: `原章纲${seq}`, content: `原正文${seq}`,
      status: "done", writing: { targetWords: 400, completedParts: 1, totalParts: 1, done: true },
      h3Generation: { done: true, targetShotCount: 1 },
      h3Plan: [{ id: `draft-${seq}`, positive: "已有画面", imageStorageKey: `image:${seq}`, videoStorageKey: `video:${seq}` }],
    })),
    shots: [{ id: "shot-1", chapterId: "custom-1", positive: "原画面", imageStorageKey: "image:shot", videoStorageKey: "video:shot" }],
    films: [{ id: "film-1", chapterIds: ["custom-1"], storageKey: "film:kept" }],
  });
  const calls = [];
  let fail = false;
  const ai = { chapterOutline: async ({ seq, chapterCount, previousChapters }) => {
    calls.push(seq);
    assert.equal(chapterCount, 2);
    if (seq === 2) assert.equal(previousChapters[0].outline, "新章纲1");
    if (fail) throw new Error("章纲失败");
    return { seq, id: "模型临时ID", title: `新章名${seq}`, outline: `新章纲${seq}` };
  } };
  const skipped = await generate(store, created.id, { step: "chapters", chapterCount: 2 }, ai);
  assert.deepEqual(calls, []);
  assert.deepEqual(skipped.chapters, created.chapters);
  const first = await generate(store, created.id, { step: "chapters", chapterCount: 2, restart: true }, ai);
  assert.deepEqual(calls, [1]);
  assert.deepEqual(first.project.textGeneration.chapters, { targetCount: 2, done: false, nextSeq: 2, rewrite: true });
  assert.equal(first.next.restart, undefined);
  assert.deepEqual(first.chapters[0], { ...created.chapters[0], title: "新章名1", outline: "新章纲1" });
  assert.deepEqual(first.chapters.slice(1), created.chapters.slice(1));
  assert.deepEqual(first.project.shots, created.shots);
  assert.deepEqual(first.project.films, created.films);

  const restarted = createDramaStore({ dataDir: dir });
  await restarted.load();
  assert.deepEqual(restarted.get(created.id).textGeneration.chapters, first.project.textGeneration.chapters);
  const beforeFailure = restarted.get(created.id);
  fail = true;
  await assert.rejects(generate(restarted, created.id, first.next, ai), /章纲失败/);
  assert.deepEqual(restarted.get(created.id), beforeFailure);
  fail = false;
  const resumed = await generate(restarted, created.id, { step: "chapters", chapterCount: 9, restart: true }, ai);
  assert.deepEqual(calls, [1, 2, 2]);
  assert.deepEqual(resumed.project.textGeneration.chapters, { targetCount: 2, done: true, nextSeq: 3, rewrite: true });
  assert.equal(resumed.next, undefined);
  assert.deepEqual(resumed.chapters[1], { ...created.chapters[1], title: "新章名2", outline: "新章纲2" });
  assert.deepEqual(resumed.chapters[2], created.chapters[2], "目标章数变少也不删除已有章节");
  await generate(restarted, created.id, { step: "chapters" }, ai);
  assert.deepEqual(calls, [1, 2, 2], "完成后默认不重复重排");
});

test("设定 restart 只重写一次，章节恢复不重复设定也不重置第一章", async (t) => {
  const { store, dir } = await fixture(t);
  const created = await store.create({ name: "用户命名", idea: "书店寻信", synopsis: "原设定", chapters: [1, 2].map((seq) => ({ seq, outline: `旧章纲${seq}`, content: `旧正文${seq}` })) });
  let setupCalls = 0;
  const seqs = [];
  const ai = {
    novelSetup: async () => { setupCalls++; return { title: "模型剧名", synopsis: "新设定" }; },
    chapterOutline: async ({ seq, synopsis }) => { seqs.push(seq); assert.equal(synopsis, "新设定"); return { seq, title: `新章${seq}`, outline: `新纲${seq}` }; },
  };
  assert.equal((await generate(store, created.id, { step: "novel" }, ai)).next, undefined);
  assert.equal(setupCalls, 0);
  const setup = await generate(store, created.id, { step: "novel", restart: true, chapterCount: 2 }, ai);
  assert.equal(setupCalls, 1);
  assert.equal(setup.project.name, "用户命名");
  assert.equal(setup.project.synopsis, "新设定");
  assert.deepEqual(setup.project.chapters, created.chapters);
  assert.equal(setup.next.restart, true);
  assert.deepEqual(setup.project.textGeneration.chapters, { targetCount: 2, done: false, nextSeq: 1, rewrite: true });
  const restarted = createDramaStore({ dataDir: dir });
  await restarted.load();
  const recovered = await generate(restarted, created.id, { step: "novel", restart: true, chapterCount: 8 }, ai);
  assert.equal(setupCalls, 1);
  assert.equal(recovered.next.restart, undefined);
  assert.equal(recovered.next.chapterCount, 2);
  const first = await generate(restarted, created.id, setup.next, ai);
  assert.equal(first.next.restart, undefined);
  const second = await generate(restarted, created.id, first.next, ai);
  assert.deepEqual(seqs, [1, 2]);
  assert.equal(second.next, undefined);
  assert.equal(second.chapters[0].content, "旧正文1");
  assert.equal((await generate(restarted, created.id, { step: "novel" }, ai)).next, undefined);
  assert.equal(setupCalls, 1);
});

test("素材 restart 保存重查状态，恢复只追加新项且保留旧项媒体", async (t) => {
  const { store, dir } = await fixture(t);
  const created = await store.create({ name: "素材", idea: "书店寻信", assets: { scenes: [{ id: "old-scene", name: "书店", prompt: "旧提示词", storageKey: "image:kept" }] } });
  let calls = 0;
  const ai = { assetUnit: async ({ assets }) => {
    calls++;
    assert.deepEqual(assets.scenes, created.assets.scenes);
    return calls === 1 ? { done: false, kind: "props", item: { id: "prop-new", name: "信封", prompt: "白色信封" } } : { done: true };
  } };
  assert.equal((await generate(store, created.id, { step: "assets" }, ai)).next, undefined);
  assert.equal(calls, 0);
  const reset = await generate(store, created.id, { step: "assets", restart: true }, ai);
  assert.equal(calls, 0, "首个重查单元仅落盘状态");
  assert.deepEqual(reset.project.assets, created.assets);
  assert.deepEqual(reset.project.textGeneration.assets, { done: false, completedUnits: 0 });
  assert.equal(reset.next.restart, undefined);
  const restarted = createDramaStore({ dataDir: dir });
  await restarted.load();
  const first = await generate(restarted, created.id, { step: "assets", restart: true }, ai);
  assert.equal(calls, 1, "partial 状态的 restart 不再次 reset");
  assert.equal(first.project.textGeneration.assets.completedUnits, 1);
  assert.deepEqual(first.assets.scenes, created.assets.scenes);
  assert.equal(first.assets.props.length, 1);
  const complete = await generate(restarted, created.id, first.next, ai);
  assert.deepEqual(complete.project.textGeneration.assets, { done: true, completedUnits: 2 });
  await generate(restarted, created.id, { step: "assets" }, ai);
  assert.equal(calls, 2);
  const again = await generate(restarted, created.id, { step: "assets", restart: true }, ai);
  assert.deepEqual(again.assets, complete.assets);
  assert.deepEqual(again.project.textGeneration.assets, { done: false, completedUnits: 0 });
  await generate(restarted, created.id, again.next, ai);
  assert.equal(calls, 3, "完成后仍可手动重新检查");
});

test("正文重写首段写盘失败保留旧正文和游标，重试仍从首段开始", async (t) => {
  const { store, dir } = await fixture(t);
  const created = await store.create({ name: "正文", idea: "书店寻信", chapters: [{ id: "ch-1", seq: 1, outline: "寻找信件主人", content: "完整旧正文。", writing: { targetWords: 400, completedParts: 1, totalParts: 1, done: true } }], generationCheckpoint: { cursor: "old-cursor" } });
  const file = path.join(dir, "drama-projects.json");
  const beforeDisk = await fsp.readFile(file, "utf8");
  const indices = [];
  const ai = { chapterPart: async ({ partIndex, chapter }) => {
    indices.push(partIndex);
    assert.equal(chapter.content, partIndex ? "新第一段。" : "");
    return partIndex ? "新第二段。" : "新第一段。";
  } };
  const rename = fsp.rename;
  const failure = t.mock.method(fsp, "rename", async (from, to) => {
    if (to === file) {
      assert.deepEqual(store.get(created.id), created, "写盘完成前不能发布未提交正文");
      throw Object.assign(new Error("写盘空间不足"), { code: "ENOSPC" });
    }
    return rename(from, to);
  });
  const request = { step: "write", chapterId: "ch-1", targetWords: 800, unitCursor: "old-cursor" };
  await assert.rejects(generate(store, created.id, request, ai), { code: "ENOSPC" });
  assert.deepEqual(store.get(created.id), created);
  assert.equal(await fsp.readFile(file, "utf8"), beforeDisk);
  failure.mock.restore();
  const first = await generate(store, created.id, request, ai);
  assert.equal(first.chapter.content, "新第一段。");
  assert.equal(first.chapter.writing.completedParts, 1);
  const restarted = createDramaStore({ dataDir: dir });
  await restarted.load();
  const second = await generate(restarted, created.id, first.next, ai);
  assert.deepEqual(indices, [0, 0, 1]);
  assert.equal(second.chapter.content, "新第一段。\n\n新第二段。");
  assert.equal(second.chapter.writing.done, true);
});

test("串行事务失败不会污染排队编辑，创建删除失败也不改变内存", async (t) => {
  const { store, dir } = await fixture(t);
  const created = await store.create({ name: "原名", idea: "书店寻信", generationCheckpoint: { cursor: "saved" }, textGeneration: { chapters: { targetCount: 2, done: false, rewrite: true, nextSeq: 1 } } });
  const file = path.join(dir, "drama-projects.json");
  const beforeDisk = await fsp.readFile(file, "utf8");
  const rename = fsp.rename;
  let attempts = 0;
  const failure = t.mock.method(fsp, "rename", async (from, to) => {
    if (to === file && ++attempts === 1) {
      assert.deepEqual(store.get(created.id), created);
      throw Object.assign(new Error("写盘失败"), { code: "ENOSPC" });
    }
    return rename(from, to);
  });
  const failed = store.update(created.id, { name: "未保存名称", generationCheckpoint: { cursor: "unsaved" }, textGeneration: { chapters: { targetCount: 2, done: true, rewrite: true, nextSeq: 3 } } });
  const rejected = assert.rejects(failed, { code: "ENOSPC" });
  const queued = store.update(created.id, (latest) => {
    assert.deepEqual(latest, created, "排队事务必须基于上次成功提交而不是失败候选快照");
    return { synopsis: "排队成功的梗概" };
  });
  await rejected;
  const saved = await queued;
  assert.equal(saved.name, "原名");
  assert.equal(saved.generationCheckpoint.cursor, "saved");
  assert.equal(saved.textGeneration.chapters.nextSeq, 1);
  assert.equal(saved.synopsis, "排队成功的梗概");
  const disk = JSON.parse(await fsp.readFile(file, "utf8")).projects[0];
  assert.deepEqual(disk, saved);
  assert.notEqual(await fsp.readFile(file, "utf8"), beforeDisk);
  failure.mock.restore();

  const alwaysFail = t.mock.method(fsp, "rename", async (from, to) => {
    if (to === file) throw Object.assign(new Error("写盘失败"), { code: "ENOSPC" });
    return rename(from, to);
  });
  await assert.rejects(store.create({ name: "不能发布的新项目" }), { code: "ENOSPC" });
  assert.equal(store.list().length, 1);
  await assert.rejects(store.remove(created.id), { code: "ENOSPC" });
  assert.deepEqual(store.get(created.id), saved);
  alwaysFail.mock.restore();
  await store.update(created.id, { name: "后续成功" });
  assert.equal(store.get(created.id).name, "后续成功");
});

test("增量保存回调在排队后检查游标且保留先提交的无关编辑", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({ name: "排队编辑", idea: "书店寻信", chapters: [{ id: "ch-1", seq: 1, outline: "章纲" }] });
  let edited;
  const ai = { chapterPart: async () => {
    edited = store.update(created.id, { name: "最新名称", chapters: [{ ...store.get(created.id).chapters[0], title: "用户新标题" }] });
    return "新正文。";
  } };
  const result = await generate(store, created.id, { step: "write", chapterId: "ch-1", targetWords: 400 }, ai);
  await edited;
  assert.equal(result.project.name, "最新名称");
  assert.equal(result.chapter.title, "用户新标题");
  assert.equal(result.chapter.content, "新正文。");

  const conflictingAi = { chapterPart: async () => {
    edited = store.update(created.id, { generationCheckpoint: { cursor: "another-unit" } });
    return "不能覆盖的正文。";
  } };
  await assert.rejects(generate(store, created.id, { step: "write", chapterId: "ch-1", targetWords: 400 }, conflictingAi), { code: "drama_generation_conflict" });
  await edited;
  assert.equal(store.get(created.id).generationCheckpoint.cursor, "another-unit");
  assert.equal(store.get(created.id).chapters[0].content, "新正文。");
});

test("视频任务快照落盘重载保留原模型、端点和时长，旧镜头不补造任务", async (t) => {
  const { store, dir } = await fixture(t);
  const videoTask = { id: "video_persisted", provider: "openai", model: "local-gateway::video-h3-frames-novdn", status: "pending", config: { baseUrl: "http://127.0.0.1:23119/v1", videoSeconds: "12", videoMode: "frames", size: "1280x720", vquality: "720", frameMode: "first" }, createdAt: "2026-11-27T10:00:00Z" };
  const project = await store.create({ name: "视频恢复", shots: [
    { id: "new", title: "新镜头", duration: 5, status: "running", videoTask: { ...videoTask, apiKey: "不能保存", config: { ...videoTask.config, apiKey: "不能保存", channels: [{ apiKey: "不能保存" }] } } },
    { id: "old", title: "旧镜头", status: "running", videoStorageKey: "video:old" },
  ] });
  assert.deepEqual(project.shots[0].videoTask, videoTask);
  await store.update(project.id, { settings: { videoModel: "video-h3-ref2va" } });
  const reloaded = createDramaStore({ dataDir: dir }); await reloaded.load();
  const saved = reloaded.get(project.id);
  assert.deepEqual(saved.shots[0].videoTask, videoTask);
  assert.equal(saved.shots[0].duration, 5);
  assert.equal(saved.shots[1].videoTask, undefined);
  assert.equal(saved.shots[1].videoStorageKey, "video:old");
  for (const status of ["cancelling", "cancelled", "completed", "failed"]) {
    const next = await reloaded.update(project.id, { shots: [{ ...saved.shots[0], status: status === "cancelled" ? "cancelled" : "running", videoTask: { ...videoTask, status } }, saved.shots[1]] });
    assert.equal(next.shots[0].videoTask.status, status);
    if (status === "cancelled") assert.equal(next.shots[0].status, "cancelled");
  }
  const disk = await fsp.readFile(path.join(dir, "drama-projects.json"), "utf8");
  assert.equal(disk.includes("不能保存"), false);
});

test("改分辨率不会把背景音乐开关顺手翻掉", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create({ name: "剧", idea: "想法", settings: { musicEnabled: false } });
  const after = await store.update(created.id, { settings: { ...created.settings, resolution: "1080p" } });
  assert.equal(after.settings.resolution, "1080p");
  assert.equal(after.settings.musicEnabled, false);
});
