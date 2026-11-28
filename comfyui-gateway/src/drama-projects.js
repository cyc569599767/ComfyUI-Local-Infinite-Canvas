/**
 * 「AI 漫剧」的服务端存储。
 *
 * 一个漫剧项目 = 小说原文 + 章节 + 分镜 + 素材库 + 成片。
 * 与 novel-projects / storyboard-projects 同构但独立存放，理由：
 * 漫剧是按「章」推进的分集式生产（每章一套分镜、每镜一套素材），
 * 合并进小说表会被章节正文撑爆，合并进分镜表又表达不了「章」这一层。
 *
 * 媒体本体不进这个文件：图片/视频/音频都存在浏览器 IndexedDB（storageKey），
 * 这里只记引用，否则一个项目的 JSON 会涨到几十 MB。
 */
import fsp from "node:fs/promises";
import path from "node:path";

import { nowIso, randomId, writeJsonAtomic } from "./util.js";

const FILE_NAME = "drama-projects.json";
const VERSION = 1;

const CHAPTER_STATUS = ["pending", "outlined", "written", "storyboarded", "producing", "done"];
export const DRAMA_ASSET_KINDS = ["characters", "scenes", "props", "audios", "musics"];
const SHOT_STATUS = ["idle", "queued", "running", "done", "failed", "cancelled"];
const VIDEO_MODES = ["图生视频", "首尾帧", "多参考图", "文生视频", "参考视频", "视频延长"];
const H3_FIELDS = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];
const LOCK_KINDS = ["characters", "scenes", "props"];

const MAX_CHAPTERS = 500;
const MAX_SHOTS = 800;
const MAX_ASSETS = 300;
const MAX_FILMS = 60;

function text(value, max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

/** 正文与提示词可能很长，单独放宽；截断会悄悄吞掉内容。 */
function longText(value, max = 200000) {
  return String(value ?? "").slice(0, max);
}

function oneOf(value, allowed, fallback) {
  const candidate = text(value, 64);
  return allowed.includes(candidate) ? candidate : fallback;
}

function positiveInt(value, fallback, min = 0, max = 999999) {
  const parsed = Math.trunc(Number(value));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function textList(value, max = 12, maxLength = 200) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => text(item, maxLength)).filter(Boolean).slice(0, max);
}

/** 章节：章纲与正文分开，分镜挂在章上（单章生成 → 单章出片）。 */
function normalizeChapter(raw, index, usedIds) {
  if (!raw || typeof raw !== "object") return null;
  const seq = positiveInt(raw.seq, index + 1, 1, MAX_CHAPTERS);
  let id = text(raw.id, 64) || `ch-${seq}`;
  if (usedIds.has(id)) id = `${id}-${seq}`;
  usedIds.add(id);
  const content = longText(raw.content ?? raw.novel);
  const outline = text(raw.outline, 6000);
  return {
    id,
    seq,
    title: text(raw.title, 200) || `第${seq}章`,
    outline,
    content,
    // H3 草案先于分镜落地；素材归一化后再校验其中引用。
    h3Plan: Array.isArray(raw.h3Plan) ? raw.h3Plan.slice(0, MAX_SHOTS) : [],
    ...(raw.writing && typeof raw.writing === "object" ? {
      writing: {
        targetWords: positiveInt(raw.writing.targetWords, 1200, 300, 6000),
        completedParts: positiveInt(raw.writing.completedParts, 0, 0, 15),
        totalParts: positiveInt(raw.writing.totalParts, 3, 1, 15),
        done: raw.writing.done === true,
      },
    } : {}),
    ...(raw.h3Generation && typeof raw.h3Generation === "object" ? {
      h3Generation: {
        done: raw.h3Generation.done === true,
        targetShotCount: positiveInt(raw.h3Generation.targetShotCount, 0, 0, 24),
      },
    } : {}),
    status: raw.writing?.done === false ? "outlined" : oneOf(raw.status, CHAPTER_STATUS, content ? "written" : outline ? "outlined" : "pending"),
    shotCount: positiveInt(raw.shotCount, 0, 0, MAX_SHOTS),
    error: text(raw.error, 400),
  };
}

