/**
 * AI 漫剧读取「短剧分镜 + MiniMax H3 提示词」规范的唯一入口。
 *
 * 规范正文只维护一份：prompts/skills/short-drama-h3-prompt/。
 * 这里按生成步骤裁剪章节 —— 分镜阶段需要「分镜表规范 / 语速计算」，
 * H3 编译阶段需要「六段式 / 人物三层加固」，锁定表阶段只需要锁定规则。
 * 把无关章节塞进同一个系统提示词会稀释真正要遵守的硬约束。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts", "skills", "short-drama-h3-prompt");
const SKILL_FILE = path.join(SKILL_DIR, "SKILL.md");
const TEMPLATE_FILE = path.join(SKILL_DIR, "references", "template.md");

export class DramaSkillError extends Error {
  constructor(message) {
    super(message);
    this.name = "DramaSkillError";
    this.status = 500;
    this.code = "missing_short_drama_skill";
  }
}

/** 每个阶段只保留会改变输出的章节。 */
const SKILL_DROP = {
  storyboard: new Set(["工作流程", "H3 六段式规范", "与 h3-prompt-writing skill 的关系", "模板文件"]),
  locks: new Set(["工作流程", "分镜表规范", "H3 六段式规范", "交付检查清单", "与 h3-prompt-writing skill 的关系", "模板文件"]),
  h3: new Set(["工作流程", "分镜表规范", "交付检查清单", "与 h3-prompt-writing skill 的关系", "模板文件"]),
};

const TEMPLATE_DROP = {
  storyboard: new Set(["二、H3 六段式提示词模板", "五、滤镜风格速查", "六、POV 第一人称模板要点"]),
  locks: new Set(["一、分镜表模板", "二、H3 六段式提示词模板", "三、气口与语速计算示例", "六、POV 第一人称模板要点"]),
  h3: new Set(["一、分镜表模板"]),
};

/** 只按二级标题切段，三级标题属于上一节。 */
function stripSections(markdown, drop) {
  const lines = String(markdown || "").split(/\r?\n/);
  const kept = [];
  let dropping = false;
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) dropping = drop.has(heading[1]);
    if (!dropping) kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const cache = new Map();

export function shortDramaSkillFor(stage = "storyboard") {
  const key = SKILL_DROP[stage] ? stage : "storyboard";
  if (cache.has(key)) return cache.get(key);
  try {
    const value = {
      skill: stripSections(fs.readFileSync(SKILL_FILE, "utf8"), SKILL_DROP[key]),
      template: stripSections(fs.readFileSync(TEMPLATE_FILE, "utf8"), TEMPLATE_DROP[key]),
    };
    cache.set(key, value);
    return value;
  } catch (error) {
    throw new DramaSkillError(`短剧 H3 规范文件缺失或无法读取：${SKILL_DIR}（${error.message}）`);
  }
}

/** 测试用：改了 skill 文件后强制重新读。 */
export function clearDramaSkillCache() {
  cache.clear();
}

