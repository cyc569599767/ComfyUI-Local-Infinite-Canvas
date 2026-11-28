import { randomUUID } from "node:crypto";

import { DRAMA_ASSET_KINDS } from "./drama-projects.js";
import { auditDramaProject, isCompleteH3Prompt } from "./drama-skill.js";

function fail(message, code, status = 400, details) {
  throw Object.assign(new Error(message), { status, code, details });
}

function bounded(value, fallback, min, max) {
  const number = Number(value ?? fallback);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.trunc(number))) : fallback;
}

function unchanged(current, before, fields) {
  if (!current || fields.some((field) => JSON.stringify(current[field]) !== JSON.stringify(before[field]))) {
    fail("生成期间目标内容已修改，请读取最新项目后重试", "drama_generation_conflict", 409);
  }
}

/** 每次只执行一个可独立落盘的单元；由后台任务循环调度，兼容旧客户端逐单元请求。 */
export async function generateDramaUnit({ id, body, project, dramas, dramaAi, idea, style, music, generation, persist }) {
  const step = String(body.step || "novel").toLowerCase();
  if (!["novel", "chapters", "write", "h3plan", "assets", "h3", "locks"].includes(step)) return null;
  const checkpoint = project.generationCheckpoint?.cursor || "";
  if (body.unitCursor !== undefined && body.unitCursor !== checkpoint) {
    fail("生成游标已过期，请读取最新项目后继续，不能重放已保存的单元", "drama_unit_cursor_stale", 409);
  }
  const save = async (patchFor) => {
    const updated = await persist((latest) => {
      if ((latest.generationCheckpoint?.cursor || "") !== checkpoint) {
        fail("生成检查点已改变，请读取最新项目后继续", "drama_generation_conflict", 409);
      }
      return { ...patchFor(latest), generationCheckpoint: { cursor: randomUUID() } };
    });
    if (!updated) fail("漫剧项目不存在", "drama_not_found", 404);
    return updated;
  };
  const next = (updated, nextStep, extra = {}) => ({
    ...Object.fromEntries(["idea", "style", "musicEnabled", "maxShotSeconds"].filter((key) => body[key] !== undefined).map((key) => [key, body[key]])),
    step: nextStep,
    incremental: true,
    unitCursor: updated.generationCheckpoint?.cursor || "",
    ...extra,
  });
  const pipeline = (stage, note) => ({ stage, note, updatedAt: new Date().toISOString() });
  const chapterResult = (updated, chapterId) => ({ project: updated, chapter: updated.chapters.find((chapter) => chapter.id === chapterId) });
  const countFor = () => project.textGeneration?.chapters?.done === false
    ? project.textGeneration.chapters.targetCount
    : bounded(body.chapterCount, project.textGeneration?.chapters?.targetCount || 6, 1, 60);
  const missingSeq = (chapters, count) => {
    const present = new Set(chapters.map((chapter) => chapter.seq));
    for (let seq = 1; seq <= count; seq++) if (!present.has(seq)) return seq;
    return 0;
  };

  if (step === "novel") {
    const state = project.textGeneration?.chapters;
    if (state?.done === false || (body.restart !== true && (state || project.chapters.length))) {
      return { project, ...(state?.done === false ? { next: next(project, "chapters", { chapterCount: state.targetCount }) } : {}) };
    }
    const count = countFor();
    const rewrite = body.restart === true;
    const data = await dramaAi.novelSetup({ idea, style, ...generation });
    const updated = await save((latest) => {
      unchanged(latest, project, ["synopsis"]);
      unchanged(latest.textGeneration || {}, project.textGeneration || {}, ["chapters"]);
      return {
        name: (!latest.name || latest.name === "未命名漫剧") && data.title ? data.title : latest.name,
        synopsis: data.synopsis || data.premise || latest.synopsis,
        settings: { style: latest.settings.style || style },
        textGeneration: { ...latest.textGeneration, chapters: { targetCount: count, done: false, nextSeq: 1, rewrite } },
        pipeline: pipeline("故事设定已保存", `逐章生成，共 ${count} 章`),
      };
    });
    return { project: updated, novel: data, next: next(updated, "chapters", { chapterCount: count, ...(rewrite ? { restart: true } : {}) }) };
  }

  if (step === "chapters") {
    const state = project.textGeneration?.chapters;
    if (body.restart !== true && !state && project.chapters.length && body.chapterCount === undefined) return { project, chapters: project.chapters };
    const count = countFor();
    // 未完成的重排只认持久游标，后续请求即便带着 restart 也不能回到第一章。
    const rewrite = state?.done === false ? state.rewrite === true : body.restart === true;
    const seq = rewrite ? (state?.done === false ? state.nextSeq || 1 : 1) : missingSeq(project.chapters, count);
    const target = project.chapters.find((item) => item.seq === seq);
    const chapter = seq && seq <= count ? await dramaAi.chapterOutline({ idea, synopsis: project.synopsis, style, seq, chapterCount: count, previousChapters: project.chapters.filter((item) => item.seq < seq), ...generation }) : null;
    const updated = await save((latest) => {
      unchanged(latest, project, ["synopsis"]);
      unchanged(latest.textGeneration || {}, project.textGeneration || {}, ["chapters"]);
      const chapters = [...latest.chapters];
      const index = chapters.findIndex((item) => item.seq === seq);
      if (chapter && index >= 0) {
        unchanged(chapters[index], target || {}, ["id", "title", "outline"]);
        // 重排仅更新章名和章纲，保留正文、H3 草案、状态与所有媒体关联。
        chapters[index] = { ...chapters[index], title: chapter.title, outline: chapter.outline };
      } else if (chapter) {
        if (target) fail("生成期间章节已删除，请读取最新项目后重试", "drama_generation_conflict", 409);
        const usedIds = new Set(chapters.map((item) => item.id));
        let chapterId = `ch-${seq}`;
        for (let suffix = 1; usedIds.has(chapterId); suffix++) chapterId = `ch-${seq}-${suffix}`;
        chapters.push({ ...chapter, id: chapterId, seq, content: "", h3Plan: [], status: "outlined" });
      }
      const nextSeq = rewrite ? seq + 1 : missingSeq(chapters, count) || count + 1;
      const done = nextSeq > count;
      return {
        chapters,
        textGeneration: { ...latest.textGeneration, chapters: { targetCount: count, done, nextSeq, rewrite } },
        pipeline: pipeline(done ? "章节已就绪" : "章节生成中", `已保存 ${nextSeq - 1}/${count} 章`),
      };
    });
    return { project: updated, chapters: updated.chapters, ...(updated.textGeneration.chapters.done ? {} : { next: next(updated, "chapters", { chapterCount: count }) }) };
  }

  if (step === "write") {
    const target = body.chapterId ? project.chapters.find((chapter) => chapter.id === body.chapterId)
      : project.chapters.find((chapter) => chapter.writing?.done === false || (chapter.outline && !chapter.content));
    if (!target) fail("没有待写的章节（都写完了，或章纲还空着）", "drama_no_pending_chapter");
    if (!target.outline) fail("这一章还没有章纲，先生成章节骨架", "drama_outline_required");
    // 显式选择已完成章节表示重写；恢复请求绝不清除已保存的前文。
    const resume = target.writing?.done === false;
    if (target.content && !resume && body.resume === true) return chapterResult(project, target.id);
    const targetWords = resume ? target.writing.targetWords : bounded(body.targetWords, 1200, 300, 6000);
    const totalParts = resume ? target.writing.totalParts : Math.ceil(targetWords / 400);
    const partIndex = resume ? target.writing.completedParts : 0;
    if (partIndex >= totalParts) fail("正文分段状态不完整，请检查保存的进度", "drama_writing_state_invalid");
    const content = await dramaAi.chapterPart({ idea, synopsis: project.synopsis, chapter: resume ? target : { ...target, content: "" }, context: dramas.chapterContext(id, target.id), targetWords, partIndex, totalParts, ...generation });
    if (!String(content || "").trim()) fail("模型没有返回正文段落", "drama_ai_empty_chapter", 502);
    const done = partIndex + 1 >= totalParts;
    const updated = await save((latest) => {
      const current = latest.chapters.find((chapter) => chapter.id === target.id);
      unchanged(current, target, ["content", "outline", "writing"]);
      const text = resume && current.content ? `${current.content}\n\n${content.trim()}` : content.trim();
      return {
        chapters: latest.chapters.map((chapter) => chapter.id === target.id ? {
          ...chapter, content: text, status: done ? "written" : "outlined",
          writing: { targetWords, completedParts: partIndex + 1, totalParts, done },
        } : chapter),
        pipeline: pipeline("章节正文", `第${target.seq}章已保存 ${partIndex + 1}/${totalParts} 段`),
      };
    });
    return { ...chapterResult(updated, target.id), ...(done ? {} : { next: next(updated, "write", { chapterId: target.id, targetWords, resume: true }) }) };
  }

  if (step === "h3plan") {
    const target = body.chapterId ? project.chapters.find((chapter) => chapter.id === body.chapterId)
      : project.chapters.find((chapter) => (chapter.content || chapter.outline) && (chapter.h3Generation?.done === false || !chapter.h3Plan?.length));
    if (!target) fail("没有待生成 H3 的章节，请先填写故事或选择章节", "drama_no_pending_chapter");
    if (target.writing?.done === false) fail("请先完成本章正文，再生成 H3 提示词", "drama_writing_incomplete");
    if (target.h3Generation?.done || (!target.h3Generation && target.h3Plan.length)) return { ...chapterResult(project, target.id), planned: target.h3Plan.length };
    if (target.h3Plan.length >= 24) fail("H3 草案已达 24 镜但尚未完成，请拆分章节后继续", "drama_h3_plan_limit");
    const targetShotCount = target.h3Generation?.targetShotCount ?? bounded(body.targetShotCount, 0, 0, 24);
    const plan = await dramaAi.h3PlanUnit({ chapter: target, assets: project.assets, style: [style, `项目实际画幅 ${project.settings.aspectRatio}；首帧 positive 与 H3 必须使用这一画幅，不沿用旧素材中的相反横竖构图。`].filter(Boolean).join("\n"), maxShotSeconds: body.maxShotSeconds || project.settings.maxShotSeconds, targetShotCount, musicEnabled: music, ...generation });
    // 模型确认既有草案已覆盖全章时只保存完成状态，不为取得 done 标记强行补拍尾镜。
    if (Array.isArray(plan.shots) && plan.shots.length === 0 && plan.done === true && target.h3Plan.length && target.h3Plan.every((shot) => isCompleteH3Prompt(shot.h3Prompt))) {
      const updated = await save((latest) => {
        const current = latest.chapters.find((chapter) => chapter.id === target.id);
        unchanged(current, target, ["h3Plan", "h3Generation", "content", "outline"]);
        return {
          chapters: latest.chapters.map((chapter) => chapter.id === target.id ? { ...chapter, h3Generation: { done: true, targetShotCount } } : chapter),
          pipeline: pipeline("H3 提示词已就绪", `第${target.seq}章 ${current.h3Plan.length} 镜已确认完整，未新增镜头`),
        };
      });
      return { ...chapterResult(updated, target.id), planned: target.h3Plan.length };
    }
    if (plan.shots?.length !== 1 || typeof plan.done !== "boolean" || !isCompleteH3Prompt(plan.shots[0].h3Prompt) || !String(plan.shots[0].positive || "").trim()) {
      fail("增量 H3 必须返回一镜完整提示词和完成标记", "drama_h3_plan_incomplete", 502);
    }
    const updated = await save((latest) => {
      const current = latest.chapters.find((chapter) => chapter.id === target.id);
      unchanged(current, target, ["h3Plan", "h3Generation", "content", "outline"]);
      const index = current.h3Plan.length;
      const usedIds = new Set(current.h3Plan.map((shot) => shot.id));
      let shotId = `${target.id}-draft-${index + 1}`.slice(0, 58);
      for (let suffix = 1; usedIds.has(shotId); suffix++) shotId = `draft-${index + 1}-${suffix}`;
      const shot = { ...plan.shots[0], id: shotId, chapterId: target.id, seq: index + 1, start: current.h3Plan.reduce((sum, item) => sum + item.duration, 0) };
      return {
        chapters: latest.chapters.map((chapter) => chapter.id === target.id ? { ...chapter, h3Plan: [...chapter.h3Plan, shot], h3Generation: { done: plan.done, targetShotCount } } : chapter),
        pipeline: pipeline(plan.done ? "H3 提示词已就绪" : "H3 提示词生成中", `第${target.seq}章已保存 ${index + 1} 镜`),
      };
    });
    const result = chapterResult(updated, target.id);
    if (!plan.done && result.chapter.h3Plan.length >= 24) fail("已保存 24 镜，但剧情尚未完成，请拆分章节；不能提前生成分镜", "drama_h3_plan_limit", 422, { saved: true, chapterId: target.id });
    return { ...result, planned: result.chapter.h3Plan.length, ...(plan.done ? {} : { next: next(updated, "h3plan", { chapterId: target.id, targetShotCount }) }) };
  }

  if (step === "assets") {
    const state = project.textGeneration?.assets;
    const hasAssets = DRAMA_ASSET_KINDS.some((kind) => project.assets[kind]?.length);
    if (body.restart === true && state?.done !== false) {
      const updated = await save((latest) => {
        unchanged(latest.textGeneration || {}, project.textGeneration || {}, ["assets"]);
        return {
          textGeneration: { ...latest.textGeneration, assets: { done: false, completedUnits: 0 } },
          pipeline: pipeline("素材抽取中", "保留已有素材，重新检查新增项"),
        };
      });
      return { project: updated, assets: updated.assets, next: next(updated, "assets") };
    }
    if (state?.done || (!state && hasAssets)) return { project, assets: project.assets };
    if ((state?.completedUnits || 0) >= 100) fail("素材生成已达 100 个单元且尚未完成，请检查已保存素材", "drama_assets_limit");
    const data = await dramaAi.assetUnit({ idea, synopsis: project.synopsis, chapters: project.chapters, style: [style, `项目实际画幅 ${project.settings.aspectRatio}；素材提示词不得自行改为其它画幅。人物定妆图只画该角色，不添加其他人物；场景空镜不包含人物。`].filter(Boolean).join("\n"), assets: project.assets, music, ...generation });
    if (typeof data.done !== "boolean" || (data.item && (!DRAMA_ASSET_KINDS.includes(data.kind) || !String(data.item.name || "").trim())) || (!data.done && !data.item) || (!music && data.kind === "musics")) {
      fail("素材单元必须返回一个有效素材或完成标记", "drama_asset_unit_invalid", 502);
    }
    const updated = await save((latest) => {
      unchanged(latest.textGeneration || {}, project.textGeneration || {}, ["assets"]);
      const assets = { ...latest.assets };
      if (data.item) {
        const list = [...assets[data.kind]];
        const duplicate = list.some((item) => item.name === data.item.name || (data.item.id && item.id === data.item.id));
        if (duplicate && !data.done) fail("模型重复返回已有素材，已保留原素材，请重试当前单元", "drama_asset_unit_duplicate", 502);
        if (!duplicate) {
          let assetId = data.item.id || `${data.kind}-${list.length + 1}`;
          for (let suffix = 1; list.some((item) => item.id === assetId); suffix++) assetId = `${data.kind}-${list.length + 1}-${suffix}`;
          list.push({ ...data.item, id: assetId });
        }
        assets[data.kind] = list;
      }
      return {
        assets,
        textGeneration: { ...latest.textGeneration, assets: { done: data.done, completedUnits: (state?.completedUnits || 0) + 1 } },
        pipeline: pipeline(data.done ? "素材已抽取" : "素材抽取中", `已保存 ${DRAMA_ASSET_KINDS.reduce((sum, kind) => sum + assets[kind].length, 0)} 项素材`),
      };
    });
    if (!data.done && updated.textGeneration.assets.completedUnits >= 100) fail("已保存 100 个素材单元但尚未完成，请检查素材后继续", "drama_assets_limit", 422, { saved: true });
    return { project: updated, assets: updated.assets, ...(data.done ? {} : { next: next(updated, "assets") }) };
  }

  if (step === "locks") {
    const locks = await dramaAi.locks({ assets: project.assets, idea, synopsis: project.synopsis, style, musicEnabled: music, ...generation });
    const updated = await save((latest) => {
      unchanged(latest, project, ["locks"]);
      return { locks, pipeline: pipeline("锁定表已就绪", `${locks.characters.length} 人 / ${locks.scenes.length} 场景`) };
    });
    return { project: updated, locks, audit: auditDramaProject(updated) };
  }

  const shots = body.chapterId ? project.shots.filter((shot) => shot.chapterId === body.chapterId) : project.shots;
  const target = shots.find((shot) => !isCompleteH3Prompt(shot.h3Prompt));
  if (!target) return { project, compiled: 0, missing: [], audit: auditDramaProject(project) };
  const result = await dramaAi.h3({ shots: [target], locks: project.locks, style, musicEnabled: music, batchSize: 1, ...generation });
  const h3Prompt = result.results?.find((item) => item.shotId === target.id)?.h3Prompt;
  if (!isCompleteH3Prompt(h3Prompt)) fail("该镜头没有生成完整的 H3 提示词", "drama_h3_incomplete", 502);
  const updated = await save((latest) => {
    unchanged(latest.shots.find((shot) => shot.id === target.id), target, ["h3Prompt", "positive", "dialogue", "duration", "refs"]);
    return { shots: latest.shots.map((shot) => shot.id === target.id ? { ...shot, h3Prompt } : shot), pipeline: pipeline("H3 提示词编译中", `已保存镜头 ${target.seq} 的提示词`) };
  });
  const missing = updated.shots.filter((shot) => (!body.chapterId || shot.chapterId === body.chapterId) && !isCompleteH3Prompt(shot.h3Prompt)).map((shot) => shot.id);
  return { project: updated, compiled: 1, missing, audit: auditDramaProject(updated), ...(missing.length ? { next: next(updated, "h3", body.chapterId ? { chapterId: body.chapterId } : {}) } : {}) };
}
