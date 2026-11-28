/**
 * 「AI 漫剧」的 AI 生成。
 *
 * 三件事：
 * 1) 小说层：故事想法 → 书名/梗概/章节章纲，再按章写正文；
 * 2) 素材层：从故事里抽人物/场景/道具，带可直接出图的提示词；
 * 3) 分镜层：单章正文 → 该章的分镜表（每镜带完整画面提示词）。
 *
 * 走和「卷轴 / 分镜导演台」同一条本地 llama.cpp 链路：本项目默认只有本地
 * ComfyUI 渠道，它没有 /v1/chat/completions，要求云端 key 等于把功能锁死。
 * 云端只在显式 engine=cloud 时使用。
 */
import { setTimeout as delay } from "node:timers/promises";
import { cloudChat } from "./prompt-optimizer.js";
import { resolveLocalLlmModel } from "./local-llm.js";
import { buildH3CompileSystem, buildLocksSystem, buildStoryboardSystem, computePace, countDialogueChars, countPauseSeconds, isCompleteH3Prompt } from "./drama-skill.js";

const MAX_IDEA_CHARS = 12000;
const MAX_CONTEXT_CHARS = 12000;
const MAX_SHOTS_PER_CHAPTER = 24;
const VIDEO_MODES = ["图生视频", "首尾帧", "多参考图", "文生视频", "参考视频", "视频延长"];

export class DramaAiError extends Error {
  constructor(message, { status = 502, code = "drama_ai_failed", details } = {}) {
    super(message);
    this.name = "DramaAiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function text(value, max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

function unitText(value, max, code) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new DramaAiError("单项输出缺少非空文本或超过字段长度限制，请精简后完整输出", { code });
  }
  return value.trim();
}

function duplicateKey(value) {
  return String(value || "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
}

/**
 * 本次生成用哪条引擎。
 *
 * 优先级：请求体显式 engine > 项目设置 > local。
 * 「显式 local 也要生效」是关键：只认 "cloud" 的话，项目设置存了 cloud 时
 * 用户在面板上切回本地会被悄悄顶成云端，等于选择器失灵。
 */
export function resolveDramaEngine(requested, settingsEngine) {
  const value = String(requested || "").trim().toLowerCase();
  if (value === "cloud" || value === "local") return value;
  return String(settingsEngine || "").trim().toLowerCase() === "cloud" ? "cloud" : "local";
}

function positiveInt(value, fallback, min, max) {
  const parsed = Math.trunc(Number(value));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** 只移除正文之前的思考区，不改写 JSON 字符串里的同名标签。 */
function answerText(content) {
  let raw = String(content || "").trim();
  while (/^<(think|analysis)>/i.test(raw)) {
    const tag = /^<(think|analysis)>/i.exec(raw)[1];
    const close = new RegExp(`</${tag}>`, "i").exec(raw);
    if (!close) return "";
    raw = raw.slice(close.index + close[0].length).trim();
  }
  return raw;
}

/** 仅容忍字符串之外的尾逗号，不猜引号、不补写模型未生成的剧情。 */
function parseJsonObject(source) {
  let cleaned = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "," && /^\s*[}\]]/.test(source.slice(index + 1))) continue;
    cleaned += char;
  }
  try {
    const value = JSON.parse(cleaned);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function hasExpectedArray(data, expectedKey) {
  return !expectedKey || (Array.isArray(expectedKey) ? expectedKey : [expectedKey]).some((key) => Array.isArray(data[key]));
}

/** 遍历完整对象而非只取第一个括号或代码块，跳过前言/示例。 */
function extractJson(content, expectedKey) {
  const raw = answerText(content);
  const candidates = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1]);
  candidates.push(raw);
  for (const candidate of candidates) {
    let start = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = 0; index < candidate.length; index += 1) {
      const char = candidate[index];
      if (start < 0) {
        if (char !== "{") continue;
        start = index;
      }
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}" && --depth === 0) {
        const parsed = parseJsonObject(candidate.slice(start, index + 1));
        if (parsed && hasExpectedArray(parsed, expectedKey)) return parsed;
        start = -1;
      }
    }
  }
  return null;
}

/**
 * 抢救被截断的 JSON。
 *
 * 本地 9B 模型的 max_tokens 上限是 4096，章节一多或镜头一多就会在半句话处被硬切，
 * 括号不闭合、parse 必然失败。前面已经完整输出的部分是真的，按栈补齐括号救回来，
 * 远好过让用户重跑再被切一次。
 */
function salvageTruncatedJson(raw) {
  const source = String(raw || "");
  const start = source.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let lastComplete = -1;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth >= 1) lastComplete = index;
      if (depth === 0) return null;
    }
  }
  if (lastComplete < 0) return null;
  let body = source.slice(start, lastComplete + 1);
  const stack = [];
  inString = false;
  escaped = false;
  for (const char of body) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") stack.push("}");
    else if (char === "[") stack.push("]");
    else if (char === "}" || char === "]") stack.pop();
  }
  // 最多补 8 层，防止病态输入。
  body += stack.slice(-8).reverse().join("");
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function readJson(content, code, expectedKey) {
  const parsed = extractJson(content, expectedKey);
  if (parsed) return { data: parsed, truncated: false };
  const salvaged = salvageTruncatedJson(answerText(content));
  if (salvaged && hasExpectedArray(salvaged, expectedKey)) return { data: salvaged, truncated: true };
  throw new DramaAiError("模型没有返回可解析的结构化内容", {
    status: 502,
    code,
    // 不把原始故事、推理文本或上游回显写进错误/日志。
    details: { contentChars: String(content || "").length },
  });
}

/* ------------------------------ 提示词 ------------------------------ */

const BASE_RULES = [
  "你是漫剧（竖屏/横屏连载短动画）的编剧与导演，负责把故事拆成可生产的章节与镜头。",
  "输出必须是简体中文，具体、可拍，不写空泛的形容词。",
];

function novelPrompt(idea, chapterCount, style) {
  return {
    system: [
      ...BASE_RULES,
      "本次只写【故事设定 + 章节骨架】。只输出一个 JSON 对象，不要 Markdown 代码块，不要解释。",
      'JSON 结构：{"title":"剧名","premise":"一句话核心设定","synopsis":"200-400 字故事梗概：主角处境、核心冲突、走向",',
      ` "chapters":[{"seq":1,"title":"章名","outline":"本章纲要：目标 / 阻碍 / 变化 / 章末钩子"}]}`,
      `章节数：${chapterCount} 章以内，seq 从 1 连续递增。`,
      style ? `画面风格参考：${style}` : "",
      "- 每章 outline 必须包含四要素，缺一个都不合格。",
      "- 章与章之间要有承接，章末钩子要真实勾人，不要用「欲知后事如何」这种套话。",
    ].filter(Boolean).join("\n"),
    userText: `故事想法：\n${text(idea, MAX_IDEA_CHARS)}`,
  };
}

function chaptersPrompt(idea, synopsis, chapterCount, style) {
  return {
    system: [
      ...BASE_RULES,
      "本次只写【章节骨架】。只输出一个 JSON 对象，不要解释。",
      `JSON 结构：{"chapters":[{"seq":1,"title":"章名","outline":"本章纲要：目标 / 阻碍 / 变化 / 章末钩子"}]}`,
      `章节数：${chapterCount} 章以内，seq 从 1 连续递增。`,
      style ? `画面风格参考：${style}` : "",
    ].filter(Boolean).join("\n"),
    userText: [`故事想法：\n${text(idea, MAX_IDEA_CHARS)}`, synopsis ? `故事梗概：\n${synopsis}` : ""].filter(Boolean).join("\n\n"),
  };
}

function chapterBodyPrompt({ idea, synopsis, chapter, context, targetWords }) {
  return {
    system: [
      ...BASE_RULES,
      "本次只写【一章正文】。直接输出正文，不要标题、不要 JSON、不要解释。",
      `目标长度约 ${targetWords} 字（可浮动，但不要写成梗概）。`,
      "要求：",
      "- 严格围绕本章章纲的四要素展开，不要写到别的章节去。",
      "- 对白有身份感，场景描写服务于情绪，不堆砌。",
      "- 章末留钩子，不要用「欲知后事如何」这类套话。",
    ].join("\n"),
    userText: [
      idea ? `故事想法：\n${text(idea, 4000)}` : "",
      synopsis ? `故事梗概：\n${synopsis}` : "",
      `本章（第${chapter.seq}章《${chapter.title}》）章纲：\n${chapter.outline}`,
      context ? `前情参考：\n${context}` : "",
    ].filter(Boolean).join("\n\n"),
  };
}

/**
 * 分镜系统提示词直接由短剧规范拼装，不再手写一份平行规则。
 * 规范改了，分镜生成跟着改，避免代码里的旧约束覆盖新规范。
 */
function storyboardPrompt(maxShotSeconds, targetShotCount, { musicEnabled = false } = {}) {
  return {
    system: buildStoryboardSystem({ maxShotSeconds, targetShotCount, musicEnabled }),
  };
}

function locksPrompt({ style = "", musicEnabled = false } = {}) {
  return { system: buildLocksSystem({ style, musicEnabled }) };
}

function h3CompilePrompt() {
  return { system: buildH3CompileSystem() };
}

const H3_PLAN_FIELDS = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];

/** 只识别明确发声标记或已知人物的冒号引语，不把物品名称、标牌等引号当对白。 */
function explicitSourceDialogue(body, characters) {
  const names = characters.map((item) => item.name).filter(Boolean).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const speech = "(?:说道|(?<![小传假学])说|问道|问|回答道|回答|答道|喊道|喊|叫道|低语|嘀咕)";
  const quote = '(?:“([^”]+)”|"([^"\\n]+)"|「([^」]+)」|『([^』]+)』|‘([^’]+)’)';
  const speakers = names.length ? `(?:${names.join("|")}|她|他|他们|她们)` : "(?:她|他|他们|她们)";
  const marker = `${speech}\\s*[：:]?\\s*${quote}${names.length ? `|(?:${names.join("|")})\\s*[：:]\\s*${quote}` : ""}|${quote}\\s*[，,]?\\s*${speakers}(?:轻声|低声|大声|接着|继续|又)?${speech}|${speech}\\s*[：:]\\s*([^“”\"「」『』‘’\\n。！？!?]+[。！？!?])`;
  return [...body.matchAll(new RegExp(marker, "gu"))].map((match) => match.slice(1).find((part) => part !== undefined));
}