/** 短剧 H3 六段式：缺字段就当没编译，不让半截提示词混进出片链路。 */
function normalizeH3Prompt(raw, allowPartial = false) {
  if (!raw || typeof raw !== "object") return null;
  const prompt = {};
  for (const field of H3_FIELDS) {
    const value = String(raw[field] ?? "").trim();
    if (!value && !allowPartial) return null;
    prompt[field] = value.slice(0, 60000);
  }
  return prompt;
}

/** 无任务 ID 的旧镜头不补造续查记录；配置白名单避免渠道密钥落盘。 */
function normalizeVideoTask(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(raw.id) || raw.provider !== "openai" || !text(raw.model, 200)) return undefined;
  const config = raw.config;
  if (!config || typeof config !== "object" || !text(config.baseUrl, 2048)) return undefined;
  return {
    id: raw.id,
    provider: "openai",
    model: text(raw.model, 200),
    status: oneOf(raw.status, ["pending", "running", "cancelling", "completed", "failed", "cancelled"], "pending"),
    config: {
      baseUrl: text(config.baseUrl, 2048),
      videoSeconds: text(config.videoSeconds, 16),
      videoMode: text(config.videoMode, 32),
      size: text(config.size, 64),
      vquality: text(config.vquality, 32),
      ...(["first", "last", "both"].includes(config.frameMode) ? { frameMode: config.frameMode } : {}),
    },
    createdAt: text(raw.createdAt, 40),
    ...(raw.error ? { error: text(raw.error, 400) } : {}),
  };
}

/** 单个分镜。字段名对齐故事分镜导演台，导出/互通时不用再做一层映射。 */
function normalizeShot(raw, index, usedIds, chapterIds, assetIds) {
  if (!raw || typeof raw !== "object") return null;
  let id = text(raw.id, 64) || `shot-${index + 1}`;
  if (usedIds.has(id)) id = `${id}-${index + 1}`;
  usedIds.add(id);
  const positive = text(raw.positive ?? raw.prompt, 4000);
  if (!positive && !text(raw.title, 160)) return null;
  const refs = raw.refs && typeof raw.refs === "object" ? raw.refs : {};
  const keepRefs = (list, allowed) => textList(list).filter((ref) => !allowed.size || allowed.has(ref));
  return {
    id,
    chapterId: chapterIds.has(text(raw.chapterId, 64)) ? text(raw.chapterId, 64) : "",
    seq: positiveInt(raw.seq, index + 1, 1, MAX_SHOTS),
    title: text(raw.title, 160) || `镜头 ${index + 1}`,
    duration: positiveInt(raw.duration, 5, 1, 60),
    shotType: text(raw.shotType ?? raw.shot_type, 64),
    cameraAngle: text(raw.cameraAngle ?? raw.camera_angle, 64),
    storyBeat: text(raw.storyBeat ?? raw.story_beat, 900),
    actionProgression: text(raw.actionProgression ?? raw.action_progression, 900),
    dialogue: text(raw.dialogue, 900),
    positive,
    negative: text(raw.negative, 2000),
    videoMode: oneOf(raw.videoMode ?? raw.video_mode, VIDEO_MODES, "图生视频"),
    // 短剧 H3 规范字段：整段内的绝对起点、说话人和语速气口。
    start: positiveInt(raw.start, 0, 0, 86400),
    speakerId: text(raw.speakerId, 16),
    speakingCharacterId: text(raw.speakingCharacterId, 64),
    pauseSeconds: Math.max(0, Math.min(60, Number(raw.pauseSeconds) || 0)),
    actionSeconds: Math.max(0, Math.min(60, Number(raw.actionSeconds) || 0)),
    pace: Math.max(0, Math.min(20, Number(raw.pace) || 0)),
    positionLock: text(raw.positionLock, 2000),
    ...(raw.continuity && typeof raw.continuity === "object" && !Array.isArray(raw.continuity) ? {
      continuity: {
        openingState: text(raw.continuity.openingState, 6000),
        closingState: text(raw.continuity.closingState, 6000),
        screenDirection: text(raw.continuity.screenDirection, 6000),
      },
    } : {}),
    h3Prompt: normalizeH3Prompt(raw.h3Prompt),
    refs: {
      characters: keepRefs(refs.characters, assetIds.characters),
      scene: text(refs.scene, 120),
      props: keepRefs(refs.props, assetIds.props),
    },
    imageStorageKey: text(raw.imageStorageKey, 512),
    imageUrl: text(raw.imageUrl, 2048),
    videoStorageKey: text(raw.videoStorageKey, 512),
    videoUrl: text(raw.videoUrl, 2048),
    ...(normalizeVideoTask(raw.videoTask) ? { videoTask: normalizeVideoTask(raw.videoTask) } : {}),
    status: oneOf(raw.status, SHOT_STATUS, "idle"),
    error: text(raw.error, 400),
  };
}

