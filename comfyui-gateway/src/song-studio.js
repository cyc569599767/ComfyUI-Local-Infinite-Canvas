import { isDeepStrictEqual } from "node:util";
import { runWorkflow } from "./runner.js";
import { nowIso } from "./util.js";

export const SONG_MODEL = "minimax-music3";
export const SONG_WEIGHTS = Object.freeze({
  unet: "minimax_music3_dit_int8_convrot.safetensors",
  clip: "minimax_music3_text_encoder_pruned_int8_convrot.safetensors",
  vae: "minimax_music3_dav.safetensors",
});
export const SONG_DEFAULTS = Object.freeze({ max_duration: 60, cfg_scale: 1.7, top_k: 50, steps: 30, cfg: 1.7, sampler_name: "euler", scheduler: "simple", denoise: 1, tiled: true, tile_size: 1536, overlap: 64, format: "mp3", quality: "V0" });
export const SONG_LIMITS = Object.freeze({ maxTextLength: 20000 });
export const SONG_NUMERIC_LIMITS = Object.freeze({
  seed: { min: 0, max: Number.MAX_SAFE_INTEGER, step: 1 },
  max_duration: { min: 0.04, max: 360, step: 0.04 },
  cfg_scale: { min: 0, max: 100 }, top_k: { min: 1, max: 16384, step: 1 },
  steps: { min: 1, max: 1000, step: 1, nodeMax: 10000 },
  cfg: { min: 0, max: 100 }, denoise: { min: 0, max: 1 },
  tile_size: { min: 32, max: 8192, step: 8 }, overlap: { min: 0, max: 1024, step: 8 },
});
const FIELDS = new Set(["task_id", "title", "caption", "lyrics", "params"]);
const PARAMS = new Set(["seed", ...Object.keys(SONG_DEFAULTS)]);
const MIME = { mp3: "audio/mpeg", flac: "audio/flac", opus: "audio/opus" };
const NODE_TYPES = ["SaveAudioAdvanced", "UNETLoader", "MiniMaxMusic3TextEncode", "CLIPLoader", "VAELoader", "ConditioningZeroOut", "EmptyMiniMaxMusic3LatentAudio", "KSampler", "VAEDecodeAudio", "SeedNode", "VAEDecodeAudioTiled", "ComfySwitchNode"];
const NUMERIC_INPUTS = {
  seed: ["SeedNode", "seed"], max_duration: ["MiniMaxMusic3TextEncode", "max_duration"], cfg_scale: ["MiniMaxMusic3TextEncode", "cfg_scale"], top_k: ["MiniMaxMusic3TextEncode", "top_k"],
  steps: ["KSampler", "steps"], cfg: ["KSampler", "cfg"], denoise: ["KSampler", "denoise"], tile_size: ["VAEDecodeAudioTiled", "tile_size"], overlap: ["VAEDecodeAudioTiled", "overlap"],
};
function fail(message, code = "invalid_song_request", status = 400) {
  throw Object.assign(new Error(message), { status, code });
}
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const input = (node, key) => node?.input?.required?.[key] ?? node?.input?.optional?.[key];
function choices(spec) {
  const values = Array.isArray(spec?.[0]) ? spec[0] : spec?.[0] === "COMBO" ? spec[1]?.options : null;
  return Array.isArray(values) ? values.filter((value) => typeof value === "string") : [];
}