/** 检查真正的发声标签，而不是在英文旁白里搜索台词子串。 */
function validateH3Dialogue(h3Prompt, dialogue, speakerId, fail) {
  const subjects = new Set(h3Prompt.subject_definitions.match(/<Subject [1-9]\d*>/g) || []);
  for (const field of H3_PLAN_FIELDS) {
    const labels = h3Prompt[field].match(/<\s*Subject\b[^>]*>/gi) || [];
    if (labels.some((label) => !subjects.has(label))) throw fail("H3 提示词引用了未定义的 Subject，必须先在 subject_definitions 定义");
    if (field !== "detailed_description" && /<\/?d\b[^>]*>/i.test(h3Prompt[field])) throw fail("发声台词只能放在 detailed_description 的 <d>[Chinese] 标签内");
  }
  const detail = h3Prompt.detailed_description;
  const speechPattern = /<d>\[Chinese\]([\s\S]*?)<\/d>/g;
  const lines = [...detail.matchAll(speechPattern)];
  if (/<\/?d\b[^>]*>/i.test(detail.replace(speechPattern, ""))
    || lines.some((line) => !line[1].trim() || /<\/?d\b/i.test(line[1]))
    || lines.map((line) => line[1]).join("").trim() !== dialogue) {
    throw fail("H3 的 <d>[Chinese] 台词必须与 dialogue 逐字一致，不得遗漏、替换或增加额外对白");
  }
  const promptSpeakers = [...detail.matchAll(/\(S(\d+)\)/g)].map((match) => `S${match[1]}`);
  if (!dialogue) {
    if (lines.length || promptSpeakers.length) throw fail("无对白镜头不得包含发声台词或说话人标记");
    return;
  }
  if (!lines.length || !promptSpeakers.length || promptSpeakers.some((value) => value !== speakerId)) {
    throw fail("H3 发声台词必须只绑定本镜 speakerId，不得混入其他说话人");
  }
  let lastEnd = 0;
  let speakingSubject;
  for (const line of lines) {
    const lead = detail.slice(lastEnd, line.index);
    const binding = [...lead.matchAll(/(<Subject [1-9]\d*>)\s*\((S[1-9]\d*)\)/g)].at(-1);
    if (!binding || binding[2] !== speakerId || lead.match(/<Subject [1-9]\d*>/g)?.at(-1) !== binding[1]
      || (speakingSubject && speakingSubject !== binding[1])) throw fail("每段 <d> 台词必须明确绑定同一个已定义 Subject 和本镜 speakerId");
    speakingSubject = binding[1];
    lastEnd = line.index + line[0].length;
  }
  const bindings = [...detail.matchAll(/(<Subject [1-9]\d*>)\s*\((S[1-9]\d*)\)/g)];
  if (bindings.some((binding) => binding[1] !== speakingSubject)) throw fail("本镜不能把同一 speakerId 分配给多个 Subject");
}

/** 新链路只用短规范，不加载旧锁定表或二次编译提示词。 */
function h3PlanPrompt(maxShotSeconds, targetShotCount, musicEnabled, unit = false) {
  return [
    "你是漫剧导演与 MiniMax H3 提示词编译师。本次任务类型：h3plan。",
    unit
      ? '根据完整章节和已完成镜头，先判断剩余情节。仍有未覆盖内容时只生成下一镜及完整 h3Prompt，不重拍已有镜头；JSON 为 {"shots":[一个完整镜头对象],"done":false或true}，新增时 shots 必须恰好一项，done 必须是布尔值。加入本镜后整章情节和对白已覆盖就必须返回 true，不能机械沿用示例的 false。若已有镜头已经完整覆盖本章、上一镜结束状态已到达原文章末，只输出 {"shots":[],"done":true}，确认完成而不新增镜头。没有已有镜头时不得空完成。目标镜数不是完成条件；禁止在章末反复追加静止、等待、呼吸、空镜或换景别收尾，禁止越到下一章。'
      : "根据章节和现有素材，一次生成可生产的分镜与每镜完整 h3Prompt。只输出一个 JSON 对象，不要解释、Markdown、锁定表或新增素材。",
    "分镜元数据用中文；h3Prompt 六字段的结构主体必须用英文，仅对白和画面可见文字保留原文。",
    `duration 为 4-${maxShotSeconds} 的整数秒，${unit ? "start 承接已完成镜头累计时长。" : "start 从 0 累加。"}${targetShotCount ? `目标约 ${targetShotCount} 镜，但对白放不下必须增加分镜。` : "按剧情合理拆镜。"}最多 ${MAX_SHOTS_PER_CHAPTER} 镜，不可为凑数量删剧情。`,
    "dialogue 逐字保留章节对白，不得缩写、改写或省略；每镜只含一个说话人的台词。汉字逐字、英文单词逐词计数；气口 —— 每处约 0.8 秒填 pauseSeconds，纯动作占用填 actionSeconds。实际语速=对白字数/(duration-pauseSeconds-actionSeconds)：正常对话不超过4.5字/秒，激动快说也绝不超过6；禁止5字/秒及以上再叠加气口。预算不足必须多分镜，不能加速或裁掉台词。有对白必须在本镜前4秒内进入，明确标注发声起止与气口时间，不能先铺长动作再挤台词。",
    "refs 是首帧出图的素材 ID 元数据，只能引用输入对应类别的真实 ID，不改名、不造 ID。允许仅场景空镜，不必强加角色。positive 是独立完整的首帧画面提示词，包含构图、景别、位置、光线、素材设定；videoMode 固定图生视频。",
    "人物三处锁定：subject_definitions 逐人具体写脸、服装部件、发型、配饰、音色并标 LOCKED；summary 开头重申；detailed_description 开头及每次入镜重复关键特征，禁止换脸、换装、换发型或音色。素材未写的细节首次确定后沿用，不凭镜头重新设计。",
    "positionLock 和 continuity.screenDirection 明确人物左右、视线、移动方向、相对桌椅门窗位置与机位所在轴线侧；遵守180度轴线，同场景不越轴、不左右互换。固定场景布局、道具持握/开合状态、光源方向与时段，变化须有原文依据和可见动作过程。",
    "空间描述必须区分屏幕左右与世界坐标：隔桌相对时桌面必须位于两人之间，两把椅子在桌子相对两侧，不得只写左右却画成桌后并排。素材人物图的坐姿和机位不是身份锁，服从本镜动作与站位；如素材背景和本章站位冲突，在 positive 明确真实几何关系。",
    "谁说话就锁谁：speakingCharacterId 必须在 refs.characters 中，speakerId 按首次发声顺序 S1/S2 分配并跨镜复用。台词说完前镜头不切、不切听者，所有听者 lips remain completely closed，不代说、不抢话。无对白时两个 speaker 字段均为空，禁止任何额外台词、旁白或歌词。",
    "新生成每镜必须同时输出 continuity 对象，三个非空字符串 openingState、closingState、screenDirection 分别描述完整开场状态、结束状态、屏幕方向/轴线。下一镜开场在语义上承接上一镜 closingState 与 H3 关键描述，不要求位置字串机械相同；转场须交代变化依据，不把上一镜已完成动作重做。旧镜无 continuity 时从其 H3 和动作描述承接。positive 必须呈现 openingState，detailed_description 从该状态推进至 closingState，不能另写一套首尾状态。",
    "每镜视频只收到该镜生成的整张首帧 <Picture 1>，它不是单个人物素材。禁止引用 Picture 2 及以上、Video 或 Audio；不要建立全素材统一图片编号。可在 <Picture 1> 内定义 <Subject N>，标签先定义后使用。",
    "h3Prompt 按示例六字段顺序完整输出，均为非空字符串。summary 用 [keyframe completion]；retention_analysis 用 fully_preserved 等关系描述首帧和素材保持。detailed_description 先写风格，再写 [Shot 1]、开头承接首帧、起止动作和结束状态；运镜写类型、幅度、速度，总时长与 duration 一致。",
    "发音清晰优先：同人正常短对白（16汉字以内）使用一个完整 <d> 块，句号只做自然句读，不按两句话拆成多个发声块，不把普通逗号强制插成0.8秒停顿；气口仅按剧情需要或原文破折号安排，正常中文约3-4字/秒，不用含糊、耳语或极端拖音掩盖字音。音色描述具体且跨镜保持。retention_analysis 对每个 Subject 单独写一行 fully_preserved，不将所有 Subject 合成一条。",
    "对白只在 detailed_description 写作 <Subject N> (Sx) says, <d>[Chinese]原文</d>，所有 <d> 内台词按顺序拼接须与 dialogue 逐字一致；不能只把原文放旁白里，不能多出其他人的台词或引用未定义 Subject。气口与动作时间明确；画外音用 says in an off-screen voiceover，画内人物 lips remain completely closed。",
    musicEnabled ? "仅 non_diegetic_music 描述配乐；无配乐填 N/A。overall_soundscape 保留环境音和物理音效。" : "无背景音乐：non_diegetic_music 固定 N/A，其他字段也不得加入配乐；overall_soundscape 保留环境音和物理音效，不要静音。",
    unit
      ? '本次 JSON 顶层必须只有 shots 与 done。尚有情节时输出一镜，最后一镜 done=true、中间镜 done=false；已有镜头覆盖全章时 shots=[] 且 done=true。下方单镜示例仅展示镜头字段，不是必须新增或保持 done=false 的指令；不输出 id，不输出多镜。'
      : "JSON 结构示例（仅示意，实际 ID、动作、对白和时长以输入为准，不输出 id）：",
    '{"shots":[{"title":"雨巷","duration":4,"start":0,"shotType":"中景","cameraAngle":"平视","storyBeat":"停下观察","actionProgression":"停步后抬眼","dialogue":"","speakerId":"","speakingCharacterId":"","pauseSeconds":0,"actionSeconds":0,"positionLock":"巷口左侧","continuity":{"openingState":"短发风衣女子停在巷口左侧，目光低垂，冷光从右侧照来","closingState":"女子仍停在巷口左侧，已抬眼望向巷道，衣发与右侧冷光不变","screenDirection":"女子在左向画面右侧看，镜头保持巷道轴线同侧"},"positive":"短发风衣女子站在雨巷左侧，冷色灯光照亮积水","negative":"文字、水印","videoMode":"图生视频","refs":{"characters":["char-1"],"scene":"scene-1","props":[]},"h3Prompt":{"subject_definitions":"<Picture 1> is the entire opening frame: a short-haired woman in a trench coat at the left of a rain-soaked alley.\\n<Subject 1> is the woman in <Picture 1>: oval face, short dark hair, dark trench coat and low voice LOCKED THROUGHOUT; on the left, lit from the right.","summary":"[keyframe completion] LOCKED: oval face, short dark hair, dark trench coat, low voice. A four-second pause in the alley, starting from <Picture 1>.","retention_analysis":"<Picture 1> ([Shot 1] first frame): fully_preserved - retain composition, clothing, hair, alley layout and lighting.","detailed_description":"Cool cinematic animation. OVAL FACE, SHORT DARK HAIR, DARK TRENCH COAT AND LOW VOICE LOCKED THROUGHOUT. [Shot 1] Begin from <Picture 1>. <Subject 1>, in her dark trench coat with short dark hair, stands on the left, lifts her gaze during seconds 0-2 and holds until 4 seconds. A slow, small forward dolly keeps the same axis side and right-side lighting; her lips stay closed.","overall_soundscape":"Steady rain and soft footsteps; no speech.","non_diegetic_music":"N/A"}}]}',
  ].join("\n");
}