/** 素材：人物/场景/道具/配音/配乐共用一套形状，kind 区分表。 */
function normalizeAsset(raw, index, kind) {
  if (!raw || typeof raw !== "object") return null;
  const name = text(raw.name, 120);
  const prompt = text(raw.prompt ?? raw.image_prompt, 3000);
  if (!name && !prompt) return null;
  return {
    id: text(raw.id, 64) || `${kind}-${index + 1}`,
    name: name || `${kind}-${index + 1}`,
    kind,
    description: text(raw.description ?? raw.appearance, 2000),
    prompt,
    voice: text(raw.voice, 200),
    url: text(raw.url, 2048),
    storageKey: text(raw.storageKey, 512),
    status: oneOf(raw.status ?? "idle", SHOT_STATUS, "idle"),
    updatedAt: text(raw.updatedAt, 40) || nowIso(),
  };
}

function normalizeFilm(raw, index) {
  if (!raw || typeof raw !== "object") return null;
  const url = text(raw.url, 2048);
  const storageKey = text(raw.storageKey, 512);
  if (!url && !storageKey) return null;
  return {
    id: text(raw.id, 64) || `film-${index + 1}`,
    title: text(raw.title, 200) || `成片 ${index + 1}`,
    chapterIds: textList(raw.chapterIds, 200, 64),
    shotCount: positiveInt(raw.shotCount, 0, 0, MAX_SHOTS),
    duration: positiveInt(raw.duration, 0, 0, 86400),
    url,
    storageKey,
    createdAt: text(raw.createdAt, 40) || nowIso(),
  };
}

/**
 * 整剧锁定表：人物服装/发型/音色/位置、场景布局、统一参考图编号。
 * 按 assetId 去重，避免两次生成锁定表时同一角色出现两条互相冲突的锁定。
 */
