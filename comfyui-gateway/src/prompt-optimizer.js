import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { applyModelAliases } from "./runner.js";
import { applyLocalLlmSettings } from "./local-llm.js";
import { ensureSpeakerTags } from "./speaker-tags.js";
import { deepClone, sleep, truncate } from "./util.js";
import { requestAgentCloudJson } from "./agent-cloud.js";
import { validateLocalH3Workflow } from "./h3-prompt-workflow.js";

const MODES = new Set([
  "全参考模式(Reference to Video)",
  "文生视频(T2VA)",
  "首帧图生视频(I2VA)",
  "首尾帧视频(FL2VA)",
  "尾帧图生视频(L2VA)",
]);

export class PromptOptimizeError extends Error {
  constructor(message, { status = 500, code = "prompt_optimize_failed", details } = {}) {
    super(message);
    this.name = "PromptOptimizeError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function historyCompleted(history) {
  if (!history) return false;
  if (history.status?.completed === true) return true;
  if (history.status?.status_str === "success") return true;
  return Boolean(history.outputs && Object.keys(history.outputs).length);
}

function historyError(history) {
  if (history?.status?.status_str !== "error") return "";
  const messages = Array.isArray(history.status.messages) ? history.status.messages.flat() : [];
  return messages
    .map((item) => (typeof item === "string" ? item : item?.message || JSON.stringify(item)))
    .filter(Boolean)
    .join("；") || "ComfyUI 执行失败";
}

function imageValue(uploaded) {
  if (!uploaded) return "";
  return uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
}

function outputText(history) {
  const outputs = history?.outputs || {};
  const direct = outputs["4"]?.text?.[0] || outputs["4"]?.input_text?.[0];
  if (typeof direct === "string" && direct.trim()) return direct;
  for (const output of Object.values(outputs)) {
    for (const key of ["text", "input_text"]) {
      const value = output?.[key]?.[0];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  return "";
}

const THINK_BLOCK_RE = /<(think|thinking|analysis|reasoning|scratchpad)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
const META_LINE_RE = /^(?:[-*#>\s]*)?(?:\*\*)?(?:思考过程|思考|分析|推理|说明|解释|备注|注意|Thinking|Analysis|Reasoning|Explanation|Notes?)(?:\*\*)?\s*[:：]/i;

function stripReasoning(text) {
  let out = String(text || "");
  out = out.replace(THINK_BLOCK_RE, "");
  out = out.replace(/<\|[^|]{1,60}\|>/g, "");
  out = out.replace(/^\s*```[a-zA-Z0-9_-]*\s*\n?/, "").replace(/\n?```\s*$/, "");
  const kept = [];
  for (const line of out.split(/\r?\n/)) {
    if (META_LINE_RE.test(line.trim())) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

function sanitizeH3Prompt(text) {
  let out = stripReasoning(text);
  const reference = out.search(/subject_definitions\s*:/i);
  const main = out.search(/integrated_multimodal_description\s*:/i);
  if (reference >= 0 && (main < 0 || reference < main)) out = out.slice(reference);
  else if (main > 0) out = out.slice(main);
  else if (main < 0) {
    const alt = out.search(/overall_soundscape\s*:|non_diegetic_music\s*:/i);
    if (alt > 0) out = out.slice(alt);
  }
  out = out.replace(/\n{2,}(?:思考过程|分析|推理|解释|备注|说明)\s*[:：][\s\S]*$/i, "");
  out = out.replace(/^(最终提示词|输出结果|输出|结果|Prompt)\s*[:：]\s*/i, "");
  return out.trim();
}

function lastShotIndex(text) {
  const matches = [...String(text || "").matchAll(/\[Shot\s+(\d+)\]/gi)].map((match) => Number(match[1]));
  return matches.length ? Math.max(...matches) : 1;
}

function ensureFrameAlignmentPrompt(text, mode, duration) {
  const body = String(text || "").trim();
  if (!body) return body;
  if (!/首帧图生视频|首尾帧视频|尾帧图生视频|I2VA|FL2VA|L2VA/i.test(String(mode || ""))) return body;
  const content = body.replace(/^(?:For the target video, at 0\.00 seconds[^\n]*|How the reference pictures align[^\n]*)\s*\n+/i, "").trim();
  const seconds = Number(duration) > 0 ? Number(duration) : 5;
  const time = seconds.toFixed(2);
  const last = lastShotIndex(content);
  if (/首帧图生视频|I2VA/i.test(mode)) {
    return `For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\n${content}`;
  }
  if (/首尾帧视频|FL2VA/i.test(mode)) {
    return `How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot ${last}) aligns with the ${time}-second mark of the target video.\n\n${content}`;
  }
  return `How the reference pictures align with the target video — <Picture 1> (from [Shot ${last}]) aligns with the ${time}-second mark of the target video.\n\n${content}`;
}

function sanitizeImagePrompt(text) {
  let out = stripReasoning(text);
  for (const marker of ["最终提示词：", "最终提示词:", "提示词：", "提示词:", "**Prompt:**", "Prompt:", "输出：", "输出:"]) {
    const index = out.lastIndexOf(marker);
    if (index >= 0) out = out.slice(index + marker.length).trim();
  }
  const paragraphs = out.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean);
  const metaStart = /^(?:思考|分析|推理|我们|首先|用户|需求|要求|说明|注|最终|The user|We need|Let me|I need|Analysis|Reasoning|Explanation|Here'?s|Okay|Sure)/i;
  while (paragraphs.length > 1 && metaStart.test(paragraphs[0])) paragraphs.shift();
  out = paragraphs.join("\n\n").trim();
  out = out.replace(/^```[a-zA-Z]*\s*/, "").replace(/```$/, "").trim();
  out = out.replace(/^["“「']+|["”」']+$/g, "").trim();
  return out;
}

function sanitizeCaption(text) {
  let out = stripReasoning(text);
  out = out.replace(/^(?:画面描述|图片描述|描述|Caption)\s*[:：]\s*/i, "");
  const paragraphs = out.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean);
  const metaStart = /^(?:思考|分析|推理|我们|首先|用户|需求|要求|说明|注|The user|We need|Let me|I need|Analysis|Reasoning|Explanation|Here'?s|Okay|Sure)/i;
  while (paragraphs.length > 1 && metaStart.test(paragraphs[0])) paragraphs.shift();
  return paragraphs.join("\n\n").trim();
}

function cloudChatUrl(baseUrl) {
  const url = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!url) throw new PromptOptimizeError("云端 API 未配置 Base URL", { status: 400, code: "cloud_not_configured" });
  if (/\/chat\/completions$/i.test(url)) return url;
  if (/\/v\d+$/i.test(url)) return `${url}/chat/completions`;
  return `${url}/v1/chat/completions`;
}

const H3_SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts", "skills", "h3-prompt-writing");
const SHORT_DRAMA_SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts", "skills", "short-drama-h3-prompt");
let h3SkillFiles = null;
let shortDramaSkillFiles = null;

/**
 * 短剧 skill 是给人按「工作流程 → 分镜表 → 六段式 → 交付检查」四步走的操作手册。
 * 这里只要它后半段的生成规范，所以剥掉流程性章节：
 * - 工作流程 / 交付检查清单：面向多轮人工协作，单次改写用不上
 * - 分镜表规范：我们只返回六段式正文，不返回分镜表
 * - 与 h3-prompt-writing 的关系 / 模板文件：说明性内容，不是规则
 * 保留的是真正会改变输出的部分：核心原则、六段式字段写法、人物三层加固、
 * 位置锁定、参考图编号、说话镜头锁人、常见错误清单。
 */
const SHORT_DRAMA_DROP_SECTIONS = new Set([
  "工作流程",
  "分镜表规范",
  "交付检查清单",
  "与 h3-prompt-writing skill 的关系",
  "模板文件",
]);

/** template.md 里的分镜表模板同样不参与输出。 */
const SHORT_DRAMA_TEMPLATE_DROP_SECTIONS = new Set(["一、分镜表模板"]);

function stripShortDramaSections(markdown, dropSections = SHORT_DRAMA_DROP_SECTIONS) {
  const lines = markdown.split(/\r?\n/);
  const kept = [];
  let dropping = false;
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) dropping = dropSections.has(heading[1]);
    if (!dropping) kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function loadShortDramaSkillFiles() {
  if (shortDramaSkillFiles !== null) return shortDramaSkillFiles;
  try {
    shortDramaSkillFiles = {
      skill: stripShortDramaSections(fs.readFileSync(path.join(SHORT_DRAMA_SKILL_DIR, "SKILL.md"), "utf8")),
      template: stripShortDramaSections(fs.readFileSync(path.join(SHORT_DRAMA_SKILL_DIR, "references", "template.md"), "utf8"), SHORT_DRAMA_TEMPLATE_DROP_SECTIONS),
    };
  } catch (error) {
    shortDramaSkillFiles = { error };
  }
  return shortDramaSkillFiles;
}

function loadH3SkillFiles() {
  if (h3SkillFiles !== null) return h3SkillFiles;
  try {
    h3SkillFiles = {
      skill: fs.readFileSync(path.join(H3_SKILL_DIR, "SKILL.md"), "utf8").trim(),
      base: fs.readFileSync(path.join(H3_SKILL_DIR, "references", "base-en.txt"), "utf8").trim(),
      reference: fs.readFileSync(path.join(H3_SKILL_DIR, "references", "ref-en.txt"), "utf8").trim(),
    };
  } catch (error) {
    h3SkillFiles = { error };
  }
  return h3SkillFiles;
}

function normalizePromptLanguage(value) {
  return String(value || "").toLowerCase() === "en" ? "en" : "zh";
}

function h3LanguageDirective(language) {
  if (normalizePromptLanguage(language) === "en") {
    return "Write every field body in English. Keep dialogue, lyrics, and on-screen visible text in their original language; Chinese dialogue stays Chinese inside <d>[Chinese]...</d>. Official field names stay English.";
  }
  return "字段正文全部使用中文（覆盖 skill 默认英文）；台词、旁白、歌词保留原文语言（中文仍为中文）；官方字段名保留英文。";
}

/** 全参考模式判定：短剧规范与 Ref2VA 的六段式字段一一对应，其它模式用不上。 */
function isFullReferenceMode(mode) {
  return /全参考|Ref2VA|Reference to Video/i.test(String(mode || ""));
}

/**
 * 组装云端 H3 系统提示词。
 *
 * 全参考模式（Ref2VA）额外叠加短剧 skill 的生产规范：人物服装/发型/位置锁定、
 * 语速与气口、说话镜头锁人。这些是短剧场景反复踩坑后总结的硬约束，
 * 恰好也是 Ref2VA 六段式最容易写坏的地方。
 *
 * 其它模式（T2VA/I2VA/FL2VA/L2VA）只用 h3-prompt-writing：它们没有「参考图编号」
 * 「整集统一」这类概念，塞进来只会稀释真正相关的格式要求。
 *
 * 两个 skill 的定位互补而非替代：h3-prompt-writing 管六段式字段格式，
 * short-drama-h3-prompt 管生成质量。短剧 skill 自己也声明了要配合前者使用。
 */
function buildCloudH3System(mode, duration, language) {
  const files = loadH3SkillFiles();
  if (files.error) {
    throw new PromptOptimizeError("H3 提示词 Skill 文件缺失，请检查 comfyui-gateway/prompts/skills/h3-prompt-writing", {
      status: 500,
      code: "missing_h3_skill",
    });
  }
  const reference = isFullReferenceMode(mode);
  const guide = reference ? `${files.base}\n\n${files.reference}` : files.base;

  let dramaBlock = "";
  if (reference) {
    const drama = loadShortDramaSkillFiles();
    if (drama.error) {
      throw new PromptOptimizeError("短剧提示词 Skill 文件缺失，请检查 comfyui-gateway/prompts/skills/short-drama-h3-prompt", {
        status: 500,
        code: "missing_short_drama_skill",
      });
    }
    dramaBlock = `\n\n${drama.skill}\n\n${drama.template}`;
  }

  // 短剧 skill 默认让你先出分镜表再写提示词。接口只返回六段式正文，
  // 所以这里明确压掉分镜表，避免模型把表格塞进结果里被 sanitize 截断。
  const dramaOutputRule = reference
    ? "\n分镜表只在内部推演使用，不要输出到结果里；结果只包含 H3 六段式正文。"
    : "";

  return `${files.skill}\n\n${guide}${dramaBlock}\n\n## 本次任务
模式：${mode}
时长：${duration} 秒
输出语言：${h3LanguageDirective(language)}
参考图片（若有）已随消息附上：以图片内容为准，不要编造图中不存在的室内外、家具、陈设或光线。
对齐句由系统在正文前补充，正文不要另写。
只输出最终 H3 提示词正文，不要输出思考过程、分析、解释、Markdown 代码块或前后缀。${dramaOutputRule}`;
}

const CLOUD_IMAGE_SYSTEM_PROMPT = `你是 AI 生图提示词专家。请把用户输入改写为一条可直接使用的生图/图生图提示词，只输出最终提示词本身，不要输出任何思考过程、分析、解释、Markdown 代码块、标题或前后缀。

要求：主体明确，构图、镜头、光线、材质与风格具体；保留用户的主体和意图，不要编造品牌或画面文字；图生图时说明需要保留与需要改变的部分；输出语言与“输出语言”字段一致。`;

/**
 * 取出 finish_reason。
 *
 * 带推理的模型（reasoning_content）可能把全部 max_tokens 花在思考上，
 * 正文一个字都没有就被截断，finish_reason 是 "length"。
 * 不区分这种情况的话，调用方只能看到「内容是空的」，
 * 会归因成「模型没给 JSON」，而真正的原因是预算不够。
 */
function cloudFinishReason(data) {
  return String(data?.choices?.[0]?.finish_reason || "");
}

function cloudContent(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("");
  }
  return "";
}

/**
 * 云端 Base URL 的准入判定。
 *
 * 回环地址（127.0.0.0/8、::1、localhost）不在此列，默认放行：用户在本机跑一个
 * OpenAI 兼容的模型服务（LM Studio / Ollama / vLLM / llama.cpp）是最常见的
 * 本地推理用法，把它拦下来只会让人去翻环境变量。
 *
 * 其余内网/链路本地/保留段仍然需要 ALLOW_PRIVATE_CLOUD=1：那些地址会把请求
 * 送到局域网里的其他设备，性质与「本机自用」不同，不该默认开门。
 */
function isPrivateHost(host) {
  return (
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^(fc|fd)[0-9a-f]{2}:/.test(host) ||
    /^fe80:/.test(host) ||
    host.endsWith(".local")
  );
}

function assertCloudBaseUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new PromptOptimizeError("云端 Base URL 无效", { status: 400, code: "cloud_invalid_url" });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PromptOptimizeError("云端 Base URL 只支持 http/https", { status: 400, code: "cloud_invalid_url" });
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isPrivateHost(host) && String(process.env.ALLOW_PRIVATE_CLOUD || "") !== "1") {
    throw new PromptOptimizeError("云端 Base URL 指向内网地址，已拒绝；本机模型请使用 127.0.0.1，确需访问内网请设置 ALLOW_PRIVATE_CLOUD=1", { status: 400, code: "cloud_private_url" });
  }
  return url.toString();
}

function cloudErrorId(value, apiKey) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
    && (!apiKey || !value.includes(apiKey)) && !/^sk-/i.test(value) ? value : undefined;
}

function cloudInvalidResponseError(response, responseKind, apiKey, data) {
  const requestId = cloudErrorId(response.headers.get("x-request-id"), apiKey)
    || cloudErrorId(response.headers.get("request-id"), apiKey)
    || cloudErrorId(data?.request_id, apiKey);
  const hints = {
    "text/event-stream": "上游返回了 SSE 流式响应，但本次请求要求非流式 JSON；请检查服务端或代理是否忽略 stream:false，并确认接口支持非流式响应。",
    "text/html": "上游返回了 HTML 网页而非模型响应；请检查 Base URL 是否指向 API 接口，以及登录验证或反向代理配置。",
    malformed_json: "上游没有返回可解析的 JSON 响应；请检查 API 服务和反向代理日志，确认响应完整且为非流式 JSON。",
    invalid_envelope: "上游 JSON 不是有效的 Chat Completions 响应，或包含错误信息；请检查所选协议与接口是否匹配，并联系服务方核对日志。",
  };
  // 只保留有限元数据，不回显响应正文、解析错误、URL、密钥或上游错误文案。
  return new PromptOptimizeError(`云端 API 响应无效：${hints[responseKind]}`, {
    status: 502,
    code: "cloud_api_invalid_response",
    details: { upstreamStatus: response.status, responseKind, ...(requestId ? { requestId } : {}) },
  });
}

function isCloudChatEnvelope(data) {
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(data) || data.error != null || !Array.isArray(data.choices) || !data.choices.length) return false;
  const choice = data.choices[0];
  if (!object(choice) || !object(choice.message)) return false;
  if (choice.finish_reason != null && typeof choice.finish_reason !== "string") return false;
  const { content } = choice.message;
  // 空正文或 null 仍是有效响应；是否截断、拒绝或没有输出交给调用方判断。
  return content === null || typeof content === "string" || (Array.isArray(content) && content.every((part) => (
    typeof part === "string" || (object(part) && (typeof part.text === "string"
      || (part.type === "refusal" && typeof part.refusal === "string")))
  )));
}

function cloudHttpError({ response, data, apiKey, maxTokens, temperatureSent, imageCount }) {
  const upstreamRequestId = cloudErrorId(response.headers.get("x-request-id"), apiKey)
    || cloudErrorId(response.headers.get("request-id"), apiKey)
    || cloudErrorId(data?.request_id, apiKey)
    || cloudErrorId(/\b(req_[A-Za-z0-9_-]{8,120})\b/.exec(String(data?.error?.message ?? data?.message ?? ""))?.[1], apiKey);
  // Never expose arbitrary provider text: it can echo prompt fragments, URLs or credentials.
  // Keep only bounded metadata and a safe upstream request ID for log correlation.
  const details = {
    upstreamStatus: response.status,
    apiFormat: "openai",
    operation: "chat/completions",
    ...(upstreamRequestId ? { upstreamRequestId } : {}),
    request: { maxTokens, temperatureSent, stream: false, messageCount: 2, imageCount },
  };
  // 普通 400 不能推断为 token 截断、JSON 内容限制或随机失败，也不能盲目重试。
  const hint = response.status === 400
    ? "上游拒绝请求（HTTP 400），具体字段需在服务端日志中确认；本程序不会猜测原因或自动重发。"
    : `上游请求失败（HTTP ${response.status}）。`;
  return new PromptOptimizeError(
    `云端 API 失败：${hint}${upstreamRequestId ? ` 上游请求号：${upstreamRequestId}` : ""}`,
    { status: 502, code: response.status === 400 ? "cloud_api_bad_request" : "cloud_api_failed", details },
  );
}

// OpenAI 兼容协议在下面直接 fetch；其它协议才调用 requestAgentCloudJson。
// 不要只修 agent-cloud transport，就假定覆盖到了这条调用路径。
export async function cloudChat({ system, userText, images = [], cloud = {}, signal, temperature = 0.6, maxTokens = 4096, timeoutMs = 120000, responseFormat = null }) {
  const baseUrl = String(cloud.baseUrl || "").trim();
  const apiKey = String(cloud.apiKey || "").trim();
  const model = String(cloud.model || "").trim();
  if (!baseUrl || !apiKey || !model) {
    throw new PromptOptimizeError("云端 API 未配置：请先在设置中填写 Base URL、API Key 和模型", { status: 400, code: "cloud_not_configured" });
  }
  if (cloud.apiFormat && cloud.apiFormat !== "openai") {
    const started = Date.now();
    try {
      const content = images.length ? [{ type: "text", text: userText }, ...images.map(url => ({ type: "image_url", image_url: { url } }))] : userText;
      const data = await requestAgentCloudJson({ baseUrl, apiKey, apiFormat: cloud.apiFormat, request: {
        model, messages: [{ role: "system", content: system }, { role: "user", content }], max_tokens: maxTokens,
      } }, { signal });
      return { content: cloudContent(data), finishReason: cloudFinishReason(data), model, elapsedMs: Date.now() - started };
    } catch (error) {
      if (error?.code === "upstream_status" && /限流/.test(String(error?.message || ""))) {
        throw new PromptOptimizeError("云端 API 请求失败：上游限流（HTTP 429）", {
          status: 502,
          code: "cloud_api_failed",
          details: { upstreamStatus: 429 },
        });
      }
      throw new PromptOptimizeError("云端 API 请求失败，请检查所选协议、模型和服务配置", { status: error?.status || 502, code: error?.code || "cloud_api_failed" });
    }
  }
  assertCloudBaseUrl(baseUrl);
  const endpoint = cloudChatUrl(baseUrl);
  // 本机模型服务（LM Studio / Ollama / llama.cpp 等）对 temperature 的接受度不一：
  // 有的只允许 1，有的直接拿它当采样锁死输出。回环地址视为「本机自用」，
  // 不传该参数，让服务用自己的默认值。
  const isLoopbackEndpoint = (() => {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
      return host === "localhost" || host === "::1" || /^127\./.test(host);
    } catch {
      return false;
    }
  })();
  const userContent = images.length
    ? [{ type: "text", text: userText }, ...images.map((url) => ({ type: "image_url", image_url: { url } }))]
    : userText;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("云端 API 超时")), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const started = Date.now();
  const post = async (requestTemperature) => {
    const payload = {
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: userContent },
      ],
      max_tokens: maxTokens,
      // Streaming is deliberately disabled: this helper expects one JSON document.
      stream: false,
    };
    // 本机服务不传 temperature，交给模型自己的默认采样。
    if (!isLoopbackEndpoint) payload.temperature = requestTemperature;
    // 只有明确要求结构化输出时才带 response_format，避免老服务端直接 400。
    if (responseFormat) payload.response_format = responseFormat;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (response.ok && ["text/event-stream", "text/html"].includes(contentType)) {
      // 不等 SSE 流结束，更不能把流式片段悄悄当成 JSON；及时释放上游连接。
      void response.body?.cancel().catch(() => {});
      throw cloudInvalidResponseError(response, contentType, apiKey);
    }
    const text = await response.text();
    if (response.ok && /^\s*<(?:!doctype\s+html\b|html\b|head\b|body\b)/i.test(text)) {
      throw cloudInvalidResponseError(response, "text/html", apiKey);
    }
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      if (response.ok) throw cloudInvalidResponseError(response, "malformed_json", apiKey);
    }
    if (response.ok && !isCloudChatEnvelope(data)) {
      throw cloudInvalidResponseError(response, "invalid_envelope", apiKey, data);
    }
    return { response, text, data };
  };
  try {
    let { response, text, data } = await post(temperature);
    // 回环地址的请求体里本来就没有 temperature，重试成 1 也改变不了什么，直接跳过。
    if (!response.ok && !isLoopbackEndpoint && temperature !== 1) {
      const message = data?.error?.message || data?.message || text || "";
      // Kimi 等思考模型只接受 temperature=1；按报错重试一次，不维护模型名白名单。
      if (/invalid temperature|only\s+1\s+is\s+allowed/i.test(String(message))) {
        ({ response, text, data } = await post(1));
      }
    }
    if (!response.ok) {
      // Preserve only safe, bounded diagnostics. A normal 400 may signal protocol, model,
      // routing or endpoint limitations; do not guess, reshape the request or auto-retry it.
      throw cloudHttpError({
        response,
        data,
        apiKey,
        maxTokens,
        temperatureSent: !isLoopbackEndpoint,
        imageCount: images.length,
      });
    }
    return { content: cloudContent(data), finishReason: cloudFinishReason(data), model, elapsedMs: Date.now() - started };
  } catch (error) {
    if (error instanceof PromptOptimizeError) throw error;
    if (error?.name === "AbortError") {
      throw new PromptOptimizeError("云端 API 请求已取消或超时", { status: 504, code: "cloud_api_timeout" });
    }
    throw new PromptOptimizeError(`云端 API 请求失败：${error?.message || error}`, { status: 502, code: "cloud_api_failed" });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

async function cloudOptimize({ prompt, mode, duration, referenceNote, language, uploadedImages = [], cloudImages = [], imageCount = 0, cloud = {}, signal }) {
  const outputLanguage = normalizePromptLanguage(language);
  const imageTotal = cloudImages.length || uploadedImages.length || Number(imageCount) || 0;
  const imageLine = imageTotal
    ? cloudImages.length
      ? `参考图片：${imageTotal} 张（已随消息附上，以图片为准；不要编造图中不存在的场景、陈设、家具或光线）`
      : `参考图片：${imageTotal} 张（云端未附图片，仅使用文字说明；不要编造未看到的场景细节）`
    : "";
  const frameGuide = /I2VA/i.test(mode)
    ? "首帧图生视频：从 <Picture 1> 的 0.00 秒首帧开始向后发展，不要换成别的底图。"
    : /FL2VA/i.test(mode)
      ? "首尾帧视频：从 Picture 1 连续过渡到 Picture 2，优先单镜头，最后一镜落到尾帧。"
      : /L2VA/i.test(mode)
        ? "尾帧图生视频：从合理的前置状态收敛到结尾的 <Picture 1>。"
        : "";
  const userText = [
    `任务类型：${mode}`,
    `视频时长：${duration} 秒`,
    `输出语言：${outputLanguage === "en" ? "英文（正文英文，台词保留原文语言）" : "中文"}`,
    frameGuide ? `画面路径：${frameGuide}` : "",
    referenceNote ? `参考素材说明：${referenceNote}` : "",
    imageLine,
    `用户原始提示词：\n${prompt}`,
  ].filter(Boolean).join("\n");
  const system = buildCloudH3System(mode, duration, outputLanguage);
  const { content, model, elapsedMs } = await cloudChat({ system, userText, images: cloudImages, cloud, signal });
  const sanitized = sanitizeH3Prompt(content);
  if (!sanitized) throw new PromptOptimizeError("云端 API 没有返回提示词", { status: 502, code: "no_prompt_output" });
  const speaker = ensureSpeakerTags(sanitized);
  return {
    prompt: speaker.prompt,
    mode,
    duration,
    provider: "cloud",
    model,
    elapsedMs,
    speakerTags: { fixed: speaker.fixed, issues: speaker.issues },
  };
}

async function cloudOptimizeImage({ prompt, mode, language, imageCount = 0, cloud = {}, signal }) {
  const userText = [
    `任务模式：${mode}`,
    `输出语言：${String(language || "zh").toLowerCase() === "en" ? "英文" : "中文"}`,
    imageCount ? `参考图片：${imageCount} 张（云端模式仅使用文字说明）` : "",
    `用户原始提示词：\n${prompt}`,
  ].filter(Boolean).join("\n");
  const { content, model, elapsedMs } = await cloudChat({ system: CLOUD_IMAGE_SYSTEM_PROMPT, userText, cloud, signal });
  const result = sanitizeImagePrompt(content);
  if (!result) throw new PromptOptimizeError("云端 API 没有返回提示词", { status: 502, code: "no_prompt_output" });
  return { prompt: result, mode, provider: "cloud", model, elapsedMs };
}

export function createPromptOptimizer({ config, comfy, logger, modelAliasFor = null, userModelAliasFor = null, loaderSpecs = undefined, localLlmSettings = null }) {
  // 全局配置最后应用，避免旧模板和模糊别名覆盖用户显式选择。
  function withLocalLlm(workflow) {
    return applyLocalLlmSettings(workflow, typeof localLlmSettings === "function" ? localLlmSettings() : localLlmSettings);
  }
  // loaderSpecs 允许传 getter：网关启动扫描可能还没完成，不能拿旧快照。
  function withAliases(workflow) {
    const specs = typeof loaderSpecs === "function" ? loaderSpecs() : loaderSpecs;
    const aliased = applyModelAliases(workflow, modelAliasFor, specs);
    if (aliased !== workflow) logger?.info?.("提示词优化/反推模板已应用模型别名");
    return withLocalLlm(aliased);
  }
  const workflowPath = path.join(config.rootDir, "prompts", "h3-prompt-enhance.json");
  const imageWorkflowPath = path.join(config.rootDir, "prompts", "image-prompt-enhance.json");
  const captionWorkflowPath = path.join(config.rootDir, "prompts", "image-caption.json");
  const captionFlorenceWorkflowPath = path.join(config.rootDir, "prompts", "image-caption-florence.json");
  let template = null;
  let imageTemplate = null;
  let captionTemplate = null;
  let captionFlorenceTemplate = null;

  function workflowTemplate() {
    if (!template) template = JSON.parse(fs.readFileSync(workflowPath, "utf8"));
    return deepClone(template);
  }

  function imageWorkflowTemplate() {
    if (!imageTemplate) imageTemplate = JSON.parse(fs.readFileSync(imageWorkflowPath, "utf8"));
    return deepClone(imageTemplate);
  }

  function captionWorkflowTemplate(engine) {
    if (engine === "florence") {
      if (!captionFlorenceTemplate) captionFlorenceTemplate = JSON.parse(fs.readFileSync(captionFlorenceWorkflowPath, "utf8"));
      return deepClone(captionFlorenceTemplate);
    }
    if (!captionTemplate) captionTemplate = JSON.parse(fs.readFileSync(captionWorkflowPath, "utf8"));
    return deepClone(captionTemplate);
  }

  async function optimize({ prompt, mode, duration, referenceNote, language, uploadedImages = [], cloudImages = [], imageCount = 0, signal, onProgress, engine = "local", cloud = {} }) {
    if (signal?.aborted) throw new PromptOptimizeError("提示词优化已取消", { status: 400, code: "cancelled" });
    const text = String(prompt || "").trim();
    if (!text) throw new PromptOptimizeError("缺少提示词", { status: 400, code: "missing_prompt" });
    if (text.length > 8000) throw new PromptOptimizeError("提示词过长", { status: 400, code: "prompt_too_long" });
    const taskType = String(mode || "文生视频(T2VA)").trim();
    if (!MODES.has(taskType)) throw new PromptOptimizeError(`不支持的任务类型：${taskType}`, { status: 400, code: "invalid_mode" });
    const seconds = Number(duration);
    const optimizeSeconds = Number.isFinite(seconds) ? Math.min(15, Math.max(1, seconds)) : 5;
    const outputLanguage = normalizePromptLanguage(language);
    const images = uploadedImages.slice(0, 8);

    if (String(engine || "local").toLowerCase() === "cloud") {
      const cloudResult = await cloudOptimize({ prompt: text, mode: taskType, duration: optimizeSeconds, referenceNote, language: outputLanguage, uploadedImages: images, cloudImages: cloudImages.slice(0, 8), imageCount, cloud, signal });
      signal?.throwIfAborted();
      return { ...cloudResult, prompt: ensureFrameAlignmentPrompt(cloudResult.prompt, taskType, optimizeSeconds) };
    }

    const workflow = workflowTemplate();
    workflow["2"].inputs["输入提示词"] = text;
    workflow["2"].inputs["任务类型"] = taskType;
    workflow["2"].inputs["视频时长"] = optimizeSeconds;
    workflow["2"].inputs["参考素材说明"] = String(referenceNote || "").slice(0, 4000);
    if (images.length) {
      workflow["1"].inputs.mmproj = "mmproj-BF16.gguf";
      workflow["1"].inputs.chat_handler = "Qwen3.5";
      const imageLinks = {};
      images.forEach((uploaded, index) => {
        const nodeId = String(9101 + index);
        workflow[nodeId] = {
          class_type: "LoadImage",
          inputs: { image: imageValue(uploaded) },
          _meta: { title: `H3 Ref ${index + 1}` },
        };
        imageLinks[`inputs.input${index}`] = [nodeId, 0];
      });
      if (images.length > 1) {
        // Core list node preserves separate sizes/order and emits OUTPUT_IS_LIST,
        // which llama_cpp_instruct_adv (INPUT_IS_LIST) consumes without cropping.
        workflow["9200"] = { class_type: "CreateList", inputs: imageLinks };
        workflow["3"].inputs.images = ["9200", 0];
      } else workflow["3"].inputs.images = imageLinks["inputs.input0"];
    }
    const baseSystemPrompt = String(workflow["3"].inputs.system_prompt || "").trim();
    workflow["3"].inputs.system_prompt = `${baseSystemPrompt}${baseSystemPrompt ? "\n" : ""}${h3LanguageDirective(outputLanguage)}\n只输出最终提示词正文；禁止输出思考过程、分析、推理、解释、Markdown 代码块、前后缀或自我说明。`;

    // Only explicit user aliases are allowed for this LLM / vision pair. A fuzzy
    // Qwen3.8 mmproj match for the Qwen3.5 model is not a compatible replacement.
    const selectedWorkflow = withLocalLlm(applyModelAliases(workflow, userModelAliasFor, [
      { classType: "llama_cpp_model_loader", input: "model" },
      ...(images.length ? [{ classType: "llama_cpp_model_loader", input: "mmproj" }] : []),
    ]));
    if (signal?.aborted) throw new PromptOptimizeError("提示词优化已取消", { status: 400, code: "cancelled" });
    const objectInfo = await comfy.objectInfo({ signal });
    signal?.throwIfAborted();
    validateLocalH3Workflow(selectedWorkflow, objectInfo, { hasImages: images.length > 0 });
    const started = Date.now();
    let submitted;
    try {
      submitted = await comfy.submit(selectedWorkflow, { signal });
    } catch (error) {
      // 提交已发出但响应被中止时，不能据此断言 ComfyUI 没有开始执行。
      if (signal?.aborted) {
        throw new PromptOptimizeError("提示词任务取消失败：未知 promptId，无法确认取消，请检查 ComfyUI 队列", {
          status: 502, code: "prompt_optimize_cancel_failed", details: { reason: "prompt_id_unknown" },
        });
      }
      throw error;
    }
    const promptId = submitted.promptId;
    let running = true;
    let cancelPromise = null;
    const cancel = () => {
      if (!running) return Promise.resolve();
      if (!cancelPromise) cancelPromise = Promise.resolve().then(() => {
        if (!promptId) throw new Error("未知 promptId，无法确认取消");
        return typeof comfy.cancel === "function" ? comfy.cancel(promptId) : comfy.interrupt(promptId);
      });
      return cancelPromise;
    };
    const onAbort = () => {
      // 主流程等待同一个取消请求，事件回调不能产生未处理拒绝。
      void cancel().catch(() => {});
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      // 提交响应迟于取消到达时，仍先保留已知 ID，供取消失败后重试。
      onProgress?.({ promptId, progress: 0.1 });
      signal?.throwIfAborted();
      const deadline = Date.now() + 180000;
      let history = null;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        history = await comfy.history(promptId, { signal });
        signal?.throwIfAborted();
        const failure = historyError(history);
        if (failure) {
          running = false;
          throw new PromptOptimizeError(`提示词优化失败：${truncate(failure, 1200)}`, {
            status: 502,
            code: "comfy_execution_failed",
            details: failure,
          });
        }
        if (historyCompleted(history)) break;
        await delay(config.pollIntervalMs || 1000, undefined, { signal });
      }
      running = false;
      if (!historyCompleted(history)) {
        throw new PromptOptimizeError("提示词优化超时", { status: 504, code: "prompt_optimize_timeout" });
      }
      // TE_H3_Prompt_Enhancer is also an output node. Never mistake its
      // intermediate template for the generated response if inference is empty.
      const raw = String(history.outputs?.["4"]?.text?.[0] || history.outputs?.["4"]?.input_text?.[0] || "").trim();
      const result = sanitizeH3Prompt(raw);
      if (raw !== result) logger?.info?.(`prompt optimize sanitized ${raw.length}->${result.length}`);
      if (!result) {
        throw new PromptOptimizeError("提示词工作流没有返回文本", {
          status: 502,
          code: "no_prompt_output",
          details: history.outputs,
        });
      }
      logger?.info?.(`prompt optimize ${taskType} images=${images.length} ${promptId} ${Date.now() - started}ms`);
      const speaker = ensureSpeakerTags(result);
      if (speaker.fixed) logger?.info?.(`prompt optimize fixed ${speaker.fixed} speaker tag(s)`);
      if (speaker.issues.length) logger?.info?.(`prompt optimize speaker issues ${speaker.issues.length}`);
      return {
        prompt: ensureFrameAlignmentPrompt(speaker.prompt, taskType, optimizeSeconds),
        mode: taskType,
        duration: optimizeSeconds,
        promptId,
        elapsedMs: Date.now() - started,
        provider: "local",
        speakerTags: { fixed: speaker.fixed, issues: speaker.issues },
      };
    } catch (error) {
      if (!signal?.aborted) throw error;
      try {
        await cancel();
      } catch {
        throw new PromptOptimizeError("提示词任务取消失败，请检查 ComfyUI 队列", {
          status: 502, code: "prompt_optimize_cancel_failed",
          details: { promptId: promptId || null, ...(!promptId ? { reason: "prompt_id_unknown" } : {}) },
        });
      }
      throw new PromptOptimizeError("提示词优化已取消", { status: 400, code: "cancelled" });
    } finally {
      running = false;
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function optimizeImage({ prompt, mode, language, uploadedImages = [], imageCount = 0, signal, engine = "local", cloud = {} }) {
    const text = String(prompt || "").trim();
    if (!text) throw new PromptOptimizeError("缺少提示词", { status: 400, code: "missing_prompt" });
    if (text.length > 8000) throw new PromptOptimizeError("提示词过长", { status: 400, code: "prompt_too_long" });
    const images = uploadedImages.slice(0, 8);
    const useCloud = String(engine || "local").toLowerCase() === "cloud";
    const referenceCount = images.length || Math.max(0, Number(imageCount) || 0);
    const taskMode = String(mode || "").toLowerCase() === "image" ? "图生图" : referenceCount ? "图生图" : "文生图";
    if (!useCloud && taskMode === "图生图" && !images.length) {
      throw new PromptOptimizeError("图生图提示词优化需要至少 1 张参考图", { status: 400, code: "missing_reference_image" });
    }
    if (useCloud) {
      return cloudOptimizeImage({ prompt: text, mode: taskMode, language, imageCount: referenceCount, cloud, signal });
    }

    const workflow = imageWorkflowTemplate();
    workflow["1"].inputs["输入提示词"] = text;
    workflow["1"].inputs["任务模式"] = taskMode;
    workflow["1"].inputs["输出语言"] = language === "en" ? "英文" : "中文";
    workflow["1"].inputs["增强方式"] = "本地官方PE";
    workflow["1"].inputs["生成后自动卸载模型"] = true;
    images.forEach((uploaded, index) => {
      const nodeId = String(9101 + index);
      workflow[nodeId] = {
        class_type: "LoadImage",
        inputs: { image: imageValue(uploaded) },
        _meta: { title: `Image Ref ${index + 1}` },
      };
      workflow["1"].inputs[index === 0 ? "图片" : `图片${index + 1}`] = [nodeId, 0];
    });

    const started = Date.now();
    const submitted = await comfy.submit(withAliases(workflow), { signal });
    const promptId = submitted.promptId;
    let running = true;
    let cancelPromise = null;
    const cancel = () => {
      if (!running) return Promise.resolve();
      if (!cancelPromise) cancelPromise = typeof comfy.cancel === "function" ? comfy.cancel(promptId) : comfy.interrupt(promptId);
      return cancelPromise;
    };
    const onAbort = () => void cancel();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      const deadline = Date.now() + 180000;
      let history = null;
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          await cancel();
          throw new PromptOptimizeError("提示词优化已取消", { status: 400, code: "cancelled" });
        }
        history = await comfy.history(promptId);
        const failure = historyError(history);
        if (failure) {
          running = false;
          throw new PromptOptimizeError(`提示词优化失败：${truncate(failure, 1200)}`, {
            status: 502,
            code: "comfy_execution_failed",
            details: failure,
          });
        }
        if (historyCompleted(history)) break;
        await sleep(1000);
      }
      running = false;
      if (!historyCompleted(history)) {
        throw new PromptOptimizeError("提示词优化超时", { status: 504, code: "prompt_optimize_timeout" });
      }
      const raw = outputText(history).trim();
      const result = sanitizeImagePrompt(raw);
      if (raw !== result) logger?.info?.(`image prompt optimize sanitized ${raw.length}->${result.length}`);
      if (!result) {
        throw new PromptOptimizeError("提示词工作流没有返回文本", {
          status: 502,
          code: "no_prompt_output",
          details: history.outputs,
        });
      }
      logger?.info?.(`image prompt optimize ${taskMode} images=${images.length} ${promptId} ${Date.now() - started}ms`);
      return { prompt: result, mode: taskMode, promptId, elapsedMs: Date.now() - started, provider: "local" };
    } finally {
      running = false;
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function captionImage({ uploadedImages = [], cloudImages = [], language = "zh", instruction = "", engine = "qwen35", cloud = {}, signal }) {
    if (String(engine || "").toLowerCase() === "cloud") {
      const startedCloud = Date.now();
      if (!cloudImages.length) throw new PromptOptimizeError("云端反推需要 1 张图片", { status: 400, code: "missing_reference_image" });
      const englishCloud = String(language || "zh").toLowerCase() === "en";
      const systemCloud = String(instruction || "").trim() || (englishCloud ? CAPTION_SYSTEM_EN : CAPTION_SYSTEM_ZH);
      const { content, model } = await cloudChat({
        system: systemCloud,
        userText: englishCloud ? CAPTION_USER_EN : CAPTION_USER_ZH,
        images: cloudImages,
        cloud,
        signal,
      });
      return { prompt: content, engine: "cloud", model, elapsedMs: Date.now() - startedCloud };
    }
    const image = uploadedImages[0];
    if (!image) throw new PromptOptimizeError("反推提示词需要 1 张图片", { status: 400, code: "missing_reference_image" });
    const engineName = engine === "florence" ? "florence" : "qwen35";
    const english = String(language || "zh").toLowerCase() === "en";
    const workflow = captionWorkflowTemplate(engineName);
    workflow["1"].inputs["image"] = imageValue(image);
    if (engineName === "qwen35") {
      workflow["3"].inputs["system_prompt"] = String(instruction || "").trim() || (english ? CAPTION_SYSTEM_EN : CAPTION_SYSTEM_ZH);
      workflow["3"].inputs["custom_prompt"] = english ? CAPTION_USER_EN : CAPTION_USER_ZH;
    }

    const started = Date.now();
    const submitted = await comfy.submit(withAliases(workflow), { signal });
    const promptId = submitted.promptId;
    let running = true;
    let cancelPromise = null;
    const cancel = () => {
      if (!running) return Promise.resolve();
      if (!cancelPromise) cancelPromise = typeof comfy.cancel === "function" ? comfy.cancel(promptId) : comfy.interrupt(promptId);
      return cancelPromise;
    };
    const onAbort = () => {
      void cancel();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      const deadline = Date.now() + 180000;
      let history = null;
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          await cancel();
          throw new PromptOptimizeError("反推提示词已取消", { status: 400, code: "cancelled" });
        }
        history = await comfy.history(promptId);
        const failure = historyError(history);
        if (failure) {
          throw new PromptOptimizeError(`反推提示词失败：${truncate(failure, 1200)}`, {
            status: 502,
            code: "comfy_execution_failed",
            details: failure,
          });
        }
        if (historyCompleted(history)) break;
        await sleep(1000);
      }
      running = false;
      if (!historyCompleted(history)) {
        throw new PromptOptimizeError("反推提示词超时", { status: 504, code: "caption_timeout" });
      }
      const raw = outputText(history).trim();
      const result = sanitizeCaption(raw);
      if (raw !== result) logger?.info?.(`image caption sanitized ${raw.length}->${result.length}`);
      if (!result) {
        throw new PromptOptimizeError("反推工作流没有返回文本", {
          status: 502,
          code: "no_caption_output",
          details: history.outputs,
        });
      }
      logger?.info?.(`image caption ${engineName} ${english ? "en" : "zh"} ${promptId} ${Date.now() - started}ms`);
      return { prompt: result, engine: engineName, promptId, elapsedMs: Date.now() - started };
    } finally {
      running = false;
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return { optimize, optimizeImage, captionImage };
}

const CAPTION_SYSTEM_ZH =
  "你是一位专业的AI图像生成提示词工程师。请详细描述这张图像主体、前景、中景、背景、构图、视觉引导、光影氛围等细节并创作出具有深度、氛围和艺术感或日常业余设备拍摄的图像提示词。\n\n要求：中文提示词，不用出现对图像水印的描述，不要出现无关的文字和符号，不需要总结，限制在800字以内";
const CAPTION_USER_ZH = "请把这张图片反推成可直接用于 AI 生图的中文提示词。";
const CAPTION_SYSTEM_EN =
  "You are a professional prompt engineer for AI image generation. Describe the subject, foreground, middle ground, background, composition, visual guidance, lighting and atmosphere, then write a detailed prompt with depth and mood. Requirements: English prompt only; do not describe watermarks; no irrelevant text or symbols; no summary; at most 800 words.";
const CAPTION_USER_EN = "Write a detailed English prompt that could recreate this image.";