function text(value, max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

/* ------------------------------ 系统提示词 ------------------------------ */

const COMMON = [
  "你是短剧分镜导演与 MiniMax H3 提示词编译师。",
  "下面给出的《短剧 H3 提示词生成规范》是本次任务的硬约束，优先级高于通用写作习惯。",
  "只输出一个 JSON 对象，不要 Markdown 代码块，不要解释，不要 JSON 之外的内容。",
];

export function buildLocksSystem({ style = "", musicEnabled = false } = {}) {
  const guide = shortDramaSkillFor("locks");
  return [
    ...COMMON,
    "本次任务类型：locks。",
    "本次任务：把已抽取的人物/场景/道具素材收敛成整剧唯一的【锁定表】。",
    "JSON 结构：",
    '{"pictureOrder":[{"index":1,"name":"素材名","kind":"characters|scenes|props","assetId":"素材 id"}],',
    ' "characters":[{"assetId":"","name":"","speakerId":"S1","outfitLock":"服装拆成部件，具体到领型/袖长/扣型/下装/袜子/鞋","hairLock":"发型+明确否定","voiceLock":"音色+语速区间","positionLock":"固定座位/站位与不离开的约束","faceNote":"面部特征"}],',
    ' "scenes":[{"assetId":"","name":"","layoutLock":"桌椅门窗与人物相对位置","lightLock":"时间/光线"}],',
    ' "props":[{"assetId":"","name":"","lock":"外观锁定"}]}',
    "规则：",
    "- pictureOrder 按 characters → scenes → props 的顺序统一编号，整剧固定；所有 Picture N 只能来自这里。",
    "- speakerId 从 S1 开始按人物顺序分配，整剧不得换人。",
    "- outfitLock / hairLock 必须具体，禁止「好看的衣服」「精致发型」这类空泛词；参考图服装需要替换时写明 EXPLICITLY NOT。",
    "- positionLock 必须写清相对桌子的方位和是否起身走动；多人场景用座位关系当空间锚点。",
    style ? `- 画面风格：${style}` : "",
    musicEnabled ? "" : "- 本剧不配背景音乐：不要生成 musics，不要写任何 BGM 提示词。",
    "",
    "《短剧 H3 提示词生成规范》：",
    guide.skill,
    guide.template,
  ].filter(Boolean).join("\n");
}

export function buildStoryboardSystem({ maxShotSeconds = 8, targetShotCount = 0, musicEnabled = false } = {}) {
  const guide = shortDramaSkillFor("storyboard");
  return [
    ...COMMON,
    "本次任务类型：storyboard。",
    "本次任务：把章节正文拆成可执行分镜，遵守规范里的语速与气口计算。",
    "JSON 结构：",
    '{"characters":[{"id":"char-1","name":"","role":"","appearance":"","prompt":"出图提示词","outfitLock":"","hairLock":"","voiceLock":"","speakerId":"S1","positionLock":""}],',
    ' "scenes":[{"id":"scene-1","name":"","description":"","prompt":"","layoutLock":"","lightLock":""}],',
    ' "props":[{"id":"prop-1","name":"","description":"","prompt":""}],',
    ' "shots":[{"id":"shot-1","title":"","duration":5,"start":0,',
    '   "shotType":"远景|全景|中景|近景|特写","cameraAngle":"平视|俯拍|仰拍|斜侧",',
    '   "storyBeat":"","actionProgression":"","dialogue":"台词，可为空",',
    '   "speakerId":"S1|空","speakingCharacterId":"说话人的 characters id|空",',
    '   "pauseSeconds":0.8,"actionSeconds":0,"pace":4.7,"positionLock":"",',
    '   "positive":"完整画面提示词","negative":"",',
    '   "videoMode":"图生视频|首尾帧|多参考图|文生视频|参考视频|视频延长",',
    '   "refs":{"characters":["char-1"],"scene":"scene-1","props":[]}}]}',
    "规则：",
    `- 每个镜头 duration 是 1-${maxShotSeconds} 的整数秒${targetShotCount ? `；镜头总数约 ${targetShotCount} 个` : ""}；start 从 0 开始按镜头顺序累加。`,
    "- 台词中的「——」是气口，每个约 0.8 秒；pauseSeconds 填本镜所有气口之和。",
    "- actionSeconds 填说话期间没有对白的纯动作时间；pace = 台词汉字数 ÷ (duration − pauseSeconds − actionSeconds)，保留一位小数。",
    "- 禁止 pace 超过 6 字/秒；台词塞不下就多拆镜头或多拆段，不要硬挤。",
    "- 每段第 4 秒前必须进入对话；纯动作/环境镜头不超过 3 秒。",
    "- 谁说话 speakingCharacterId 就填谁，并且这个人必须出现在 refs.characters 里；说话镜头锁这个人，不切别人。",
    "- 没说话的镜头 speakerId / speakingCharacterId 填空字符串，pauseSeconds / actionSeconds 填 0。",
    "- 每个出现人物的镜头，positive 里都要重复该人物锁定的服装与发型关键词；眼镜等配饰写 WORN THROUGHOUT。",
    "- 同一角色在不同镜头里的 appearance、outfitLock、hairLock、speakerId、positionLock 必须一致。",
    "- refs 只能引用你在 characters/scenes/props 中定义过的 id，不要编造。",
    musicEnabled ? "" : "- 本剧不配背景音乐：不要生成 musics 字段，不要在任何提示词里写 BGM。",
    "",
    "《短剧 H3 提示词生成规范》：",
    guide.skill,
    "",
    "《分镜表、语速计算示例与人物速查》：",
    guide.template,
  ].filter(Boolean).join("\n");
}

export function buildH3CompileSystem() {
  const guide = shortDramaSkillFor("h3");
  return [
    ...COMMON,
    "本次任务类型：h3。",
    "本次任务：把单个镜头 + 锁定表编译成可直接送 MiniMax H3 Ref2VA 的六段式提示词。",
    "JSON 结构：",
    '{"shotId":"","subject_definitions":"","summary":"","retention_analysis":"",',
    ' "detailed_description":"","overall_soundscape":"","non_diegetic_music":""}',
    "规则：",
    "- 字段名固定且顺序固定；台词用 <d>[Chinese]...</d>，说话人写成 <Subject N> (Sx)，气口处标注 (pause ~0.8s at ——)。",
    "- detailed_description 第一句写风格/滤镜，第二句大写强调服装锁定；每个出现人物的镜头重复服装关键词。",
    "- 参考图编号必须与锁定表 pictureOrder 完全一致，整剧统一。",
    "- 非画内音只写环境音与人物说话声；本流程不配 BGM，non_diegetic_music 固定填 N/A。",
    "- 说话镜头锁人，不要切到其他人；多人场景用局部中景，少用全景。",
    "",
    "《短剧 H3 提示词生成规范》：",
    guide.skill,
    "",
    "《六段式模板、人物与滤镜速查》：",
    guide.template,
  ].filter(Boolean).join("\n");
}

/* ------------------------------ 纯计算与校验 ------------------------------ */

/** 台词字数：汉字逐字计，连续拉丁词算一个字，标点不计。 */
export function countDialogueChars(dialogue) {
  const source = text(dialogue, 4000);
  const han = source.match(/[\u4e00-\u9fff]/g)?.length || 0;
  const latin = source.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9]+/g)?.length || 0;
  return han + latin;
}