function normalizeLockSheet(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const unique = (list, key = "assetId") => {
    const seen = new Set();
    return (Array.isArray(list) ? list : [])
      .map((item) => (item && typeof item === "object" ? item : null))
      .filter((item) => {
        const id = text(item[key], 64);
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
  };
  const characters = unique(source.characters).map((item) => ({
    assetId: text(item.assetId, 64),
    name: text(item.name, 120),
    speakerId: text(item.speakerId, 16),
    outfitLock: text(item.outfitLock, 6000),
    hairLock: text(item.hairLock, 3000),
    voiceLock: text(item.voiceLock, 3000),
    positionLock: text(item.positionLock, 3000),
    faceNote: text(item.faceNote, 3000),
  }));
  const scenes = unique(source.scenes).map((item) => ({
    assetId: text(item.assetId, 64),
    name: text(item.name, 120),
    layoutLock: text(item.layoutLock, 6000),
    lightLock: text(item.lightLock, 3000),
  }));
  const props = unique(source.props).map((item) => ({
    assetId: text(item.assetId, 64),
    name: text(item.name, 120),
    lock: text(item.lock, 3000),
  }));
  // pictureOrder 的 index 以 1 起、不得重复；找不到 assetId 的条目直接丢掉。
  const usedIndex = new Set();
  const pictureOrder = (Array.isArray(source.pictureOrder) ? source.pictureOrder : [])
    .map((item) => ({
      index: positiveInt(item?.index, 0, 1, 999),
      name: text(item?.name, 120),
      kind: LOCK_KINDS.includes(text(item?.kind, 32)) ? text(item.kind, 32) : "props",
      assetId: text(item?.assetId, 64),
    }))
    .filter((item) => item.assetId && item.index && !usedIndex.has(item.index) && usedIndex.add(item.index))
    .sort((a, b) => a.index - b.index)
    .slice(0, MAX_ASSETS);
  return { pictureOrder, characters, scenes, props, updatedAt: text(source.updatedAt, 40) || nowIso() };
}

function normalizeSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    style: text(source.style, 400),
    // 短剧以竖屏投放为主，规范默认 9:16；横屏需显式指定。
    aspectRatio: oneOf(source.aspectRatio, ["16:9", "9:16", "1:1", "4:3", "3:4"], "9:16"),
    // 540p 也留着：总有人只想快速看一遍节奏。图像侧会自动抬到最小可用像素。
    resolution: oneOf(source.resolution, ["540p", "720p", "768p", "1080p"], "768p"),
    maxShotSeconds: positiveInt(source.maxShotSeconds, 8, 1, 60),
    // 短剧 H3 规范默认无 BGM，只保留环境音；显式开启才生成配乐。
    musicEnabled: source.musicEnabled === true,
    imageModel: text(source.imageModel, 120) || "image-qwen21",
    videoModel: text(source.videoModel, 120) || "video-h3-ref2va",
    engine: source.engine === "cloud" ? "cloud" : "local",
  };
}

function normalizeProject(raw, { create = false } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const now = nowIso();
  const name = text(raw.name, 160);
  const idea = text(raw.idea, 20000);
  const id = text(raw.id, 64) || (create ? randomId("dr_") : "");
  if (!id) return null;
  if (create && !name && !idea) return null;

  const usedChapterIds = new Set();
  const chapters = (Array.isArray(raw.chapters) ? raw.chapters : [])
    .map((item, index) => normalizeChapter(item, index, usedChapterIds))
    .filter(Boolean)
    .sort((a, b) => a.seq - b.seq)
    .slice(0, MAX_CHAPTERS);

  const assetsIn = raw.assets && typeof raw.assets === "object" ? raw.assets : {};
  const assets = {};
  for (const kind of DRAMA_ASSET_KINDS) {
    assets[kind] = (Array.isArray(assetsIn[kind]) ? assetsIn[kind] : [])
      .map((item, index) => normalizeAsset(item, index, kind))
      .filter(Boolean)
      .slice(0, MAX_ASSETS);
  }
  const assetIds = {
    characters: new Set(assets.characters.map((item) => item.id)),
    props: new Set(assets.props.map((item) => item.id)),
  };

  // 分镜总数封顶 800：再多就说明项目该拆了，一次渲染全量列表会卡死页面。
  const usedShotIds = new Set();
  const chapterIds = new Set(chapters.map((item) => item.id));
  const shots = (Array.isArray(raw.shots) ? raw.shots : [])
    .map((item, index) => normalizeShot(item, index, usedShotIds, chapterIds, assetIds))
    .filter(Boolean)
    .slice(0, MAX_SHOTS);

  return {
    id,
    version: VERSION,
    name: name || "未命名漫剧",
    idea,
    synopsis: text(raw.synopsis, 4000),
    settings: normalizeSettings(raw.settings),
    ...(raw.textGeneration && typeof raw.textGeneration === "object" ? {
      textGeneration: {
        ...(raw.textGeneration.chapters ? { chapters: {
          targetCount: positiveInt(raw.textGeneration.chapters.targetCount, 6, 1, 60),
          done: raw.textGeneration.chapters.done === true,
          ...(raw.textGeneration.chapters.nextSeq !== undefined ? { nextSeq: positiveInt(raw.textGeneration.chapters.nextSeq, 1, 1, 61) } : {}),
          ...(raw.textGeneration.chapters.rewrite !== undefined ? { rewrite: raw.textGeneration.chapters.rewrite === true } : {}),
        } } : {}),
        ...(raw.textGeneration.assets ? { assets: {
          done: raw.textGeneration.assets.done === true,
          completedUnits: positiveInt(raw.textGeneration.assets.completedUnits, 0, 0, 100),
        } } : {}),
      },
    } : {}),
    ...(raw.generationCheckpoint && typeof raw.generationCheckpoint === "object" ? {
      generationCheckpoint: { cursor: text(raw.generationCheckpoint.cursor, 64) },
    } : {}),
    chapters: chapters.map((chapter) => {
      const planIds = new Set();
      const h3Plan = chapter.h3Plan.map((item, index) => {
        const shot = normalizeShot({ ...item, chapterId: chapter.id }, index, planIds, chapterIds, assetIds);
        // 编辑中的空字段仍属于草案，不得静默删除整镜或其它五段内容。
        return shot ? { ...shot, h3Prompt: normalizeH3Prompt(item.h3Prompt, true) } : null;
      }).filter(Boolean);
      return { ...chapter, h3Plan, shotCount: shots.filter((shot) => shot.chapterId === chapter.id).length };
    }),
    shots,
    assets,
    locks: normalizeLockSheet(raw.locks),
    films: (Array.isArray(raw.films) ? raw.films : []).map(normalizeFilm).filter(Boolean).slice(0, MAX_FILMS),
    pipeline: {
      stage: text(raw.pipeline?.stage, 60),
      note: text(raw.pipeline?.note, 600),
      updatedAt: text(raw.pipeline?.updatedAt, 40) || "",
    },
    createdAt: text(raw.createdAt, 40) || now,
    updatedAt: now,
  };
}