function assetsPrompt({ music = true } = {}) {
  const lines = [
    ...BASE_RULES,
    "从给定故事里抽取可复用的素材。只输出一个 JSON 对象，不要解释。",
    'JSON 结构：{"characters":[{"id":"char-1","name":"","role":"","appearance":"","prompt":"出图提示词"}],',
    ' "scenes":[{"id":"scene-1","name":"","description":"","prompt":"出图提示词"}],',
    ' "props":[{"id":"prop-1","name":"","description":"","prompt":"出图提示词"}]}',
    "规则：",
    "- 只抽故事里真实出现、后续会反复用到的角色/场景/道具，宁少勿滥。",
    "- prompt 必须自洽：同一角色每次出图都要能复现同一张脸、同一套衣服。",
  ];
  if (music) {
    // 背景音乐也由模型按故事情绪给出，不然后面「素材出音频」没有可用的提示词。
    lines.push('额外输出 "musics":[{"name":"","description":"在哪几段用","prompt":"配乐提示词：情绪+乐器+节奏"}]，1~3 条，整片复用。');
  } else {
    lines.push('不要输出 "musics" 字段（这个项目不配背景音乐）。');
  }
  lines.push("- 不要输出 JSON 之外的内容。");
  return { system: lines.join("\n") };
}

/* ------------------------------ 收敛器 ------------------------------ */

function normalizeAssetList(list, prefix, kind) {
  return (Array.isArray(list) ? list : [])
    .map((item, index) => {
      if (!item || typeof item !== "object") return null;
      const name = text(item.name, 120);
      const prompt = text(item.prompt ?? item.image_prompt, 3000);
      if (!name && !prompt) return null;
      return {
        id: text(item.id, 64) || `${prefix}-${index + 1}`,
        name: name || `${prefix}-${index + 1}`,
        kind,
        description: text(item.description ?? item.appearance ?? item.weather_environment, 2000),
        prompt,
        voice: text(item.voice, 200),
        url: "",
        storageKey: "",
        status: "idle",
      };
    })
    .filter(Boolean);
}

/** 锁定表按现有素材 id 收敛：模型只能引用素材库里真实存在的条目。 */
function normalizeLockSheet(data, assets = {}) {
  const allowed = new Set(
    ["characters", "scenes", "props"].flatMap((kind) => (Array.isArray(assets[kind]) ? assets[kind] : []).map((asset) => asset.id)),
  );
  const pick = (key) => (Array.isArray(data?.[key]) ? data[key] : []).filter((item) => item && allowed.has(text(item.assetId, 64)));
  const usedIndex = new Set();
  const pictureOrder = (Array.isArray(data?.pictureOrder) ? data.pictureOrder : [])
    .map((item) => ({ index: positiveInt(item?.index, 0, 1, 300), name: text(item?.name, 120), kind: text(item?.kind, 32), assetId: text(item?.assetId, 64) }))
    .filter((item) => item.assetId && allowed.has(item.assetId) && item.index && !usedIndex.has(item.index) && usedIndex.add(item.index))
    .sort((a, b) => a.index - b.index);
  const characters = pick("characters");
  return {
    pictureOrder,
    characters: characters.map((item, index) => ({
      assetId: text(item.assetId, 64),
      name: text(item.name, 120),
      speakerId: text(item.speakerId, 16) || `S${index + 1}`,
      outfitLock: text(item.outfitLock, 6000),
      hairLock: text(item.hairLock, 3000),
      voiceLock: text(item.voiceLock, 3000),
      positionLock: text(item.positionLock, 3000),
      faceNote: text(item.faceNote, 3000),
    })),
    scenes: pick("scenes").map((item) => ({
      assetId: text(item.assetId, 64),
      name: text(item.name, 120),
      layoutLock: text(item.layoutLock, 6000),
      lightLock: text(item.lightLock, 3000),
    })),
    props: pick("props").map((item) => ({ assetId: text(item.assetId, 64), name: text(item.name, 120), lock: text(item.lock, 3000) })),
    updatedAt: new Date().toISOString(),
  };
}

function normalizeChapterList(list, max) {
  const used = new Set();
  return (Array.isArray(list) ? list : [])
    .map((item, index) => {
      if (!item || typeof item !== "object") return null;
      const seq = positiveInt(item.seq, index + 1, 1, 999);
      let id = `ch-${seq}`;
      if (used.has(id)) id = `ch-${seq}-${index}`;
      used.add(id);
      const outline = text(item.outline, 6000);
      const title = text(item.title, 200);
      if (!outline && !title) return null;
      return { id, seq, title: title || `第${seq}章`, outline, content: "", status: outline ? "outlined" : "pending", shotCount: 0 };
    })
    .filter(Boolean)
    .sort((a, b) => a.seq - b.seq)
    .slice(0, max);
}

/** 把模型给的松散分镜收敛成项目能用的形状：能用的字段原样保留，缺失给合理默认。 */
function normalizeShots(list, { maxShotSeconds, chapterId, max }) {
  const used = new Set();
  return (Array.isArray(list) ? list : [])
    .map((item, index) => {
      if (!item || typeof item !== "object") return null;
      let id = text(item.id, 64) || `shot-${index + 1}`;
      if (used.has(id)) id = `${id}-${index + 1}`;
      used.add(id);
      const positive = text(item.positive ?? item.prompt, 4000);
      if (!positive) return null;
      const refs = item.refs && typeof item.refs === "object" ? item.refs : {};
      return {
        id,
        chapterId,
        seq: index + 1,
        title: text(item.title, 160) || `镜头 ${index + 1}`,
        duration: positiveInt(item.duration, 5, 1, maxShotSeconds),
        shotType: text(item.shotType ?? item.shot_type, 64),
        cameraAngle: text(item.cameraAngle ?? item.camera_angle, 64),
        storyBeat: text(item.storyBeat ?? item.story_beat, 900),
        actionProgression: text(item.actionProgression ?? item.action_progression, 900),
        dialogue: text(item.dialogue, 900),
        positive,
        negative: text(item.negative, 2000),
        videoMode: VIDEO_MODES.includes(text(item.videoMode ?? item.video_mode, 40)) ? text(item.videoMode ?? item.video_mode, 40) : "图生视频",
        // 语速气口由规范接管：模型算错或没给时本地重算，不让错误数值流进提示词。
        start: positiveInt(item.start, 0, 0, 86400),
        speakerId: text(item.speakerId, 16),
        speakingCharacterId: text(item.speakingCharacterId, 64),
        pauseSeconds: Math.max(0, Math.min(60, Number(item.pauseSeconds) || 0)),
        actionSeconds: Math.max(0, Math.min(60, Number(item.actionSeconds) || 0)),
        pace: computePace({
          duration: positiveInt(item.duration, 5, 1, 60),
          dialogue: text(item.dialogue, 900),
          actionSeconds: item.actionSeconds,
          pauseSeconds: item.pauseSeconds,
        }),
        positionLock: text(item.positionLock, 2000),
        refs: {
          characters: Array.isArray(refs.characters) ? refs.characters.map((ref) => text(ref, 64)).filter(Boolean).slice(0, 8) : [],
          scene: text(refs.scene, 120),
          props: Array.isArray(refs.props) ? refs.props.map((ref) => text(ref, 64)).filter(Boolean).slice(0, 8) : [],
        },
        imageStorageKey: "",
        imageUrl: "",
        videoStorageKey: "",
        videoUrl: "",
        status: "idle",
        error: "",
      };
    })
    .filter(Boolean)
    .slice(0, max);
}

/** 从 ComfyUI 的 history 里捞出执行失败的具体原因，而不是只报「失败」。 */
function describeHistoryError(entry) {
  const messages = Array.isArray(entry?.status?.messages) ? entry.status.messages : [];
  const parts = [];
  for (const item of messages) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (!Array.isArray(item)) continue;
    const [, payload] = item;
    const detail = payload?.exception_message || payload?.message || "";
    if (detail) parts.push(detail);
  }
  return parts.join("；");
}

function reportProgress(onProgress, event) {
  try {
    // 进度通知失败（包括异步回调拒绝）不能打断推理。
    Promise.resolve(onProgress?.(event)).catch(() => {});
  } catch {}
}

function cancelledError() {
  return new DramaAiError("生成已取消", { status: 400, code: "cancelled" });
}

function isCloudRateLimit(error) {
  return error?.details?.upstreamStatus === 429
    || (error?.code === "upstream_status" && /限流/.test(String(error?.message || "")));
}

function isTransientHistoryError(error) {
  const code = error?.code || error?.cause?.code;
  return ["comfy_unreachable", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_SOCKET"].includes(code)
    || (error?.code === "comfy_http_error" && Number(error.httpStatus) >= 500)
    || (error instanceof TypeError && /fetch failed|terminated/i.test(error.message));
}

/** 即使上游适配器忽略 signal，也不让调用方无限等待。 */
async function boundedRequest(operation, signal, timeout) {
  if (signal?.aborted) throw signal.reason;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DramaAiError("本地状态查询超时", { status: 504, code: "drama_ai_local_poll_timeout" })), timeout);
  let rejectOnAbort;
  const aborted = new Promise((_, reject) => {
    rejectOnAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      return operation({ signal: controller.signal, timeout });
    }), aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    controller.signal.removeEventListener("abort", rejectOnAbort);
  }
}