/** 一个连续的破折号串算一个气口，每个 0.8 秒。 */
export function countPauseSeconds(dialogue) {
  const source = text(dialogue, 4000);
  return (source.match(/—{2,}/g)?.length || 0) * 0.8;
}

export function computePace({ duration = 0, dialogue = "", actionSeconds = 0, pauseSeconds } = {}) {
  const seconds = Math.max(0, Number(duration) || 0);
  const pauses = pauseSeconds === undefined ? countPauseSeconds(dialogue) : Math.max(0, Number(pauseSeconds) || 0);
  const action = Math.max(0, Number(actionSeconds) || 0);
  const speaking = seconds - pauses - action;
  const chars = countDialogueChars(dialogue);
  if (!chars || speaking <= 0) return 0;
  return Math.round((chars / speaking) * 10) / 10;
}

const H3_FIELDS = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];

export function isCompleteH3Prompt(value) {
  if (!value || typeof value !== "object") return false;
  return H3_FIELDS.every((field) => text(value[field], 100000).length > 0);
}

/** 送视频接口时按固定顺序拼接，避免模型/用户手改后字段乱序。 */
export function formatH3Prompt(h3) {
  if (!isCompleteH3Prompt(h3)) return "";
  return H3_FIELDS.map((field) => `${field}:\n${text(h3[field], 100000)}`).join("\n\n");
}

function issue(code, message, shotId = "") {
  return { code, message, shotId };
}

