import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import multer from "multer";
import { probeLipSyncMedia } from "./lip-sync.js";
import { runWorkflow } from "./runner.js";
import { uploadImages } from "./uploads.js";
import { mimeFromFilename, nowIso } from "./util.js";

export const VOICE_MODELS = Object.freeze({ design: "qwen3-tts-voice-design", clone: "qwen3-tts-voice-clone" });
export const VOICE_WEIGHTS = Object.freeze({ design: "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign", clone: "Qwen/Qwen3-TTS-12Hz-1.7B-Base" });
export const VOICE_LANGUAGES = Object.freeze(["Auto", "Chinese", "English", "Japanese", "Korean", "German", "French", "Russian", "Portuguese", "Spanish", "Italian"]);
export const VOICE_LIMITS = Object.freeze({ maxTextLength: 2000, maxReferenceSeconds: 30, maxUploadBytes: 33554432 });
const NODE_DIR = "ComfyCanvas-Qwen3-TTS-Isolated";
// 仅信任已核对的离线隔离实现；源码升级后必须重新审核，不能凭同名节点宣称离线。
const SOURCE_HASHES = Object.freeze({
  "nodes.py": "84350fd32be155846c9b51a4db03daf5af0de9afa059f7c154cac9b07893ac43",
  "worker.py": "9548b2857cf7eb1b689582c7afb1626a113ec5a54a1901bfc8bce2bfa3a6fa34",
});
const NODE_NAMES = {
  Qwen3TTSModelLoader: "Qwen3 TTS Model Loader (Isolated)",
  Qwen3TTSVoiceDesign: "Qwen3 TTS Voice Design (Isolated)",
  Qwen3TTSVoiceClone: "Qwen3 TTS Voice Clone (Isolated)",
  Qwen3TTSSenseVoiceASR: "Qwen3-TTS SenseVoice ASR (Isolated)",
};
const FIELDS = new Set(["task_id", "mode", "input", "voice_description", "ref_text", "transcript_mode", "language", "params", "consent", "model"]);
const AUDIO_MIMES = { wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", ogg: "audio/ogg", opus: "audio/opus" };

function fail(message, code = "invalid_voice_request", status = 400) {
  throw Object.assign(new Error(message), { status, code });
}

function localAbsolute(value) {
  return typeof value === "string" && path.isAbsolute(value) && !/^(?:\\\\|\/\/)/.test(value) && !value.includes("\0");
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function checkedFile(file, root, maxBytes = Infinity) {
  const real = await fs.realpath(file);
  if (!localAbsolute(real) || (root && !inside(root, real))) throw new Error(`文件路径越界：${path.basename(file)}`);
  const stat = await fs.stat(real);
  if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) throw new Error(`文件缺失、为空或过大：${path.basename(file)}`);
  return real;
}

async function readJson(file, root, maxBytes = 1024 * 1024) {
  const value = JSON.parse(await fs.readFile(await checkedFile(file, root, maxBytes), "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`JSON 配置无效：${path.basename(file)}`);
  return value;
}

async function checkWeights(base, mode) {
  const root = await fs.realpath(base);
  if (!localAbsolute(root)) throw new Error("模型根目录必须为本地绝对路径");
  const directory = path.join(root, mode === "asr" ? "SenseVoiceSmall" : VOICE_WEIGHTS[mode].split("/").pop());
  const real = await fs.realpath(directory);
  if (!inside(root, real)) throw new Error("模型目录越界");
  const required = mode === "asr"
    ? ["config.yaml", "configuration.json", "model.pt", "am.mvn", "chn_jpn_yue_eng_ko_spectok.bpe.model"]
    : ["config.json", "preprocessor_config.json", "tokenizer_config.json", "vocab.json", "merges.txt", "speech_tokenizer/config.json", "speech_tokenizer/preprocessor_config.json", "speech_tokenizer/model.safetensors"];
  for (const name of required) {
    await checkedFile(path.join(real, name), real);
    if (name.endsWith(".json")) await readJson(path.join(real, name), real, name === "vocab.json" ? 16 * 1024 * 1024 : 1024 * 1024);
  }
  if (mode === "asr") return;
  const config = await readJson(path.join(real, "config.json"), real);
  if (config.tts_model_type !== (mode === "design" ? "voice_design" : "base")) throw new Error("模型类型不匹配，禁止替换 VoiceDesign / Base");
  // 仅检查已指定模型目录及其索引，不遍历整机模型库。
  const names = await fs.readdir(real);
  if (!names.includes("model.safetensors") && !names.includes("model.safetensors.index.json")) throw new Error("缺少 model.safetensors 或分片索引");
  for (const name of names.filter((item) => /\.(safetensors|bin)$/.test(item))) await checkedFile(path.join(real, name), real);
  for (const name of names.filter((item) => item.endsWith(".index.json"))) {
    const index = await readJson(path.join(real, name), real);
    if (!index.weight_map || typeof index.weight_map !== "object" || Array.isArray(index.weight_map) || !Object.keys(index.weight_map).length) throw new Error("模型分片索引无效");
    for (const shard of new Set(Object.values(index.weight_map))) {
      if (typeof shard !== "string" || !shard || /[\\/:]/.test(shard) || shard === "..") throw new Error("模型分片索引路径越界");
      await checkedFile(path.join(real, shard), real);
    }
  }
}

export async function inspectVoiceCapabilities({ comfyDir = "", comfyUrl = "", objectInfo = async () => ({}), sourceHashes = SOURCE_HASHES } = {}) {
  const result = {
    supported: true, design: { available: false, model: VOICE_MODELS.design, problems: [] },
    clone: { available: false, model: VOICE_MODELS.clone, problems: [] }, asr: { available: false, problems: [] },
    languages: [...VOICE_LANGUAGES], limits: { ...VOICE_LIMITS }, localOnly: true,
  };
  const shared = [];
  let runtime, info = {};
  try {
    const url = new URL(comfyUrl);
    if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("仅支持已确认的本机 ComfyUI；远端无法确认离线运行时");
    if (!localAbsolute(comfyDir)) throw new Error("未配置确切的本机 ComfyUI 目录");
    const root = await fs.realpath(comfyDir);
    const nodeDir = path.join(root, "custom_nodes", NODE_DIR);
    runtime = await readJson(path.join(nodeDir, "runtime.json"), root);
    for (const key of ["python", "worker", "modelsDir"]) if (!localAbsolute(runtime[key])) throw new Error(`${key} 必须是本地绝对路径`);
    await checkedFile(runtime.python);
    const worker = await checkedFile(runtime.worker, root);
    if (worker !== await fs.realpath(path.join(nodeDir, "worker.py"))) throw new Error("worker 与已审核的隔离节点不一致");
    if (await fs.realpath(runtime.modelsDir) !== await fs.realpath(path.join(root, "models", "TTS"))) throw new Error("modelsDir 必须指向当前 ComfyUI/models/TTS");
    if (runtime.asrModelsDir && !localAbsolute(runtime.asrModelsDir)) throw new Error("asrModelsDir 必须是本地绝对路径");
    const timeout = runtime.timeoutSeconds ?? 600;
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0 || timeout > 86400) throw new Error("runtime timeoutSeconds 无效");
    for (const [name, hash] of Object.entries(sourceHashes)) {
      const source = await checkedFile(path.join(nodeDir, name), root, 1024 * 1024);
      if (crypto.createHash("sha256").update(await fs.readFile(source)).digest("hex") !== hash) throw new Error(`未知隔离源码版本：${name}；不能确认离线保证`);
    }
    info = await objectInfo();
  } catch (error) {
    shared.push(`离线运行时不可用：${error.message}；不会下载或切换模型。`);
  }
  const nodeProblem = (name) => {
    const node = info?.[name];
    if (!node) return `节点未加载：${name}`;
    if (NODE_NAMES[name] && (node.display_name !== NODE_NAMES[name] || ![`custom_nodes.${NODE_DIR}`, "custom_nodes.comfyui-workflow-encrypt"].includes(node.python_module))) return `无法确认节点的离线隔离来源：${name}`;
    if (!NODE_NAMES[name] && node.python_module !== "comfy_extras.nodes_audio") return `无法确认本地音频节点来源：${name}`;
    return null;
  };
  for (const mode of ["design", "clone", "asr"]) {
    const names = mode === "asr" ? ["Qwen3TTSSenseVoiceASR", "LoadAudio"] : ["Qwen3TTSModelLoader", mode === "design" ? "Qwen3TTSVoiceDesign" : "Qwen3TTSVoiceClone", "SaveAudio", ...(mode === "clone" ? ["LoadAudio"] : [])];
    const problems = [...shared];
    if (!shared.length) {
      problems.push(...names.map(nodeProblem).filter(Boolean));
      if (mode !== "asr" && !info.Qwen3TTSModelLoader?.input?.required?.model_name?.[0]?.includes(VOICE_WEIGHTS[mode])) problems.push("隔离加载器未声明指定模型");
      try { await checkWeights(mode === "asr" ? runtime.asrModelsDir || runtime.modelsDir : runtime.modelsDir, mode); }
      catch (error) { problems.push(`本地 ${mode} 模型不完整：${error.message}；不会下载或替换模型。`); }
    }
    result[mode].problems = problems;
    result[mode].available = problems.length === 0;
  }
  return result;
}

export function normalizeVoiceRequest(body = {}, files = []) {
  for (const [key, value] of Object.entries(body)) {
    if (!FIELDS.has(key)) fail(`音工坊不接受字段 ${key}`);
    if (typeof value !== "string") fail(`${key} 必须是单个文本字段`);
  }
  if (!/^audio_[A-Za-z0-9_-]{1,100}$/.test(body.task_id || "")) fail("task_id 必须为 audio_ 开头的安全任务 ID", "invalid_task_id");
  const mode = body.mode;
  if (!["design", "clone"].includes(mode)) fail("mode 必须为 design 或 clone");
  if (body.model !== undefined && body.model !== VOICE_MODELS[mode]) fail("model 必须与所选模式的固定模型一致");
  const text = (key, required = false) => {
    const value = (body[key] || "").trim();
    if ((required && !value) || [...value].length > VOICE_LIMITS.maxTextLength || value.includes("\0")) fail(`${key} 必须为有效文本，最长 ${VOICE_LIMITS.maxTextLength} 字符`);
    return value;
  };
  const input = text("input", true), description = text("voice_description", mode === "design"), refText = text("ref_text");
  const language = body.language ?? "Auto";
  if (!VOICE_LANGUAGES.includes(language)) fail("不支持的 language");
  const transcriptMode = body.transcript_mode ?? "auto";
  if (!["auto", "manual", "x-vector"].includes(transcriptMode)) fail("transcript_mode 必须为 auto、manual 或 x-vector");
  let raw;
  try { raw = JSON.parse(body.params ?? "{}"); } catch { fail("params 必须是 JSON 对象"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("params 必须是 JSON 对象");
  const ranges = { seed: [0, Number.MAX_SAFE_INTEGER, true], max_new_tokens: [1, 8192, true], temperature: [0.1, 2], top_p: [0.1, 1], repetition_penalty: [1, 2] };
  for (const [key, value] of Object.entries(raw)) {
    const range = ranges[key];
    if (!Object.hasOwn(ranges, key) || typeof value !== "number" || !Number.isFinite(value) || value < range[0] || value > range[1] || (range[2] && !Number.isSafeInteger(value))) fail(`无效的采样参数：${key}`);
  }
  const params = { max_new_tokens: 2048, temperature: 1, top_p: 0.8, repetition_penalty: 1.1, ...raw, seed: raw.seed ?? crypto.randomInt(0, 2 ** 48 - 1) };
  if (mode === "design" && files.length) fail("音色设计禁止参考附件");
  if (mode === "clone") {
    if (body.consent !== "true") fail("音色克隆必须确认拥有参考声音的使用授权", "voice_consent_required");
    if (files.length !== 1 || files[0].fieldname !== "audios") fail("克隆需要且仅需要一个 audios 参考音频");
    const file = files[0];
    if (!Buffer.isBuffer(file.buffer) || !file.buffer.length || !/\.(wav|mp3|flac|m4a|ogg)$/i.test(file.originalname || "")) fail("参考音频仅支持非空 WAV/MP3/FLAC/M4A/OGG 文件");
    if (file.buffer.length > VOICE_LIMITS.maxUploadBytes) fail("参考音频不能超过 32 MiB", "voice_upload_too_large", 413);
    if (transcriptMode === "manual" && !refText) fail("手动转写模式需要参考音频的真实 ref_text");
    if (transcriptMode !== "manual" && refText) fail("只有 manual 模式接受 ref_text，自动模式不会静默忽略手填文本");
    if (description) fail("音色克隆不接受 voice_description");
  } else if (refText || body.transcript_mode !== undefined || body.consent !== undefined) fail("音色设计不接受克隆专属字段");
  return { id: body.task_id, mode, text: input, voice_description: description, ref_text: refText, transcript_mode: mode === "clone" ? transcriptMode : null, language, seed: params.seed, params, ...(mode === "clone" ? { consent: true } : {}) };
}

export async function validateVoiceReference(file, { probe = probeLipSyncMedia, comfyDir = "" } = {}) {
  const info = await probe(file, { comfyDir });
  const audio = info?.streams?.find((stream) => stream.codec_type === "audio" && stream.codec_name);
  if (!audio || info.streams.some((stream) => stream.codec_type === "video")) fail("参考文件必须含真实音轨且不含视频", "invalid_voice_audio", 422);
  const formats = { wav: ["wav"], mp3: ["mp3"], flac: ["flac"], m4a: ["mov", "mp4", "m4a"], ogg: ["ogg"] };
  const extension = path.extname(file.originalname).slice(1).toLowerCase();
  if (!formats[extension]?.some((format) => String(info.format?.format_name || "").split(",").includes(format))) fail("参考音频内容与文件格式不匹配", "invalid_voice_audio", 422);
  const duration = Number(audio.duration ?? info.format?.duration);
  if (!Number.isFinite(duration) || duration < 0.5 || duration > VOICE_LIMITS.maxReferenceSeconds) fail("参考音频真实时长必须为 0.5–30 秒", "invalid_voice_duration", 422);
  return duration;
}

export function buildVoiceEntry(request, uploaded) {
  const clone = request.mode === "clone";
  const loader = clone ? "41" : "2", generator = clone ? "42" : "77", output = clone ? "8" : "47";
  const workflow = {
    [loader]: { class_type: "Qwen3TTSModelLoader", inputs: { model_name: VOICE_WEIGHTS[request.mode], device: "cuda:0", dtype: "bfloat16", keep_model_loaded: false, use_flash_attn: false } },
    [generator]: { class_type: clone ? "Qwen3TTSVoiceClone" : "Qwen3TTSVoiceDesign", inputs: { model: [loader, 0], text: request.text, language: request.language, ...request.params } },
    [output]: { class_type: "SaveAudio", inputs: { filename_prefix: `audio/voice_studio/${request.id}`, audio: [generator, 0] } },
  };
  if (clone) {
    const name = uploaded?.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded?.name;
    if (typeof name !== "string" || !name || path.posix.isAbsolute(name) || /[\\:\0]/.test(name) || name.split("/").some((part) => !part || part === "." || part === "..")) fail("ComfyUI 返回的参考音频路径无效", "invalid_voice_upload", 502);
    workflow["6"] = { class_type: "LoadAudio", inputs: { audio: name } };
    const automatic = request.transcript_mode === "auto";
    if (automatic) workflow["40"] = { class_type: "Qwen3TTSSenseVoiceASR", inputs: { audio: ["6", 0], model_id: "iic/SenseVoiceSmall", language: "auto" } };
    Object.assign(workflow[generator].inputs, { ref_audio: ["6", 0], ref_text: automatic ? ["40", 0] : request.ref_text, x_vector_only: request.transcript_mode === "x-vector" });
  } else workflow[generator].inputs.voice_description = request.voice_description;
  // 从空图构造参考模板的选中分支，manual / x-vector 根本不包含 ASR 节点。
  return { id: VOICE_MODELS[request.mode], name: "本地音工坊", type: "audio", strictModelNames: true, workflow, bindings: {}, defaults: {}, presets: {} };
}

export function registerVoiceStudioRoutes({ app, config, comfy, tasks, taskResponse, readLocalOutput, logger, checkCapabilities, probe = probeLipSyncMedia, run = runWorkflow, upload = uploadImages } = {}) {
  const capabilities = checkCapabilities || (() => inspectVoiceCapabilities({ comfyDir: config.comfyDir, comfyUrl: comfy.baseUrl(), objectInfo: () => comfy.objectInfo() }));
  const receive = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: VOICE_LIMITS.maxUploadBytes, fields: 11, fieldSize: 16384, parts: 12 } }).any();
  const multipart = (req, res, next) => {
    if (!req.is("multipart/form-data")) return next(Object.assign(new Error("音工坊任务必须使用 multipart/form-data"), { status: 415, code: "voice_multipart_required" }));
    receive(req, res, (error) => {
      if (error) return next(Object.assign(new Error(error.code === "LIMIT_FILE_SIZE" ? "参考音频不能超过 32 MiB" : "音工坊上传字段、文件数量或大小超出限制"), { status: error.code === "LIMIT_FILE_SIZE" ? 413 : 400, code: error.code || "invalid_voice_upload" }));
      next();
    });
  };
  const ownTask = (id) => {
    const task = tasks.get(id);
    if (!task || task.kind !== "voice_studio" || task.object !== "audio") fail("音工坊任务不存在", "voice_task_not_found", 404);
    return task;
  };
  app.get("/api/voice-studio/capabilities", async (_req, res) => res.json(await capabilities()));
  app.post("/v1/audio/voice/tasks", multipart, async (req, res) => {
    const request = normalizeVoiceRequest(req.body, req.files || []);
    const { task, created } = tasks.reserve({ id: request.id, object: "audio", kind: "voice_studio", model: VOICE_MODELS[request.mode], request });
    try {
      // 任何上传到 ComfyUI、后台执行或 HTTP 回包之前，先落盘占有 ID。
      await tasks.persistNow({ strict: true });
      if (created) {
        const available = await capabilities();
        const problems = [...(available[request.mode]?.problems || [])];
        if (request.mode === "clone" && request.transcript_mode === "auto") problems.push(...(available.asr?.problems || []));
        if (available.localOnly !== true || !available[request.mode]?.available || (request.mode === "clone" && request.transcript_mode === "auto" && !available.asr?.available)) fail(problems.join("；") || "本地音工坊能力不可用", "voice_unavailable", 503);
        if (request.mode === "clone") request.referenceSeconds = await validateVoiceReference(req.files[0], { probe, comfyDir: config.comfyDir });
        await tasks.persistNow({ strict: true });
        tasks.enqueue(task, async (_task, onProgress, signal) => {
          signal.throwIfAborted();
          onProgress({ phase: "preparing", progress: 0.02 });
          const uploaded = request.mode === "clone" ? await upload(comfy, req.files) : [];
          signal.throwIfAborted();
          const result = await run({ entry: buildVoiceEntry(request, uploaded[0]), context: { mode: request.mode, params: {} }, comfy, timeoutMs: config.requestTimeoutMs, pollIntervalMs: config.pollIntervalMs, signal, requestId: task.id, onProgress, readLocalOutput, logger });
          const audio = result.files?.find((file) => file.type !== "temp" && /\.(wav|mp3|flac|m4a|ogg|opus)$/i.test(file.filename || ""));
          if (!audio?.buffer?.length) fail("音工坊没有返回音频产物", "no_audio_output", 502);
          const ext = path.extname(audio.filename).slice(1).toLowerCase();
          return { ...audio, ext, mimeType: AUDIO_MIMES[ext] || mimeFromFilename(audio.filename), promptId: result.promptId, result: { seed: request.seed, mode: request.mode } };
        });
      }
      res.status(202).json(taskResponse(req, task));
    } catch (error) {
      if (created && task.status === "queued" && !task._run) {
        Object.assign(task, { status: "failed", error: error.message, completedAt: nowIso(), updatedAt: nowIso() });
        await tasks.persistNow({ strict: true });
      }
      throw error;
    }
  });
  app.get("/v1/audio/voice/tasks/:id", (req, res) => res.json(taskResponse(req, ownTask(req.params.id))));
  app.post("/v1/audio/voice/tasks/:id/cancel", async (req, res) => {
    const task = ownTask(req.params.id);
    await tasks.cancel(task.id, comfy);
    await tasks.persistNow({ strict: true });
    res.json(taskResponse(req, task));
  });
}