export async function inspectSongCapabilities({ comfyUrl = "", objectInfo = async () => ({}) } = {}) {
  const result = { supported: true, available: false, problems: [], weights: { ...SONG_WEIGHTS }, defaults: { ...SONG_DEFAULTS }, limits: { ...SONG_LIMITS }, numericLimits: structuredClone(SONG_NUMERIC_LIMITS), options: { samplers: [], schedulers: [], formats: { mp3: [], flac: [], opus: [] } } };
  try {
    const url = new URL(comfyUrl);
    if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("歌曲创作仅使用明确配置的本机 ComfyUI 地址");
    const info = await objectInfo();
    for (const name of NODE_TYPES) if (!info?.[name]) result.problems.push(`节点未加载：${name}`);
    for (const [key, node, field] of [["unet", "UNETLoader", "unet_name"], ["clip", "CLIPLoader", "clip_name"], ["vae", "VAELoader", "vae_name"]]) {
      if (!choices(input(info?.[node], field)).includes(SONG_WEIGHTS[key])) result.problems.push(`缺少固定本地权重：${SONG_WEIGHTS[key]}；不会下载或替换模型`);
    }
    for (const [node, field, value] of [["UNETLoader", "weight_dtype", "default"], ["CLIPLoader", "type", "minimax"], ["CLIPLoader", "device", "default"]]) {
      if (!choices(input(info?.[node], field)).includes(value)) result.problems.push(`节点不支持固定设置：${node}.${field}=${value}`);
    }
    result.options.samplers = choices(input(info?.KSampler, "sampler_name"));
    result.options.schedulers = choices(input(info?.KSampler, "scheduler"));
    if (!result.options.samplers.length) result.problems.push("无法读取当前 KSampler 采样器选项");
    if (!result.options.schedulers.length) result.problems.push("无法读取当前 KSampler 调度器选项");
    const format = input(info?.SaveAudioAdvanced, "format");
    const formats = format?.[0] === "COMFY_DYNAMICCOMBO_V3" ? format[1]?.options : null;
    for (const name of Object.keys(result.options.formats)) {
      const option = Array.isArray(formats) && formats.find((item) => item.key === name);
      if (!option) { result.problems.push(`SaveAudioAdvanced 不支持 ${name}`); continue; }
      const quality = choices(input({ input: option.inputs }, "quality"));
      result.options.formats[name] = quality;
      if (name !== "flac" && !quality.length) result.problems.push(`无法读取 ${name} 音质选项`);
      if (name === "flac" && quality.length) result.problems.push("FLAC 节点结构已变化，不能确认无损输出参数");
    }
    for (const [key, [node, field]] of Object.entries(NUMERIC_INPUTS)) {
      const spec = input(info?.[node], field);
      if (!["INT", "FLOAT"].includes(spec?.[0])) { result.problems.push(`无法确认数值参数：${node}.${field}`); continue; }
      const declared = spec[1] || {}, limits = result.numericLimits[key];
      if (Number.isFinite(declared.min)) limits.min = Math.max(limits.min, declared.min);
      if (Number.isFinite(declared.max)) limits.max = Math.min(limits.max, declared.max);
      if (key === "steps" && Number.isFinite(declared.max)) limits.nodeMax = declared.max;
      if (limits.min > limits.max) result.problems.push(`参数范围不兼容：${node}.${field}`);
    }
  } catch (error) {
    result.problems.push(`歌曲能力检查失败：${error.message}；不会自动寻找其他服务或下载模型`);
  }
  result.available = result.problems.length === 0;
  return result;
}

function validateNumbers(params, limits) {
  for (const [key, range] of Object.entries(limits)) {
    const value = params[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < range.min || value > range.max || (range.step >= 1 && !Number.isSafeInteger(value)) || (range.step && Math.abs((value - range.min) / range.step - Math.round((value - range.min) / range.step)) > 1e-7)) {
      fail(`${key} 必须在 ${range.min}–${range.max} 范围内${range.step ? `，步长 ${range.step}` : ""}${key === "steps" ? "（应用上限 1000 步）" : ""}`);
    }
  }
}

export function normalizeSongRequest(body = {}) {
  if (!object(body)) fail("歌曲请求必须是 JSON 对象");
  for (const key of Object.keys(body)) if (!FIELDS.has(key)) fail(`歌曲创作不接受字段 ${key}`);
  if (typeof body.task_id !== "string" || !/^audio_[A-Za-z0-9_-]{1,100}$/.test(body.task_id)) fail("task_id 必须为 audio_ 开头的安全任务 ID", "invalid_task_id");
  const text = (key, required = false) => {
    const value = body[key] === undefined ? "" : body[key];
    if (typeof value !== "string" || value.includes("\0") || [...value].length > SONG_LIMITS.maxTextLength || (required && !value.trim())) fail(`${key} 必须为有效文本，最长 ${SONG_LIMITS.maxTextLength} 字符`);
    return value;
  };
  const title = text("title"), caption = text("caption", true), lyrics = text("lyrics");
  if (!object(body.params)) fail("params 必须为 JSON 对象且包含已解析的 seed");
  for (const key of Object.keys(body.params)) if (!PARAMS.has(key)) fail(`不支持的歌曲参数：${key}`);
  if (!Object.hasOwn(body.params, "seed")) fail("seed 必须由客户端解析一次并传入，禁止服务端随机重置");
  const raw = body.params;
  const params = { ...SONG_DEFAULTS, ...raw };
  if (!["mp3", "flac", "opus"].includes(params.format)) fail("format 必须为 mp3、flac 或 opus");
  params.quality = raw.quality === undefined ? (params.format === "flac" ? "" : params.format === "opus" ? "128k" : SONG_DEFAULTS.quality) : raw.quality;
  if (typeof params.quality !== "string" || (params.format === "flac" && params.quality !== "")) fail("FLAC 不接受 quality；有损格式的 quality 必须是字符串");
  if (typeof params.tiled !== "boolean") fail("tiled 必须是布尔值");
  for (const key of ["sampler_name", "scheduler"]) if (typeof params[key] !== "string" || !params[key] || params[key].length > 200) fail(`${key} 必须为当前 ComfyUI 的有效选项`);
  validateNumbers(params, SONG_NUMERIC_LIMITS);
  if (params.overlap >= params.tile_size) fail("overlap 必须小于 tile_size");
  return { id: body.task_id, title, caption, lyrics, seed: params.seed, params };
}