/** 分镜交付校验：只报硬伤，风格偏好不在这里判断。 */
export function validateStoryboard(board = {}, { maxShotSeconds = 60, locks = null } = {}) {
  const issues = [];
  const shots = Array.isArray(board.shots) ? board.shots : [];
  const characterIds = new Set((Array.isArray(board.characters) ? board.characters : []).map((item) => item?.id).filter(Boolean));
  const pictureIds = new Set((locks?.pictureOrder || []).map((item) => item?.assetId).filter(Boolean));
  let cursor = 0;
  for (const [index, shot] of shots.entries()) {
    const shotId = shot?.id || `shot-${index + 1}`;
    const duration = Math.max(0, Number(shot?.duration) || 0);
    if (!duration || duration > maxShotSeconds) issues.push(issue("bad_duration", `${shotId} 时长 ${duration}s 不在 1-${maxShotSeconds}s 内`, shotId));
    if (Math.abs(Number(shot?.start ?? cursor) - cursor) > 0.01) issues.push(issue("bad_start", `${shotId} 的 start 与镜头顺序不连续`, shotId));
    cursor += duration;

    const dialogue = String(shot?.dialogue || "");
    const pauses = countPauseSeconds(dialogue);
    if (pauses > 0 && Math.abs(Number(shot?.pauseSeconds || 0) - pauses) > 0.01) {
      issues.push(issue("pause_mismatch", `${shotId} 台词含 ${pauses}s 气口，pauseSeconds 应填 ${pauses}`, shotId));
    }
    const pace = computePace({ duration, dialogue, actionSeconds: shot?.actionSeconds, pauseSeconds: shot?.pauseSeconds });
    if (dialogue.trim() && (pace <= 0 || pace > 6)) {
      issues.push(issue("bad_pace", `${shotId} 实际语速 ${pace} 字/秒不可说，拆镜头或删台词`, shotId));
    }
    const speaker = text(shot?.speakingCharacterId, 64);
    if (speaker) {
      if (!characterIds.has(speaker)) issues.push(issue("unknown_speaker", `${shotId} 的说话人 ${speaker} 不在角色表中`, shotId));
      const refs = Array.isArray(shot?.refs?.characters) ? shot.refs.characters : [];
      if (!refs.includes(speaker)) issues.push(issue("speaker_not_in_frame", `${shotId} 说话镜头没有锁住说话人（镜头切到了别人）`, shotId));
      if (!text(shot?.speakerId, 16)) issues.push(issue("missing_speaker_id", `${shotId} 缺说话人 ID`, shotId));
    }
    for (const assetId of Array.isArray(shot?.refs?.characters) ? shot.refs.characters : []) {
      if (!characterIds.has(assetId)) issues.push(issue("unknown_ref", `${shotId} 引用了未定义角色 ${assetId}`, shotId));
    }
    if (locks && pictureIds.size) {
      const refs = [...(Array.isArray(shot?.refs?.characters) ? shot.refs.characters : []), shot?.refs?.scene, ...(Array.isArray(shot?.refs?.props) ? shot.refs.props : [])];
      for (const ref of refs) {
        if (ref && !pictureIds.has(ref)) issues.push(issue("ref_not_numbered", `${shotId} 引用了锁定表之外的素材 ${ref}`, shotId));
      }
    }
  }
  return issues;
}

/** 项目级交付校验：锁定表 + 分镜 + H3 六段式 + BGM。 */
export function auditDramaProject(project = {}) {
  const issues = [];
  const locks = project.locks || {};
  const characters = Array.isArray(locks.characters) ? locks.characters : [];
  const scenes = Array.isArray(locks.scenes) ? locks.scenes : [];
  if (!characters.length && (project.assets?.characters || []).length) issues.push(issue("locks_missing", "还没生成锁定表：人物服装/发型/音色/位置没有整剧锁死"));
  for (const item of characters) {
    for (const field of ["outfitLock", "hairLock", "voiceLock", "positionLock", "speakerId"]) {
      if (!text(item?.[field], 4000)) issues.push(issue("lock_incomplete", `角色「${item?.name || item?.assetId || "?"}」缺 ${field}`));
    }
  }
  for (const item of scenes) {
    if (!text(item?.layoutLock, 4000)) issues.push(issue("lock_incomplete", `场景「${item?.name || item?.assetId || "?"}」缺 layoutLock`));
  }
  if (project.settings?.musicEnabled !== false) issues.push(issue("bgm_enabled", "背景音乐未关闭：短剧规范默认无 BGM，只保留环境音"));

  const board = {
    characters: (Array.isArray(project.assets?.characters) ? project.assets.characters : []).map((asset) => ({ id: asset?.id })),
    shots: project.shots || [],
  };
  issues.push(...validateStoryboard(board, { maxShotSeconds: Math.max(1, Number(project.settings?.maxShotSeconds) || 60), locks }));
  for (const shot of Array.isArray(project.shots) ? project.shots : []) {
    if (!isCompleteH3Prompt(shot?.h3Prompt)) issues.push(issue("h3_incomplete", `${shot?.id || "?"} 缺完整的 H3 六段式提示词`, shot?.id));
    else if (text(shot.h3Prompt.non_diegetic_music, 200).toUpperCase() !== "N/A") {
      issues.push(issue("h3_bgm", `${shot?.id || "?"} 的 non_diegetic_music 不是 N/A`, shot?.id));
    }
  }
  return issues;
}