export function createDramaStore({ dataDir, logger } = {}) {
  const file = path.join(dataDir, FILE_NAME);
  let projects = [];
  let persistQueue = Promise.resolve();

  async function load() {
    try {
      const raw = JSON.parse(await fsp.readFile(file, "utf8"));
      // 坏条目不能拖垮整个列表；逐个校验，跳过不合法的。
      projects = (Array.isArray(raw?.projects) ? raw.projects : []).map((item) => normalizeProject(item)).filter(Boolean);
    } catch {
      // 首次运行，或文件还没生成。
    }
  }

  // 候选快照在队列内基于最后一次成功提交构建；写盘成功前不暴露进度。
  function transaction(change) {
    const write = persistQueue.then(async () => {
      const { next, result } = change();
      if (next) {
        await writeJsonAtomic(file, { version: VERSION, updatedAt: nowIso(), projects: next });
        projects = next;
      }
      return result;
    });
    persistQueue = write.catch((error) => logger?.warn?.(`保存漫剧项目失败：${error.message}`));
    return write;
  }

  function persist() {
    return transaction(() => ({ next: projects }));
  }

  /** 列表只给摘要：正文和分镜提示词加起来能到几 MB，一屏全带上会卡。 */
  function list() {
    return projects
      .map((item) => {
        const shotTotal = item.shots.length;
        const shotDone = item.shots.filter((shot) => shot.status === "done" && (shot.videoStorageKey || shot.videoUrl)).length;
        return {
          id: item.id,
          name: item.name,
          synopsis: item.synopsis.slice(0, 120) || item.idea.slice(0, 120),
          style: item.settings.style,
          aspectRatio: item.settings.aspectRatio,
          resolution: item.settings.resolution,
          musicEnabled: item.settings.musicEnabled === true,
          chapterCount: item.chapters.length,
          chapterWritten: item.chapters.filter((chapter) => chapter.content && chapter.writing?.done !== false).length,
          shotCount: shotTotal,
          shotVideoCount: shotDone,
          filmCount: item.films.length,
          coverKey: item.shots.find((shot) => shot.imageStorageKey || shot.imageUrl)?.imageStorageKey || "",
          coverUrl: item.shots.find((shot) => shot.imageUrl)?.imageUrl || "",
          stage: item.pipeline.stage,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        };
      })
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  function get(id) {
    const found = projects.find((item) => item.id === id);
    return found ? JSON.parse(JSON.stringify(found)) : null;
  }

  async function create(input = {}) {
    const project = normalizeProject({ ...input, createdAt: nowIso() }, { create: true });
    if (!project) throw new Error("漫剧名和故事想法至少填一个");
    await transaction(() => ({ next: [project, ...projects] }));
    logger?.info?.(`已创建漫剧项目：${project.name}`);
    return JSON.parse(JSON.stringify(project));
  }

  /**
   * 局部更新。
   *
   * 只覆盖传进来的字段：改素材不该顺手把已经写好的正文清空。
   * chapters / shots / assets 是整表替换语义——面板里改一行就回传整表，
   * 逐条 diff 在服务端做反而容易漏字段。
   */
  async function update(id, patch = {}) {
    return transaction(() => {
      const index = projects.findIndex((item) => item.id === id);
      if (index < 0) return { result: null };
      const current = projects[index];
      // 生成回调也在事务内检查游标并合并，避免排队时覆盖已提交的编辑。
      const changes = typeof patch === "function" ? patch(JSON.parse(JSON.stringify(current))) : patch;
      const merged = normalizeProject({
        ...current,
        ...changes,
        id: current.id,
        createdAt: current.createdAt,
        updatedAt: nowIso(),
        settings: changes.settings ? { ...current.settings, ...changes.settings } : current.settings,
        assets: changes.assets ? { ...current.assets, ...changes.assets } : current.assets,
        locks: changes.locks ? { ...current.locks, ...changes.locks } : current.locks,
        pipeline: changes.pipeline ? { ...current.pipeline, ...changes.pipeline } : current.pipeline,
        textGeneration: changes.textGeneration ? { ...current.textGeneration, ...changes.textGeneration } : current.textGeneration,
      });
      const next = projects.map((item, position) => position === index ? merged : item);
      return { next, result: JSON.parse(JSON.stringify(merged)) };
    });
  }

  async function remove(id) {
    return transaction(() => {
      const next = projects.filter((item) => item.id !== id);
      return next.length === projects.length ? { result: false } : { next, result: true };
    });
  }

  /** 生成上下文：给 AI 交代清楚「这是第几章、前面发生了什么」。 */
  function chapterContext(id, chapterId, { maxChars = 8000 } = {}) {
    const project = projects.find((item) => item.id === id);
    if (!project) return "";
    const chapter = project.chapters.find((item) => item.id === chapterId);
    const lines = [];
    if (project.idea) lines.push(`故事设定：${project.idea.slice(0, 3000)}`);
    if (project.synopsis) lines.push(`梗概：${project.synopsis}`);
    if (project.settings.style) lines.push(`画面风格：${project.settings.style}`);
    // 分镜必须照着锁定表写，否则人物服装/位置会每章重抽一次。
    const locks = project.locks || {};
    if (Array.isArray(locks.characters) && locks.characters.length) {
      lines.push(
        `人物锁定（整剧固定，不得改写）：\n${locks.characters
          .map((item) => `${item.name || item.assetId} (${item.speakerId || "?"})：服装 ${item.outfitLock || "未锁"}；发型 ${item.hairLock || "未锁"}；音色 ${item.voiceLock || "未锁"}；位置 ${item.positionLock || "未锁"}`)
          .join("\n")}`,
      );
    }
    if (Array.isArray(locks.pictureOrder) && locks.pictureOrder.length) {
      lines.push(`参考图编号（整剧统一）：${locks.pictureOrder.map((item) => `Picture ${item.index}=${item.name}`).join("；")}`);
    }
    if (!chapter) return lines.join("\n\n");
    const previous = project.chapters.filter((item) => item.seq < chapter.seq && item.content).slice(-3);
    if (previous.length) {
      lines.push(
        `前情（最近 ${previous.length} 章结尾）：\n${previous
          .map((item) => `【第${item.seq}章 ${item.title}】${item.content.slice(-Math.floor(maxChars / previous.length))}`)
          .join("\n")}`,
      );
    }
    return lines.join("\n\n");
  }

  return { load, list, get, create, update, remove, chapterContext, persist, DRAMA_ASSET_KINDS };
}