export function validateSongCapabilities(request, capabilities) {
  if (capabilities?.supported !== true || capabilities.available !== true) fail(capabilities?.problems?.join("；") || "本地歌曲创作能力不可用", "song_unavailable", 503);
  const { params } = request, options = capabilities.options;
  if (!options?.samplers?.includes(params.sampler_name)) fail("sampler_name 不在当前 ComfyUI 采样器列表中");
  if (!options?.schedulers?.includes(params.scheduler)) fail("scheduler 不在当前 ComfyUI 调度器列表中");
  if (!Array.isArray(options?.formats?.[params.format]) || (params.format !== "flac" && !options.formats[params.format].includes(params.quality))) fail("format/quality 不在当前 SaveAudioAdvanced 选项中");
  if (capabilities.numericLimits) validateNumbers(params, capabilities.numericLimits);
}

export function buildSongEntry(request) {
  const p = request.params;
  // 与已授权的 audio_minimax_music_3.json 保持相同节点 ID 和完整连接，不携带示例歌词。
  const workflow = {
    "35": { class_type: "SaveAudioAdvanced", inputs: { filename_prefix: `audio/song_studio/${request.id}`, format: p.format, ...(p.format === "flac" ? {} : { "format.quality": p.quality }), audio: ["37:43", 0] } },
    "37:6": { class_type: "UNETLoader", inputs: { unet_name: SONG_WEIGHTS.unet, weight_dtype: "default" } },
    "37:13": { class_type: "MiniMaxMusic3TextEncode", inputs: { caption: request.caption, lyrics: request.lyrics, seed: ["37:38", 0], max_duration: p.max_duration, cfg_scale: p.cfg_scale, top_k: p.top_k, clip: ["37:3", 0] } },
    "37:3": { class_type: "CLIPLoader", inputs: { clip_name: SONG_WEIGHTS.clip, type: "minimax", device: "default" } },
    "37:7": { class_type: "VAELoader", inputs: { vae_name: SONG_WEIGHTS.vae } },
    "37:10": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["37:13", 0] } },
    "37:15": { class_type: "EmptyMiniMaxMusic3LatentAudio", inputs: { seconds: ["37:13", 1], batch_size: 1 } },
    "37:9": { class_type: "KSampler", inputs: { seed: ["37:38", 0], steps: p.steps, cfg: p.cfg, sampler_name: p.sampler_name, scheduler: p.scheduler, denoise: p.denoise, model: ["37:6", 0], positive: ["37:13", 0], negative: ["37:10", 0], latent_image: ["37:15", 0] } },
    "37:12": { class_type: "VAEDecodeAudio", inputs: { samples: ["37:9", 0], vae: ["37:7", 0] } },
    "37:38": { class_type: "SeedNode", inputs: { seed: p.seed } },
    "37:42": { class_type: "VAEDecodeAudioTiled", inputs: { tile_size: p.tile_size, overlap: p.overlap, samples: ["37:9", 0], vae: ["37:7", 0] } },
    "37:43": { class_type: "ComfySwitchNode", inputs: { switch: p.tiled, on_false: ["37:12", 0], on_true: ["37:42", 0] } },
  };
  return { id: SONG_MODEL, name: "音工坊歌曲创作", type: "audio", strictModelNames: true, workflow, bindings: {}, defaults: {}, presets: {} };
}