export function createDramaAi({ logger, comfy = null, previewHub = null, localModel, localPollMs = 700, cloud429RetryDelayMs = 5000, cloud429MaxRetries = 5 } = {}) {
  const pollMs = positiveInt(localPollMs, 700, 1, 5000);

  /** 本地 llama.cpp 推理：和提示词优化、分镜拆解同一条链路。 */
  async function runLocal({ system, userText, signal, onProgress, deadlineMs = 600000, maxTokens = 4096 }) {
    if (signal?.aborted) throw cancelledError();
    if (!comfy) throw new DramaAiError("本地生成不可用：网关没有连接 ComfyUI", { status: 503, code: "drama_ai_no_comfy" });
    const selectedModel = await resolveLocalLlmModel(localModel);
    const workflow = {
      "1": {
        class_type: "llama_cpp_model_loader",
        inputs: { model: selectedModel, mmproj: "None", chat_handler: "None", n_ctx: 16384, vram_limit: -1, image_min_tokens: 0, image_max_tokens: 0, load_mtp: false },
        _meta: { title: "Drama LLM" },
      },
      // 必须显式挂 parameters：不挂时 max_tokens 用节点默认 1024，结构化输出会被硬切。
      "5": {
        class_type: "llama_cpp_parameters",
        inputs: { max_tokens: Math.min(4096, Math.max(512, maxTokens)), top_k: 40, top_p: 0.9, min_p: 0.05, typical_p: 1, temperature: 0.4, repeat_penalty: 1.05, frequency_penalty: 0, present_penalty: 0, mirostat_mode: 0, mirostat_eta: 0.1, mirostat_tau: 5, state_uid: -1 },
        _meta: { title: "Drama sampling" },
      },
      "3": {
        class_type: "llama_cpp_instruct_adv",
        inputs: {
          llama_model: ["1", 0],
          parameters: ["5", 0],
          preset_prompt: "Empty - Nothing",
          custom_prompt: userText,
          system_prompt: system,
          inference_mode: "one by one",
          max_frames: 2,
          max_size: 512,
          seed: 0,
          force_offload: true,
          save_states: false,
        },
        _meta: { title: "Drama generation" },
      },
      "4": {
        class_type: "TE_text_display",
        inputs: { text: "", input_text: ["3", 0], use_edited_text: false, edited_from_text: "" },
        _meta: { title: "Drama output" },
      },
    };
    const controller = new AbortController();
    const deadline = Date.now() + deadlineMs;
    const timeoutError = () => new DramaAiError("本地生成超时（模型加载或推理过慢）", { status: 504, code: "drama_ai_local_timeout" });
    const timer = setTimeout(() => controller.abort(timeoutError()), deadlineMs);
    let promptId;
    let settled = false;
    let cancelPromise;
    const cancel = () => {
      if (!promptId || settled || cancelPromise || typeof comfy.request !== "function") return;
      // cancel/interrupt 在旧版 ComfyUI 上可能全局打断，查队列也不能消除切换任务的竞态。
      // 只删除本任务的排队项；已经运行的任务停止等待，但不冒险打断其他任务。
      cancelPromise = boundedRequest((options) => comfy.request("/queue", {
        ...options,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ delete: [promptId] }),
      }), null, 5000).catch(() => {});
    };
    const onAbort = () => {
      controller.abort(cancelledError());
      cancel();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    let lastProgress = "";
    const report = (phase, message, extra = {}) => {
      if (controller.signal.aborted) return;
      const key = JSON.stringify([phase, extra.nodeId, extra.queuePosition]);
      if (key === lastProgress) return;
      lastProgress = key;
      reportProgress(onProgress, { phase, message, model: selectedModel, ...(promptId ? { promptId } : {}), ...extra });
    };
    let queueState = null;
    const observe = () => {
      let progress;
      try { progress = previewHub?.getProgress?.(promptId); } catch {}
      if (progress?.promptId && progress.promptId !== promptId) progress = null;
      const nodeId = progress?.nodeId == null ? "" : String(progress.nodeId);
      const stages = {
        "1": ["loading_model", "正在加载本地模型"],
        "3": ["inferencing", "本地模型正在推理"],
        "4": ["reading_output", "正在读取本地模型输出"],
      };
      if (stages[nodeId] && progress.state === "running") {
        report(...stages[nodeId], { nodeId });
      } else if (progress && ["waiting", "done", "error", "cancelled"].includes(progress.state)) {
        report("waiting", "已提交，等待模型输出，阶段未知");
      } else if (queueState?.phase === "queued") {
        report("queued", `已进入本地队列，等待位置 ${queueState.queuePosition}`, { queuePosition: queueState.queuePosition });
      } else if (queueState?.phase === "running" || progress?.state === "running") {
        report("running", "本地任务正在执行，具体模型阶段未知", nodeId ? { nodeId } : {});
      } else {
        report("waiting", "已提交，等待模型输出，阶段未知");
      }
    };
    try {
      report("submitting", "正在提交本地生成任务");
      try {
        await boundedRequest(async (options) => {
          const submitted = await comfy.submit(workflow, options);
          if (typeof submitted?.promptId !== "string" || !submitted.promptId.trim()) throw new Error("ComfyUI 未返回 promptId");
          promptId = submitted.promptId;
          // 提交响应与取消可能交错；晚到的任务 ID 也只取消这一项。
          if (controller.signal.aborted || options.signal.aborted) cancel();
        }, controller.signal, Math.min(30000, Math.max(1, deadline - Date.now())));
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw new DramaAiError(`本地生成失败：无法提交到 ComfyUI（${error?.message || String(error)}）`, { status: 502, code: "drama_ai_local_submit_failed" });
      }
      if (controller.signal.aborted) throw controller.signal.reason;
      report("submitted", "本地生成任务已提交");
      let nextQueueAt = 0;
      let historyFailures = 0;
      while (!controller.signal.aborted) {
        const requestTimeout = Math.min(5000, Math.max(1, deadline - Date.now()));
        const checkQueue = typeof comfy.queue === "function" && Date.now() >= nextQueueAt;
        if (checkQueue) nextQueueAt = Date.now() + 2000;
        // 队列与历史并行查询，每轮最多等待五秒；队列不可用不影响输出读取。
        const queueRequest = checkQueue
          ? boundedRequest((options) => typeof comfy.request === "function" ? comfy.request("/queue", options) : comfy.queue(options), controller.signal, requestTimeout).then((queue) => {
            const pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending : [];
            const running = Array.isArray(queue?.queue_running) ? queue.queue_running : [];
            const position = pending.findIndex((item) => item?.[1] === promptId);
            queueState = running.some((item) => item?.[1] === promptId) ? { phase: "running" }
              : position >= 0 ? { phase: "queued", queuePosition: position + 1 } : null;
            observe();
          }).catch(() => { queueState = null; observe(); })
          : Promise.resolve();
        if (!checkQueue) observe();
        const historyRequest = boundedRequest(async (options) => {
          if (typeof comfy.request === "function") {
            const history = await comfy.request(`/history/${encodeURIComponent(promptId)}`, options);
            return history?.[promptId] || null;
          }
          // 简化适配器的 history 已返回 entry；仍传 signal 并在外层限制等待。
          return comfy.history(promptId, options);
        }, controller.signal, requestTimeout).then((entry) => {
          historyFailures = 0;
          return entry;
        }).catch((error) => {
          if (controller.signal.aborted) throw controller.signal.reason;
          // 只重读状态，不重提任务；连续三次失败后结束，成功读取会重置次数。
          if (!isTransientHistoryError(error) || ++historyFailures >= 3) throw error;
          return null;
        });
        const [entry] = await Promise.all([historyRequest, queueRequest]);
        if (controller.signal.aborted) throw controller.signal.reason;
        observe();
        if (entry) {
          if (entry.status?.status_str === "error") {
            settled = true;
            throw new DramaAiError(`本地模型执行失败：${describeHistoryError(entry) || "未知错误"}`, { status: 502, code: "drama_ai_local_failed" });
          }
          if (entry.status?.completed) {
            settled = true;
            const output = entry.outputs?.["4"];
            const value = [output?.text, output?.string]
              .map((item) => Array.isArray(item) ? item[0] : item)
              .find((item) => typeof item === "string" && item.trim());
            if (value) {
              report("received", "已收到本地模型输出");
              return value;
            }
            throw new DramaAiError("本地模型没有返回文本输出", { status: 502, code: "drama_ai_local_empty" });
          }
        }
        await delay(pollMs, undefined, { signal: controller.signal });
      }
      throw controller.signal.reason;
    } catch (error) {
      cancel();
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // 结束后停止所有未完成的监控请求，避免回调继续写入进度流。
      controller.abort();
    }
  }

  async function generate({ system, userText, cloud, engine, signal, onProgress, deadlineMs, maxTokens, temperature = 0.7, withMetadata = false }) {
    if (signal?.aborted) throw new DramaAiError("生成已取消", { status: 400, code: "cancelled" });
    const useCloud = String(engine || "local").toLowerCase() === "cloud";
    if (!useCloud) {
      const content = await runLocal({ system, userText, signal, onProgress, deadlineMs, maxTokens });
      if (signal?.aborted) throw cancelledError();
      return withMetadata ? { content, finishReason: "" } : content;
    }
    if (!cloud?.baseUrl || !cloud?.apiKey || !cloud?.model) {
      throw new DramaAiError("请先在设置里配置云端模型的 Base URL、API Key 和模型", { status: 400, code: "drama_ai_not_configured" });
    }
    try {
      reportProgress(onProgress, { phase: "cloud_request", message: "正在请求云端模型", model: cloud.model });
      if (signal?.aborted) throw cancelledError();
      const delayOption = Number(cloud429RetryDelayMs);
      const retryDelayMs = Number.isFinite(delayOption) ? Math.max(0, Math.min(60000, Math.trunc(delayOption))) : 5000;
      const maxRateLimitRetries = Math.max(0, Math.min(10, Math.trunc(Number(cloud429MaxRetries) || 5)));
      const deadline = Date.now() + Math.min(480000, deadlineMs || 480000);
      let result;
      let consecutive429 = 0;
      while (!result) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new DramaAiError("云端生成超时，请重试当前单元", { status: 504, code: "drama_ai_timeout" });
        try {
          result = await cloudChat({ system, userText, cloud, signal, temperature, maxTokens: Math.min(8192, maxTokens || 4096), timeoutMs: Math.min(480000, remaining) });
        } catch (error) {
          if (signal?.aborted) throw cancelledError();
          if (!isCloudRateLimit(error)) throw error;
          consecutive429 += 1;
          if (consecutive429 >= maxRateLimitRetries) {
            throw new DramaAiError(`云端 API 连续 ${consecutive429} 次返回 HTTP 429，已停止当前单元`, {
              status: 502,
              code: "drama_ai_cloud_rate_limited",
              details: { upstreamStatus: 429, consecutive429, maxRetries: maxRateLimitRetries },
            });
          }
          if (deadline - Date.now() <= retryDelayMs) {
            throw new DramaAiError("云端 API 持续限流，剩余时间不足以安全等待后重试", {
              status: 504,
              code: "drama_ai_cloud_rate_limited",
              details: { upstreamStatus: 429, consecutive429, maxRetries: maxRateLimitRetries },
            });
          }
          reportProgress(onProgress, {
            phase: "retrying",
            message: `云端 API 限流，${retryDelayMs / 1000} 秒后重试当前单元`,
            attempt: consecutive429 + 1,
            maxAttempts: maxRateLimitRetries,
            retryAfterMs: retryDelayMs,
          });
          if (signal?.aborted) throw cancelledError();
          try {
            await delay(retryDelayMs, undefined, { signal });
          } catch {
            if (signal?.aborted) throw cancelledError();
            throw new DramaAiError("云端限流等待中断，请重试当前单元", { status: 504, code: "drama_ai_cloud_rate_limited" });
          }
        }
      }
      if (signal?.aborted) throw cancelledError();
      const content = result.content || "";
      const details = { finishReason: result.finishReason, contentChars: content.length };
      if (result.finishReason === "length" && !content.trim()) {
        throw new DramaAiError("模型输出达到长度上限，但未返回正文；请减少单次生成数量或调整模型输出预算。", { status: 502, code: "drama_ai_truncated", details });
      }
      if (!content.trim()) {
        throw new DramaAiError("云端模型返回了空正文（不是 JSON 解析失败）；请检查所选模型和 API 协议。", { status: 502, code: "drama_ai_cloud_empty", details });
      }
      reportProgress(onProgress, { phase: "received", message: "已收到云端模型输出", model: cloud.model });
      if (signal?.aborted) throw cancelledError();
      return withMetadata ? result : content;
    } catch (error) {
      if (signal?.aborted) throw cancelledError();
      if (error instanceof DramaAiError) throw error;
      throw new DramaAiError(`云端生成失败：${error?.message || String(error)}`, { status: error?.status || 502, code: error?.code || "drama_ai_cloud_failed", details: error?.details });
    }
  }

  /** 仅对有正文的格式错误纠正一次；HTTP/协议/配置错误不重发。 */
  async function generateJson(options, code, expectedKey) {
    // 两次尝试共享预算，不能让重试叠出 16 分钟而前端 10 分钟已经断开。
    const deadline = Date.now() + Math.min(options.deadlineMs || 540000, 540000);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DramaAiError("结构化生成超时，请减少单次生成数量", { status: 504, code: "drama_ai_timeout" });
      const system = attempt === 1 ? options.system : [
        options.system,
        "上一次没有返回可解析的结构化内容。本次只输出要求的 JSON 对象，必须闭合所有括号。",
        "不要输出思考过程、解释或 Markdown；字符串内换行与引号必须转义。精简描述，优先完整输出。",
      ].join("\n");
      const result = await generate({ ...options, system, deadlineMs: remaining, withMetadata: true });
      if (options.signal?.aborted) throw new DramaAiError("生成已取消", { status: 400, code: "cancelled" });
      reportProgress(options.onProgress, { phase: "parsing", message: "正在解析结构化输出", attempt });
      if (options.signal?.aborted) throw cancelledError();
      try {
        return readJson(result.content, code, expectedKey);
      } catch (error) {
        if (error?.code !== code) throw error;
        if (attempt < 2) {
          logger?.warn?.(`漫剧结构化内容解析失败（${code}），仅纠正格式重试一次`);
          reportProgress(options.onProgress, { phase: "retrying", message: "结构化格式不完整，正在纠正格式并重试", attempt: attempt + 1, maxAttempts: 2 });
          continue;
        }
        const truncated = result.finishReason === "length";
        throw new DramaAiError(truncated
          ? "模型输出达到长度上限，结构化内容仍不完整（已重试一次）；请减少单次生成数量。"
          : "模型没有返回可解析的结构化内容（已自动纠正格式重试一次）；请重试或检查模型输出。", {
          status: 502,
          code: truncated ? "drama_ai_truncated" : code,
          details: { ...error.details, finishReason: result.finishReason || "", attempts: attempt },
        });
      }
    }
  }

  /** 增量单元只交付完整结果；格式和校验至多纠正一次，不抢救半截内容。 */
  async function generateUnit(options, code, validate, { json = true } = {}) {
    const deadline = Date.now() + Math.min(options.deadlineMs || 540000, 540000);
    let correction = "";
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (options.signal?.aborted) throw cancelledError();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DramaAiError("单项生成超时，请重试", { status: 504, code: "drama_ai_timeout" });
      // 小单元不等于压缩思考预算；兼容 reasoning 与正文共享 token 上限的模型。
      let result;
      try {
        result = await generate({
          ...options,
          maxTokens: options.engine === "cloud" ? Math.min(8192, Math.max(4096, options.maxTokens || 4096) * (attempt === 2 ? 2 : 1)) : options.maxTokens,
          system: [options.system, correction].filter(Boolean).join("\n"),
          deadlineMs: remaining,
          withMetadata: true,
        });
        if (options.signal?.aborted) throw cancelledError();
        reportProgress(options.onProgress, { phase: "parsing", message: "正在校验单项输出", attempt });
        if (options.signal?.aborted) throw cancelledError();
        if (result.finishReason === "length") throw new DramaAiError("单项输出达到长度上限，拒绝返回截断内容", { code: "drama_ai_truncated" });
        const raw = answerText(result.content);
        let value = raw;
        if (json) {
          const source = raw.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
          value = parseJsonObject(source);
          if (!value) throw new DramaAiError("单项输出必须是一个完整 JSON 对象，不能包含多项或解释", { code });
        }
        return validate(value);
      } catch (error) {
        if (![code, "drama_ai_truncated"].includes(error?.code)) throw error;
        if (attempt === 2) throw new DramaAiError(`${error.message}（已纠正重试一次）`, {
          code: error.code,
          details: { attempts: attempt, finishReason: result?.finishReason || error.details?.finishReason || "" },
        });
        correction = `上次单项输出未通过校验：${error.message}。本次只输出一个紧凑完整的单元，严格遵守结构、长度和去重规则，不要解释或思考过程。`;
        reportProgress(options.onProgress, { phase: "retrying", message: "单项输出不完整或不合规，正在纠正重试", attempt: attempt + 1, maxAttempts: 2 });
      }
    }
  }

  async function novelSetup({ idea, style = "", ...generation }) {
    const seed = text(idea, MAX_IDEA_CHARS);
    if (!seed) throw new DramaAiError("请先填写故事想法", { status: 400, code: "drama_idea_required" });
    const code = "drama_ai_bad_setup";
    return generateUnit({
      ...generation, maxTokens: 2048, temperature: 0.75,
      system: [
        ...BASE_RULES,
        "本次只写故事设定，不生成章节、章纲或正文。只输出紧凑的单个 JSON 对象，不要解释。",
        '结构：{"title":"剧名","premise":"一句话核心设定","synopsis":"200-400字完整故事梗概"}。只能包含这三个非空字符串字段。',
        style ? `画面风格：${text(style, 1000)}` : "",
      ].filter(Boolean).join("\n"),
      userText: `故事想法：\n${seed}`,
    }, code, (data) => {
      if (Object.keys(data).some((key) => !["title", "premise", "synopsis"].includes(key))) throw new DramaAiError("故事设定不能输出章节或额外字段", { code });
      return {
        title: unitText(data.title, 120, code),
        premise: unitText(data.premise, 600, code),
        synopsis: unitText(data.synopsis, 4000, code),
      };
    });
  }

  async function chapterOutline({ idea, synopsis, style = "", seq = 1, chapterCount = 6, previousChapters = [], ...generation }) {
    if (!text(idea) && !text(synopsis)) throw new DramaAiError("请先填写故事想法或梗概", { status: 400, code: "drama_idea_required" });
    const count = positiveInt(chapterCount, 6, 1, 60);
    const index = Number(seq);
    if (!Number.isInteger(index) || index < 1 || index > count) throw new DramaAiError("章节序号必须位于计划章节范围内", { status: 400, code: "drama_chapter_seq_invalid" });
    const code = "drama_ai_bad_outline";
    return generateUnit({
      ...generation, maxTokens: 2048, temperature: 0.7,
      system: [
        ...BASE_RULES,
        `本次只生成第 ${index}/${count} 章章纲，一次仅一个章节对象，不写正文，不返回 chapters 数组。`,
        '只输出紧凑 JSON：{"seq":1,"title":"章名","outline":"目标：具体目标；阻碍：具体阻碍；变化：具体变化；章末钩子：具体悬念"}。outline 四要素完整且各有实质内容。',
        "承接前面章纲，不重复已有章节，不提前展开后面的章节。",
        style ? `画面风格：${text(style, 1000)}` : "",
      ].filter(Boolean).join("\n"),
      userText: [
        `故事想法：\n${text(idea, MAX_IDEA_CHARS)}`,
        `故事梗概：\n${text(synopsis, 4000)}`,
        `已完成章节摘要（仅供承接）：\n${JSON.stringify((Array.isArray(previousChapters) ? previousChapters : []).filter((item) => item && Number(item.seq) < index).map((item) => ({ seq: item.seq, title: text(item.title, 200), outline: text(item.outline, 1500) })))}`,
      ].join("\n\n"),
    }, code, (data) => {
      if (Object.keys(data).some((key) => !["id", "seq", "title", "outline"].includes(key))) throw new DramaAiError("本次只能输出一个章纲，不能包含正文或章节数组", { code });
      const title = unitText(data.title, 200, code);
      const outline = unitText(data.outline, 6000, code);
      if (!["目标", "阻碍", "变化", "(?:章末)?钩子"].every((label) => new RegExp(`${label}\\s*[：:]\\s*[^\\s；;\\n/]+`).test(outline))) {
        throw new DramaAiError("章纲必须完整包含目标、阻碍、变化和章末钩子的具体内容", { code });
      }
      return normalizeChapterList([{ title, outline, seq: index }], 1)[0];
    });
  }

  async function chapterPart({ idea, synopsis, chapter, context = "", targetWords = 1200, partIndex = 0, totalParts, ...generation }) {
    if (!text(chapter?.outline, 6000)) throw new DramaAiError("这一章还没有章纲，先生成章节骨架", { status: 400, code: "drama_outline_required" });
    const words = positiveInt(targetWords, 1200, 300, 6000);
    // 分段数量只由后端字数预算确定，忽略请求传入的 totalParts。
    totalParts = Math.ceil(words / 400);
    const index = Number(partIndex);
    if (!Number.isInteger(index) || index < 0 || index >= totalParts) throw new DramaAiError("正文分段序号超出范围", { status: 400, code: "drama_part_index_invalid" });
    const previous = String(chapter.content || "").trim();
    const code = "drama_ai_bad_part";
    return generateUnit({
      ...generation, maxTokens: 2048, temperature: 0.85,
      system: [
        ...BASE_RULES,
        `本次只续写一个正文片段，约 300-450 字；全章目标约 ${words} 字。partIndex=${index}（从0开始），totalParts=${totalParts}，当前第 ${index + 1}/${totalParts} 段。`,
        "直接输出本次新增正文，不要标题、段号、JSON、解释或 Markdown。必须以完整句子结尾，不能截断句子。",
        "已有正文仅作上下文，接着最后的情节往下写，不能重述、复制或重新输出已有正文。只推进本段对应情节，不一次写完整章。",
        index === totalParts - 1 ? "这是最后一段，完成本章章纲的变化与章末钩子，在本章范围内收束。" : "这不是最后一段，不得收束本章、提前给出章末钩子或宣告全章结束，留出后续段落推进空间。",
      ].join("\n"),
      userText: [
        idea ? `故事想法：\n${text(idea, 4000)}` : "",
        synopsis ? `故事梗概：\n${text(synopsis, 4000)}` : "",
        `本章（第${chapter.seq}章《${text(chapter.title, 200)}》）完整章纲：\n${text(chapter.outline, 6000)}`,
        context ? `前情参考：\n${text(context, MAX_CONTEXT_CHARS)}` : "",
        previous ? `本章已有正文（仅作衔接，禁止重复）：\n${previous}` : "本章尚无正文，从本章开端写起。",
      ].filter(Boolean).join("\n\n"),
    }, code, (body) => {
      const length = [...body.replace(/\s/g, "")].length;
      if (length < 300 || length > 450 || /^(?:[#{\[]|```|第[一二三四五六七八九十\d]+[章节段])/.test(body)) throw new DramaAiError("每次只能返回300-450字的纯正文片段，不含标题或结构化内容", { code });
      if (!/[。！？.!?…][”’」』"'）)]*$/.test(body)) throw new DramaAiError("正文片段必须结束于完整句子，不能返回半截句子", { code });
      const compact = body.replace(/\s/g, "");
      const old = previous.replace(/\s/g, "");
      if (old && Array.from({ length: Math.max(0, compact.length - 23) }, (_, offset) => compact.slice(offset, offset + 24)).some((part) => old.includes(part))) {
        throw new DramaAiError("正文片段重复了已有正文，必须只续写新情节", { code });
      }
      return body;
    }, { json: false });
  }

  /** 故事设定 + 章节骨架。 */
  async function novel({ idea, chapterCount = 6, style = "", cloud, engine, signal, onProgress }) {
    const seed = text(idea, MAX_IDEA_CHARS);
    if (!seed) throw new DramaAiError("请先填写故事想法", { status: 400, code: "drama_idea_required" });
    const count = positiveInt(chapterCount, 6, 1, 60);
    const { data } = await generateJson({ ...novelPrompt(seed, count, style), cloud, engine, signal, onProgress, maxTokens: 8192, temperature: 0.75 }, "drama_ai_bad_json", "chapters");
    const chapters = normalizeChapterList(data.chapters, count);
    if (!chapters.length) throw new DramaAiError("模型没有给出可用的章节，请补充故事细节后重试", { status: 502, code: "drama_ai_empty_chapters" });
    return {
      title: text(data.title, 120),
      premise: text(data.premise, 600),
      synopsis: text(data.synopsis, 4000),
      chapters,
    };
  }

  /** 只重排章节骨架（已有正文时由调用方按 seq 合并，不覆盖正文）。 */
  async function chapters({ idea, synopsis, chapterCount = 6, style = "", cloud, engine, signal, onProgress }) {
    const seed = text(idea, MAX_IDEA_CHARS);
    if (!seed && !synopsis) throw new DramaAiError("请先填写故事想法或梗概", { status: 400, code: "drama_idea_required" });
    const count = positiveInt(chapterCount, 6, 1, 60);
    const { data } = await generateJson({ ...chaptersPrompt(seed, text(synopsis, 4000), count, style), cloud, engine, signal, onProgress, maxTokens: 8192, temperature: 0.7 }, "drama_ai_bad_json", "chapters");
    const list = normalizeChapterList(data.chapters, count);
    if (!list.length) throw new DramaAiError("模型没有给出可用的章节", { status: 502, code: "drama_ai_empty_chapters" });
    return list;
  }

  /** 单章正文。一次一章是硬约束：4096 token 装不下整本。 */
  async function chapterContent({ idea, synopsis, chapter, context = "", targetWords = 1200, cloud, engine, signal, onProgress }) {
    if (!chapter?.outline) throw new DramaAiError("这一章还没有章纲，先生成章节骨架", { status: 400, code: "drama_outline_required" });
    const words = positiveInt(targetWords, 1200, 300, 6000);
    const raw = await generate({
      ...chapterBodyPrompt({ idea: text(idea, 4000), synopsis: text(synopsis, 4000), chapter, context: text(context, MAX_CONTEXT_CHARS), targetWords: words }),
      cloud, engine, signal, onProgress, deadlineMs: 900000,
      maxTokens: Math.min(8192, Math.max(2048, Math.ceil(words * 3))),
      temperature: 0.85,
    });
    const body = String(raw || "").trim();
    if (!body) throw new DramaAiError("模型没有返回正文", { status: 502, code: "drama_ai_empty_body" });
    return body;
  }

  /** 单章分镜：这一章的正文 → 该章镜头表 + 本章用到的素材。 */
  async function storyboard({ chapter, context = "", style = "", maxShotSeconds = 8, targetShotCount = 0, musicEnabled = false, cloud, engine, signal, onProgress }) {
    const body = text(chapter?.content || chapter?.outline, 12000);
    if (!body) throw new DramaAiError("这一章还没有内容，先写正文或章纲", { status: 400, code: "drama_chapter_empty" });
    const seconds = positiveInt(maxShotSeconds, 8, 1, 60);
    const want = positiveInt(targetShotCount, 0, 0, MAX_SHOTS_PER_CHAPTER);
    const userText = [
      `章节：第${chapter.seq}章《${chapter.title}》`,
      style ? `整体画面风格：${style}` : "",
      context ? `前情与整剧锁定（仅供衔接，不要重复拍）：\n${context}` : "",
      musicEnabled ? "" : "本剧无背景音乐，分镜提示词里不要写 BGM。",
      `单个镜头最长 ${seconds} 秒。`,
      chapter.outline ? `本章章纲：\n${chapter.outline}` : "",
      `本章内容：\n${body}`,
    ].filter(Boolean).join("\n\n");
    const { data, truncated } = await generateJson({ ...storyboardPrompt(seconds, want, { musicEnabled }), userText, cloud, engine, signal, onProgress, maxTokens: 8192, temperature: 0.4 }, "drama_ai_bad_shots", "shots");
    const shots = normalizeShots(data.shots, { maxShotSeconds: seconds, chapterId: chapter.id, max: want || MAX_SHOTS_PER_CHAPTER });
    if (!shots.length) throw new DramaAiError("模型没有返回可用镜头（positive 全为空），请补充本章细节后重试", { status: 502, code: "drama_ai_empty_shots" });
    return {
      shots,
      characters: normalizeAssetList(data.characters, "char", "characters"),
      scenes: normalizeAssetList(data.scenes, "scene", "scenes"),
      props: normalizeAssetList(data.props, "prop", "props"),
      truncated,
    };
  }

  /** 素材 → H3 草案：支持整批及逐镜校验，既有草案已覆盖全章可只确认完成。 */
  async function h3Plan({ chapter, assets = {}, style = "", maxShotSeconds = 8, targetShotCount = 0, musicEnabled = false, cloud, engine, signal, onProgress, deadlineMs }, { unit = false } = {}) {
    if (signal?.aborted) throw cancelledError();
    const previous = unit && Array.isArray(chapter?.h3Plan) ? chapter.h3Plan : [];
    if (unit && previous.length >= MAX_SHOTS_PER_CHAPTER) throw new DramaAiError("本章已达24镜硬上限，仍需继续情节时请拆分章节，不能静默截断", { status: 400, code: "drama_ai_shot_limit" });
    const speakerMap = new Map();
    let elapsed = 0;
    for (const shot of previous) {
      if (!shot || !Number.isInteger(Number(shot.duration)) || Number(shot.duration) < 4 || Number(shot.duration) > 15) throw new DramaAiError("已完成镜头时长无效，无法衔接下一镜", { status: 400, code: "drama_h3_context_invalid" });
      elapsed += Number(shot.duration);
      if (!String(shot.dialogue || "").trim()) continue;
      const character = text(shot.speakingCharacterId, 64);
      const speaker = text(shot.speakerId, 16);
      if (!character || !/^S[1-9]\d*$/.test(speaker)
        || (speakerMap.has(character) && speakerMap.get(character) !== speaker)
        || [...speakerMap].some(([id, value]) => id !== character && value === speaker)) {
        throw new DramaAiError("已完成镜头说话人映射冲突，不能重新编号", { status: 400, code: "drama_h3_context_invalid" });
      }
      speakerMap.set(character, speaker);
    }
    // 正文含原始对白，不能按字符上限截断；只压缩重复的辅助章纲。
    const body = String(chapter?.content || chapter?.outline || "").trim();
    if (!body) throw new DramaAiError("这一章还没有内容，先写正文或章纲", { status: 400, code: "drama_chapter_empty" });
    const compactAssets = Object.fromEntries(["characters", "scenes", "props"].map((kind) => [kind,
      (Array.isArray(assets[kind]) ? assets[kind] : []).filter((item) => item && typeof item.id === "string" && item.id.trim()).map((item) => ({
        id: item.id,
        name: text(item.name, 120),
        description: text(item.description, 1200),
        prompt: text(item.prompt, 2000),
        voice: text(item.voice, 200),
      })),
    ]));
    if (!compactAssets.characters.length && !compactAssets.scenes.length) {
      throw new DramaAiError("素材库还是空的，先抽取素材再规划 H3 分镜", { status: 400, code: "drama_assets_required" });
    }
    const allowed = Object.fromEntries(Object.entries(compactAssets).map(([kind, list]) => [kind, new Set(list.map((item) => item.id))]));
    const seconds = positiveInt(maxShotSeconds, 8, 4, 15);
    const want = positiveInt(targetShotCount, 0, 0, MAX_SHOTS_PER_CHAPTER);
    const userText = [
      `章节：第${chapter.seq}章《${text(chapter.title, 200)}》`,
      style ? `整体画面风格：${text(style, 1000)}` : "",
      chapter.content && chapter.outline ? `辅助章纲：\n${text(chapter.outline, 1500)}` : "",
      `现有素材（JSON）：\n${JSON.stringify(compactAssets)}`,
      unit ? `已完成镜头（仅作承接，禁止重复）：\n${JSON.stringify(previous.map((shot) => ({
        id: shot.id, seq: shot.seq, start: shot.start, duration: shot.duration, title: shot.title, positive: text(shot.positive, 1000),
        storyBeat: shot.storyBeat, actionProgression: shot.actionProgression, dialogue: shot.dialogue,
        speakerId: shot.speakerId, speakingCharacterId: shot.speakingCharacterId,
        positionLock: shot.positionLock, refs: shot.refs,
      })))}` : "",
      unit && previous.length ? `上一镜完整承接状态与 H3 关键描述（本镜首帧必须承接，不重复上一镜动作；旧镜缺少 continuity 时以 H3 为准）：\n${JSON.stringify({
        continuity: previous.at(-1).continuity,
        h3Prompt: previous.at(-1).h3Prompt ? Object.fromEntries(H3_PLAN_FIELDS.map((field) => [field, previous.at(-1).h3Prompt[field]])) : undefined,
        positionLock: previous.at(-1).positionLock,
        actionProgression: previous.at(-1).actionProgression,
      })}` : "",
      unit ? `下一镜 seq=${previous.length + 1}，start=${elapsed}；固定说话人映射：${JSON.stringify(Object.fromEntries(speakerMap))}。新说话人接续最大已有 S 编号，不得改动已有映射。本次仅下一镜，不是整章缩成一镜。` : "",
      `本章内容：\n${body}`,
    ].filter(Boolean).join("\n\n");
    const options = {
      system: h3PlanPrompt(seconds, want, musicEnabled, unit), userText, cloud, engine, signal, onProgress, deadlineMs, maxTokens: unit ? 4096 : 8192, temperature: 0.35,
    };
    const validate = (data, truncated = false) => {
      if (truncated) throw new DramaAiError("H3 草案输出被截断，未保存不完整章节；请拆短章节或减少单次内容后重试", { status: 502, code: "drama_ai_truncated" });
      const badPlan = (message, index) => new DramaAiError(message, { status: 502, code: "drama_ai_bad_h3_plan", details: { ...(index === undefined ? {} : { shot: previous.length + index + 1 }) } });
      if (unit && (!Array.isArray(data.shots) || data.shots.length > 1 || typeof data.done !== "boolean" || Object.keys(data).some((key) => !["shots", "done"].includes(key)))) throw badPlan("单镜输出只能包含一镜或已有草案的空完成确认，并包含布尔值 done");
      if (unit && data.shots.length === 0 && (!data.done || !previous.length || previous.some((shot) => !isCompleteH3Prompt(shot.h3Prompt)))) throw badPlan("空完成确认必须 done=true 且已有完整 H3 镜头；不能跳过未生成章节");
      if (!unit && !data.shots.length) throw new DramaAiError("模型没有返回可用的 H3 分镜", { status: 502, code: "drama_ai_empty_h3_plan" });
      if (data.shots.length > MAX_SHOTS_PER_CHAPTER) throw badPlan("H3 分镜数量超出单章预算，请拆分章节后生成，不能删减对白");
      if (unit && previous.length + 1 === MAX_SHOTS_PER_CHAPTER && !data.done) throw new DramaAiError("达到24镜仍未覆盖整章情节，请拆分章节后继续，不能静默截断", { code: "drama_ai_shot_limit" });
      // 每次校验独立快照；失败重试不能继承本次候选镜头的说话人分配。
      const candidateSpeakers = new Map(speakerMap);
      let start = elapsed;
      const planned = data.shots.map((item, index) => {
        if (!item || typeof item !== "object" || !text(item.positive ?? item.prompt, 4000)) throw badPlan("H3 分镜缺少首帧画面提示词", index);
        if (!isCompleteH3Prompt(item.h3Prompt) || H3_PLAN_FIELDS.some((field) => typeof item.h3Prompt[field] !== "string")) {
          throw badPlan("H3 分镜缺少完整六段式提示词，请重新生成", index);
        }
        const h3Prompt = Object.fromEntries(H3_PLAN_FIELDS.map((field) => [field, item.h3Prompt[field].trim()]));
        if (!musicEnabled) h3Prompt.non_diegetic_music = "N/A";
        const references = Object.values(h3Prompt).join("\n").match(/<\s*(?:Picture|Video|Audio)\b[^>]*>/gi) || [];
        if (references.some((ref) => ref !== "<Picture 1>")) throw badPlan("H3 提示词只能引用本镜整张首帧 <Picture 1>", index);
        const refs = item.refs || {};
        if ((refs.characters !== undefined && !Array.isArray(refs.characters)) || (refs.props !== undefined && !Array.isArray(refs.props))) {
          throw badPlan("H3 分镜素材引用必须是 ID 数组", index);
        }
        const characters = refs.characters || [];
        const props = refs.props || [];
        const scene = refs.scene ?? "";
        if (characters.some((id) => !allowed.characters.has(id)) || props.some((id) => !allowed.props.has(id)) || (scene !== "" && !allowed.scenes.has(scene))) {
          const invalid = { characters: characters.filter((id) => !allowed.characters.has(id)), scene: scene !== "" && !allowed.scenes.has(scene) ? scene : "", props: props.filter((id) => !allowed.props.has(id)) };
          throw badPlan(`H3 分镜引用了输入素材库之外的 ID：${JSON.stringify(invalid).slice(0, 300)}。合法 ID：${JSON.stringify(Object.fromEntries(Object.entries(allowed).map(([kind, ids]) => [kind, [...ids]])))}；refs.scene 必须为单个场景 ID 字符串，不是数组或名称`, index);
        }
        const speaker = String(item.speakingCharacterId || "").trim();
        const dialogue = String(item.dialogue ?? "").trim();
        if (speaker && (!allowed.characters.has(speaker) || !characters.includes(speaker))) throw badPlan("H3 分镜说话人必须引用本镜人物素材", index);
        if (dialogue && (!speaker || !text(item.speakerId, 16))) throw badPlan("H3 分镜对白缺少锁定的说话人", index);
        if (dialogue) {
          const nextSpeaker = `S${Math.max(0, ...[...candidateSpeakers.values()].map((value) => Number(value.slice(1)))) + 1}`;
          const expectedSpeaker = candidateSpeakers.get(speaker) || nextSpeaker;
          if (item.speakerId !== expectedSpeaker) throw badPlan("H3 分镜必须沿用已有 speakerId 映射，新角色按首次发声顺序接续编号", index);
          candidateSpeakers.set(speaker, expectedSpeaker);
        }
        validateH3Dialogue(h3Prompt, dialogue, item.speakerId, (message) => badPlan(message, index));
        if (!item.continuity || typeof item.continuity !== "object" || Array.isArray(item.continuity)) throw badPlan("新生成镜头必须包含 continuity 的完整首尾状态与屏幕方向", index);
        const continuity = Object.fromEntries(["openingState", "closingState", "screenDirection"].map((field) => [field, unitText(item.continuity[field], 6000, "drama_ai_bad_h3_plan")]));
        if (unit) {
          unitText(item.positive ?? item.prompt, 4000, "drama_ai_bad_h3_plan");
          if (!Number.isInteger(item.duration) || item.duration < 4 || item.duration > seconds) throw badPlan("单镜时长必须为允许范围内的整数，不能裁剪原剧情时长", index);
          for (const [field, max] of [["storyBeat", 900], ["actionProgression", 900], ["positionLock", 2000]]) {
            if (item[field] !== undefined && (typeof item[field] !== "string" || item[field].trim().length > max)) throw badPlan("单镜情节字段超过长度限制，不能静默截断剧情", index);
          }
          if (characters.length > 8 || props.length > 8) throw badPlan("单镜素材过多，请拆分情节，不能静默丢弃素材", index);
          const same = (left, right) => duplicateKey(left) && duplicateKey(left) === duplicateKey(right);
          if (previous.some((old) => {
            const sameDialogue = duplicateKey(old.dialogue) === duplicateKey(dialogue);
            return same(old.h3Prompt?.detailed_description, h3Prompt.detailed_description)
              || (sameDialogue && same(old.positive, item.positive ?? item.prompt))
              || (sameDialogue && same(old.storyBeat, item.storyBeat) && same(old.actionProgression, item.actionProgression));
          })) throw badPlan("下一镜重复了已完成镜头，必须推进未覆盖情节", index);
        }
        const duration = positiveInt(item.duration, Math.min(5, seconds), 4, seconds);
        const pauseSeconds = Math.max(countPauseSeconds(dialogue), Math.max(0, Number(item.pauseSeconds) || 0));
        const actionSeconds = Math.max(0, Number(item.actionSeconds) || 0);
        if (unit && (!Number.isFinite(pauseSeconds) || !Number.isFinite(actionSeconds) || pauseSeconds + actionSeconds > duration)) throw badPlan("单镜动作与气口超过时长预算，请拆分情节", index);
        const speakingSeconds = duration - pauseSeconds - actionSeconds;
        if (dialogue && (speakingSeconds <= 0 || countDialogueChars(dialogue) > speakingSeconds * 6)) {
          throw badPlan("H3 分镜对白时长预算不足，请增加分镜，不能缩写或截断原文", index);
        }
        if (dialogue && pauseSeconds > 0 && countDialogueChars(dialogue) >= speakingSeconds * 5) {
          throw badPlan("H3 分镜禁止5字/秒及以上再叠加气口，请增加分镜而非加速", index);
        }
        const shot = { ...item, id: "", start, duration, dialogue, pauseSeconds, actionSeconds, refs: { characters, scene, props }, videoMode: "图生视频", h3Prompt,
          ...(continuity ? { continuity } : {}),
          ...(!dialogue ? { speakerId: "", speakingCharacterId: "" } : {}),
        };
        start += duration;
        return shot;
      });
      if (unit && data.done) {
        // 仅验证可确定的原文发声句；保留重复次数和顺序，允许同一句跨多镜拆分。
        const spoken = [...previous, ...planned].map((shot) => String(shot.dialogue || "").replace(/\s/g, "")).join("");
        let cursor = 0;
        for (const line of explicitSourceDialogue(body, compactAssets.characters)) {
          const expected = line.replace(/\s/g, "");
          const found = spoken.indexOf(expected, cursor);
          if (found < 0) throw badPlan("done=true 但原文仍有明确对白未覆盖，请保留原句并继续分镜，不得提前结束");
          cursor = found + expected.length;
        }
      }
      const shots = normalizeShots(planned, { maxShotSeconds: seconds, chapterId: chapter.id, max: MAX_SHOTS_PER_CHAPTER }).map((shot, index) => ({
        ...shot,
        ...(unit ? { id: `shot-${previous.length + index + 1}`, seq: previous.length + index + 1 } : {}),
        dialogue: planned[index].dialogue,
        refs: planned[index].refs,
        h3Prompt: planned[index].h3Prompt,
        ...(planned[index].continuity ? { continuity: planned[index].continuity } : {}),
      }));
      return unit ? { shots, done: data.done } : { shots, truncated };
    };
    if (unit) return generateUnit(options, "drama_ai_bad_h3_plan", validate);
    const { data, truncated } = await generateJson(options, "drama_ai_bad_h3_plan", "shots");
    return validate(data, truncated);
  }

  async function h3PlanUnit(options) {
    return h3Plan(options, { unit: true });
  }

  async function assetUnit({ idea, synopsis, chapters = [], style = "", assets = {}, music = true, ...generation }) {
    const digest = (Array.isArray(chapters) ? chapters : []).filter((chapter) => chapter && (chapter.content || chapter.outline))
      .map((chapter) => ({ seq: chapter.seq, title: text(chapter.title, 200), outline: text(chapter.outline, 1200), content: text(chapter.content, 4000) }));
    if (!text(idea) && !text(synopsis) && !digest.length) throw new DramaAiError("请先填写故事想法", { status: 400, code: "drama_idea_required" });
    const prefixes = { characters: "char", scenes: "scene", props: "prop", musics: "music" };
    const compactAssets = Object.fromEntries(Object.keys(prefixes).map((kind) => [kind,
      (Array.isArray(assets[kind]) ? assets[kind] : []).filter(Boolean).map((item) => ({ id: text(item.id, 64), name: text(item.name, 120), description: text(item.description, 160) })),
    ]));
    const existing = Object.values(compactAssets).flat();
    const ids = new Set(existing.map((item) => duplicateKey(item.id)).filter(Boolean));
    const names = new Set(existing.map((item) => duplicateKey(item.name)).filter(Boolean));
    const code = "drama_ai_bad_asset_unit";
    return generateUnit({
      ...generation, maxTokens: 2048, temperature: 0.5,
      system: [
        ...BASE_RULES,
        "本次只抽取一个尚不存在、故事真实需要的可复用素材，并写完该素材的完整 prompt。不输出素材数组，不重写已有素材。",
        '只输出紧凑 JSON：{"done":false,"kind":"characters","item":{"id":"char-2","name":"姓名","description":"固定外观与服装或环境设定","prompt":"可直接生成的完整提示词","voice":"人物固定音色，可选"}}。kind 只能为 characters/scenes/props/musics。',
        '没有更多未存在素材时输出 {"done":true}，不要为了凑数新增。若本次是最后一个素材，可携带 item 并令 done=true。done 必须是布尔值。',
        "ID 与名称不得和任何已有素材重复，不要把同一人物改名后再抽取。人物保持脸、服装、发型和音色一致。",
        music ? "音乐素材可用 musics，prompt 必须包含情绪、乐器和节奏。" : "背景音乐关闭，禁止生成 kind=musics 或任何音乐素材。",
        style ? `画面风格：${text(style, 1000)}` : "",
      ].filter(Boolean).join("\n"),
      userText: [
        `故事想法：\n${text(idea, MAX_IDEA_CHARS)}`,
        `故事梗概：\n${text(synopsis, 4000)}`,
        `章节摘要：\n${JSON.stringify(digest)}`,
        `已有素材短摘要（只供去重，不重写）：\n${JSON.stringify(compactAssets)}`,
      ].join("\n\n"),
    }, code, (data) => {
      const fail = (message) => { throw new DramaAiError(message, { code }); };
      if (typeof data.done !== "boolean" || Object.keys(data).some((key) => !["done", "kind", "item"].includes(key))) fail("素材单项必须含布尔值 done，不能输出数组或额外字段");
      if (data.item === undefined) {
        if (!data.done || data.kind !== undefined) fail("没有素材时必须只返回 done=true");
        return { done: true };
      }
      if (!Object.hasOwn(prefixes, data.kind) || (!music && data.kind === "musics")) fail("素材类别无效或背景音乐已关闭");
      if (!data.item || typeof data.item !== "object" || Array.isArray(data.item)) fail("本次只能返回一个素材对象");
      const name = unitText(data.item.name, 120, code);
      const prompt = unitText(data.item.prompt ?? data.item.image_prompt, 3000, code);
      let id = data.item.id === undefined ? "" : unitText(data.item.id, 64, code);
      if (ids.has(duplicateKey(id)) || names.has(duplicateKey(name))) fail("素材 ID 或名称与已有素材重复，必须返回尚不存在的素材");
      if (!id) {
        let index = 1;
        while (ids.has(duplicateKey(`${prefixes[data.kind]}-${index}`))) index += 1;
        id = `${prefixes[data.kind]}-${index}`;
      }
      const item = normalizeAssetList([{ ...data.item, id, name, prompt }], prefixes[data.kind], data.kind)[0];
      return { done: data.done, kind: data.kind, item };
    });
  }

  /** 素材库：只抽素材，不出分镜（想先定人物/场景再排镜头时用）。 */
  async function assets({ idea, synopsis, chapters = [], style = "", cloud, engine, signal, onProgress, music = true }) {
    const digest = (Array.isArray(chapters) ? chapters : [])
      .filter((chapter) => chapter.outline || chapter.content)
      .slice(0, 12)
      .map((chapter) => `第${chapter.seq}章《${chapter.title}》：${(chapter.content || chapter.outline).slice(0, 600)}`)
      .join("\n");
    const userText = [
      text(idea, 4000) ? `故事想法：\n${text(idea, 4000)}` : "",
      text(synopsis, 3000) ? `故事梗概：\n${text(synopsis, 3000)}` : "",
      style ? `画面风格：${style}` : "",
      digest ? `章节摘要：\n${digest}` : "",
    ].filter(Boolean).join("\n\n");
    if (!userText.trim()) throw new DramaAiError("请先填写故事想法", { status: 400, code: "drama_idea_required" });
    const { data } = await generateJson({ ...assetsPrompt({ music }), userText, cloud, engine, signal, onProgress, maxTokens: 8192, temperature: 0.5 }, "drama_ai_bad_assets", ["characters", "scenes", "props", ...(music ? ["musics"] : [])]);
    const result = {
      characters: normalizeAssetList(data.characters, "char", "characters"),
      scenes: normalizeAssetList(data.scenes, "scene", "scenes"),
      props: normalizeAssetList(data.props, "prop", "props"),
    };
    // 关了背景音乐就不要再往素材库里灌 music 记录：它会在素材页留一堆永远不生成的坑。
    if (music) result.musics = normalizeAssetList(data.musics, "music", "musics");
    return result;
  }

  /**
   * 整剧锁定表：把素材库收敛成服装/发型/音色/位置锁 + 统一参考图编号。
   * 模型只能引用已存在的素材 id，否则后面镜头会引用到不存在的参考图。
   */
  async function locks({ assets = {}, idea = "", synopsis = "", style = "", musicEnabled = false, cloud, engine, signal, onProgress }) {
    const parts = [
      text(idea, 4000) ? `故事想法：\n${text(idea, 4000)}` : "",
      text(synopsis, 3000) ? `故事梗概：\n${text(synopsis, 3000)}` : "",
      style ? `画面风格：${style}` : "",
      "现有素材（JSON）：\n" + JSON.stringify({
        characters: (assets.characters || []).map((item) => ({ id: item.id, name: item.name, description: item.description, prompt: item.prompt, voice: item.voice })),
        scenes: (assets.scenes || []).map((item) => ({ id: item.id, name: item.name, description: item.description, prompt: item.prompt })),
        props: (assets.props || []).map((item) => ({ id: item.id, name: item.name, description: item.description, prompt: item.prompt })),
      }),
    ].filter(Boolean).join("\n\n");
    if (!(assets.characters || []).length && !(assets.scenes || []).length) throw new DramaAiError("素材库还是空的，先抽取素材再生成锁定表", { status: 400, code: "drama_assets_required" });
    const { data } = await generateJson({ ...locksPrompt({ style, musicEnabled }), userText: parts, cloud, engine, signal, onProgress, maxTokens: 8192, temperature: 0.4 }, "drama_ai_bad_locks", ["characters", "scenes"]);
    const lockSheet = normalizeLockSheet(data, assets);
    if (!lockSheet.characters.length && !lockSheet.scenes.length) throw new DramaAiError("模型没有给出可用的锁定表", { status: 502, code: "drama_ai_empty_locks" });
    return lockSheet;
  }

  /**
   * H3 六段式编译。批量做但每批都带完整锁定表：单镜头一次请求在几十集的项目里太慢。
   * 只编译有 positive 的镜头；结果按 shotId 回贴，缺失的留给下一轮断点续跑。
   */
  async function h3({ shots = [], locks = {}, style = "", musicEnabled = false, cloud, engine, signal, onProgress, batchSize = 3 }) {
    const targets = (Array.isArray(shots) ? shots : []).filter((shot) => text(shot?.positive, 4000));
    if (!targets.length) throw new DramaAiError("没有可编译的镜头，先生成分镜", { status: 400, code: "drama_shots_required" });
    const size = positiveInt(batchSize, 3, 1, 8);
    const compiled = new Map();
    const lockDigest = {
      pictureOrder: locks.pictureOrder || [],
      characters: (locks.characters || []).map((item) => ({ name: item.name, speakerId: item.speakerId, outfitLock: item.outfitLock, hairLock: item.hairLock, voiceLock: item.voiceLock, positionLock: item.positionLock, assetId: item.assetId })),
      scenes: (locks.scenes || []).map((item) => ({ name: item.name, layoutLock: item.layoutLock, lightLock: item.lightLock, assetId: item.assetId })),
      props: (locks.props || []).map((item) => ({ name: item.name, lock: item.lock, assetId: item.assetId })),
    };
    const prompt = h3CompilePrompt();
    for (let offset = 0; offset < targets.length; offset += size) {
      if (signal?.aborted) throw new DramaAiError("生成已取消", { status: 400, code: "cancelled" });
      const batch = targets.slice(offset, offset + size);
      const batchInfo = { batch: Math.floor(offset / size) + 1, batchCount: Math.ceil(targets.length / size), batchSize: batch.length };
      const batchProgress = (event) => reportProgress(onProgress, { ...event, ...batchInfo });
      batchProgress({ phase: "h3_batch", message: `正在编译 H3 第 ${batchInfo.batch}/${batchInfo.batchCount} 批` });
      const userText = [
        style ? `整体风格：${style}` : "",
        musicEnabled ? "" : "本剧无 BGM，non_diegetic_music 固定为 N/A。",
        `锁定表（整剧唯一）：\n${JSON.stringify(lockDigest)}`,
        `待编译镜头：\n${JSON.stringify(batch.map((shot) => ({
          id: shot.id,
          title: shot.title,
          duration: shot.duration,
          start: shot.start,
          shotType: shot.shotType,
          cameraAngle: shot.cameraAngle,
          storyBeat: shot.storyBeat,
          actionProgression: shot.actionProgression,
          dialogue: shot.dialogue,
          speakerId: shot.speakerId,
          speakingCharacterId: shot.speakingCharacterId,
          pauseSeconds: shot.pauseSeconds,
          pace: shot.pace,
          positionLock: shot.positionLock,
          positive: shot.positive,
          negative: shot.negative,
          refs: shot.refs,
        })))}`,
        '输出 {"prompts":[{"shotId":"..."}]}，每条必须包含六个字段，prompt 条数与输入镜头数一致。',
      ].filter(Boolean).join("\n\n");
      const { data } = await generateJson({ ...prompt, userText, cloud, engine, signal, onProgress: batchProgress, maxTokens: 8192, temperature: 0.35 }, "drama_ai_bad_h3", "prompts");
      const list = Array.isArray(data?.prompts) ? data.prompts : [];
      for (const item of list) {
        const shotId = text(item?.shotId, 64);
        if (!shotId || !isCompleteH3Prompt(item)) continue;
        compiled.set(shotId, {
          subject_definitions: text(item.subject_definitions, 60000),
          summary: text(item.summary, 60000),
          retention_analysis: text(item.retention_analysis, 60000),
          detailed_description: text(item.detailed_description, 60000),
          overall_soundscape: text(item.overall_soundscape, 60000),
          non_diegetic_music: text(item.non_diegetic_music, 60000),
        });
      }
    }
    const results = targets.map((shot) => ({ shotId: shot.id, h3Prompt: compiled.get(shot.id) || null }));
    const missing = results.filter((item) => !item.h3Prompt).map((item) => item.shotId);
    return { results, missing };
  }

  return { novel, chapters, chapterContent, storyboard, h3Plan, assets, locks, h3, novelSetup, chapterOutline, chapterPart, h3PlanUnit, assetUnit };
}