export async function runSongWorkflow(options) {
  let submitted = false, retryBlocked = false;
  // 共享 runner 当前硬编码 OOM 重试；仅在歌曲调用层阻断第二次提交，不改动旧类型行为。
  const comfy = Object.create(options.comfy);
  comfy.submit = async (...args) => {
    if (submitted) {
      retryBlocked = true;
      fail("歌曲生成显存不足，已阻止自动重采样；请调整参数后使用新任务 ID 提交", "song_out_of_memory", 507);
    }
    submitted = true;
    // 用户停止不能掐掉提交回包：先取得确切 promptId，再让 runner 定向取消。
    // 独立期限避免上游挂起；未拿到回执时绝不声称已取消。
    const [workflow, submitOptions = {}] = args;
    try {
      const result = await options.comfy.submit(workflow, { ...submitOptions, signal: AbortSignal.timeout(120000) });
      options.onProgress?.({ phase: "submitted", promptId: result.promptId, progress: 0.05 });
      return result;
    } catch (error) {
      if (options.signal?.aborted) fail("歌曲提交回执未知，不能确认取消；请检查 ComfyUI 队列，勿重复生成", "generation_cancel_failed", 502);
      throw error;
    }
  };
  comfy.freeMemory = async () => {};
  const logger = options.logger && { ...options.logger, warn: (message) => {
    if (!message.startsWith("ComfyUI 显存不足，释放模型后重试一次")) options.logger.warn?.(message);
  } };
  try { return await runWorkflow({ ...options, comfy, logger }); }
  catch (error) {
    if (retryBlocked) fail("歌曲生成显存不足，未自动释放模型或重新采样；请调整参数后使用新任务 ID 提交", "song_out_of_memory", 507);
    throw error;
  }
}

export function registerSongStudioRoutes({ app, config, comfy, tasks, taskResponse, readLocalOutput, logger, checkCapabilities, run = runSongWorkflow } = {}) {
  const capabilities = checkCapabilities || (() => inspectSongCapabilities({ comfyUrl: comfy.baseUrl(), objectInfo: () => comfy.objectInfo() }));
  const ownTask = (id) => {
    const task = tasks.get(id);
    if (!task || task.kind !== "song_studio" || task.object !== "audio") fail("歌曲任务不存在", "song_task_not_found", 404);
    return task;
  };
  app.get("/api/song-studio/capabilities", async (_req, res) => res.json(await capabilities()));
  app.post("/v1/audio/music/tasks", async (req, res) => {
    if (!req.is("application/json")) fail("歌曲任务必须使用 application/json", "song_json_required", 415);
    const request = normalizeSongRequest(req.body);
    const { task, created } = tasks.reserve({ id: request.id, object: "audio", kind: "song_studio", model: SONG_MODEL, request });
    if (!created && !isDeepStrictEqual(task.request, request)) fail("任务 ID 已用于不同歌曲输入，请使用新的 task_id", "task_id_conflict", 409);
    try {
      await tasks.persistNow({ strict: true });
      if (created) {
        validateSongCapabilities(request, await capabilities());
        await tasks.persistNow({ strict: true });
        tasks.enqueue(task, async (_task, onProgress, signal) => {
          signal.throwIfAborted();
          onProgress({ phase: "preparing", progress: 0.02 });
          // 排队期间权重或节点可能消失，执行前再次检查；失败绝不提交图。
          validateSongCapabilities(request, await capabilities());
          signal.throwIfAborted();
          const result = await run({ entry: buildSongEntry(request), context: { mode: "song", params: {} }, comfy, timeoutMs: config.requestTimeoutMs, pollIntervalMs: config.pollIntervalMs, signal, requestId: task.id, onProgress: (event) => onProgress({ ...event, phase: event.phase === "completed" ? "saving" : event.phase }), readLocalOutput, logger });
          signal.throwIfAborted();
          const audio = result.files?.find((file) => file.type !== "temp" && file.nodeId === "35" && file.filename?.toLowerCase().endsWith(`.${request.params.format}`));
          if (!audio?.buffer?.length) fail("歌曲没有返回所选格式的正式音频产物", "no_audio_output", 502);
          return { ...audio, ext: request.params.format, mimeType: MIME[request.params.format], promptId: result.promptId, result: { ...request.params } };
        });
      }
      if (!res.destroyed) res.status(202).json(taskResponse(req, task));
    } catch (error) {
      if (created && task.status === "queued" && !task._run) {
        Object.assign(task, { status: "failed", error: error.message, completedAt: nowIso(), updatedAt: nowIso() });
        await tasks.persistNow({ strict: true });
      }
      throw error;
    }
  });
  app.get("/v1/audio/music/tasks/:id", async (req, res) => {
    const task = ownTask(req.params.id);
    // completed 只有在快照真正写入后可见，避免内存成功但刷新/重启丢关联。
    if (task.status === "completed") await tasks.persistNow({ strict: true });
    res.json(taskResponse(req, task));
  });
  app.post("/v1/audio/music/tasks/:id/cancel", async (req, res) => {
    const task = ownTask(req.params.id);
    await tasks.cancel(task.id, comfy);
    await tasks.persistNow({ strict: true });
    res.json(taskResponse(req, task));
  });
}
