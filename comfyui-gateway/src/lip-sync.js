import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pruneToOutputs } from "./creation-workflows.js";

export const LIP_SYNC_ID = "video-h3-pika-lipsync";
export const LIP_SYNC_MAX_SECONDS = 149;
export const LIP_SYNC_FRAME_EXPRESSION = "max(5, ceil(a * 24)) + (5 - (max(5, ceil(a * 24)) % 17)) % 17";
export const LIP_SYNC_OUTPUT_FRAME_EXPRESSION = "ceil(a * 24)";
const executeFile = promisify(execFile);
const PARAMS = new Set(["steps", "seed", "loraStrength", "firstSeconds", "attention", "interpolation"]);
const EXTENSIONS = {
  image: /\.(png|jpe?g|webp|bmp|tiff?)$/i,
  video: /\.(mp4|mov|webm|mkv|avi|m4v)$/i,
  audio: /\.(wav|mp3|flac|ogg|opus|m4a|aac|wma|aiff?|mp4|mov|webm|mkv|m4v)$/i,
};

function fail(message, code = "invalid_lip_sync_parameter", status = 400) {
  throw Object.assign(new Error(message), { status, code });
}

export function normalizeLipSyncParams(raw) {
  let params = raw;
  if (params === undefined) params = {};
  if (typeof params === "string") {
    try { params = JSON.parse(params); } catch { fail("params 必须是 JSON 对象", "invalid_params"); }
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) fail("params 必须是 JSON 对象", "invalid_params");
  for (const key of Object.keys(params)) if (!PARAMS.has(key)) fail(`对口型不支持参数 ${key}；不提供负面提示词、人声分离、额外 LoRA 或 LightX2V。`);
  const number = (key, fallback, min, max, integer = false) => {
    const value = params[key] === undefined ? fallback : params[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) {
      fail(`${key} 必须是 ${min}–${max} 的${integer ? "整数" : "数值"}，不接受空值、布尔值或数字字符串。`);
    }
    return value;
  };
  const firstSeconds = number("firstSeconds", 0, 0, 150);
  if (firstSeconds !== 0 && firstSeconds < 0.2) fail("firstSeconds 必须是 0（整段）或 0.2–150 秒。");
  const attention = params.attention === undefined ? "comfy kitchen attention" : params.attention;
  if (!["comfy kitchen attention", "pytorch attention"].includes(attention)) fail("attention 仅支持 comfy kitchen attention 或 pytorch attention。");
  if (params.interpolation !== undefined && params.interpolation !== "off") fail("对口型固定输出 24fps，不支持插帧。");
  return {
    steps: number("steps", 8, 1, 50, true),
    ...(params.seed === undefined ? {} : { seed: number("seed", 0, 0, Number.MAX_SAFE_INTEGER, true) }),
    loraStrength: number("loraStrength", 0.75, 0, 1.5),
    firstSeconds,
    attention,
  };
}

export function lipSyncSize(size) {
  const match = typeof size === "string" && /^([1-9]\d*)[xX]([1-9]\d*)$/.exec(size);
  const width = match ? Number(match[1]) : size?.width;
  const height = match ? Number(match[2]) : size?.height;
  if (![width, height].every((v) => Number.isSafeInteger(v) && v >= 32 && v <= 16384 && v % 32 === 0) || width * height > 1920 * 1088) {
    fail("size 必须显式指定为 32 的倍数，且总像素不超过 1920×1088（例如 1280x736）。", "invalid_lip_sync_size");
  }
  return { width, height };
}

function validateCounts(images, videos, audios) {
  if (!Array.isArray(images) || !Array.isArray(videos) || !Array.isArray(audios)) fail("媒体必须为数组", "invalid_lip_sync_media");
  if (!((images.length === 1 && videos.length === 0) || (videos.length === 1 && images.length === 0))) {
    fail("对口型需要且仅需要 1 张图片或 1 段参考视频，二者不能同时上传。", "invalid_lip_sync_media");
  }
  if (audios.length !== 1) fail("对口型必须上传且仅上传 1 段驱动音频。", "missing_lip_sync_audio");
}

export function lipSyncUploadFiles(files = []) {
  const result = { images: [], videos: [], audios: [] };
  for (const file of files) {
    const match = /^(images?|videos?|audios?)(?:\[\])?$/.exec(file?.fieldname || "");
    if (!match) fail("对口型附件字段仅支持 images、videos、audios（或单数及 [] 形式）。", "invalid_lip_sync_media");
    const kind = match[1].replace(/s$/, "");
    const label = { image: "图片", video: "视频", audio: "音频" }[kind];
    if (!file.buffer?.length) fail(`${label}文件内容为空，请重新选择可用素材。`, "invalid_lip_sync_media");
    if (!EXTENSIONS[kind].test(file.originalname || "")) {
      const name = String(file.originalname || "未命名").slice(0, 120);
      fail(`${label}上传文件名“${name}”缺少受支持的后缀（类型 ${file.mimetype || "未知"}，${file.buffer.length} 字节）。若来自资产库，请更新并刷新工作台后重新生成；不要仅把未知格式改名冒充媒体文件。`, "invalid_lip_sync_media");
    }
    result[`${kind}s`].push(file);
  }
  validateCounts(result.images, result.videos, result.audios);
  return result;
}

// 只探测上传文件；不读取浏览器上报的 duration，不允许媒体解析器访问网络协议。
export async function probeLipSyncMedia(file, { comfyDir = "", execute = executeFile } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lip-sync-probe-"));
  const input = path.join(dir, `input${path.extname(file.originalname).toLowerCase()}`);
  const candidates = [...new Set([
    process.env.FFPROBE_PATH, "ffprobe",
    ...(comfyDir ? [path.join(comfyDir, "ffprobe.exe"), path.join(comfyDir, "..", "ffprobe.exe"), path.join(comfyDir, "ffmpeg", "bin", "ffprobe.exe"), path.join(comfyDir, "..", "ffmpeg", "bin", "ffprobe.exe")] : []),
  ].filter(Boolean))];
  try {
    await fs.writeFile(input, file.buffer);
    for (const binary of candidates) {
      try {
        const { stdout } = await execute(binary, ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_entries", "stream=codec_type,codec_name,duration,width,height,avg_frame_rate:format=duration,format_name", "-of", "json", input], {
          encoding: "utf8", timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true, shell: false,
        });
        return JSON.parse(stdout);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        fail("媒体无法解析或探测超时，请上传有效图片、视频或音频文件。", "lip_sync_probe_failed", 422);
      }
    }
    fail("未找到 ffprobe，无法可靠验证对口型媒体时长；请配置本地 ffprobe。", "lip_sync_probe_unavailable", 503);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function streamDuration(info, kind) {
  const stream = info.streams?.find((item) => item.codec_type === kind);
  if (!stream) fail(`上传文件不含有效${kind === "audio" ? "音轨" : "视频帧"}。`, "invalid_lip_sync_media", 422);
  const duration = Number(stream.duration ?? info.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) fail("无法可靠读取媒体真实时长，不能使用浏览器时长代替。", "lip_sync_duration_unknown", 422);
  return duration;
}

export async function validateLipSyncRequest({ body = {}, files = [], comfyDir = "", probe = probeLipSyncMedia, hasNodeClass } = {}) {
  if (body.mode !== "reference") fail("对口型仅支持 mode=reference。", "invalid_lip_sync_mode");
  if (body.prompt !== undefined && typeof body.prompt !== "string") fail("prompt 必须是字符串。");
  if (body.negative || body.negative_prompt) fail("对口型工作流不支持负面提示词。");
  if (body.fps !== undefined && body.fps !== 24 && body.fps !== "24") fail("对口型固定 24fps。");
  if (typeof body.size !== "string") fail("size 必须显式指定为宽x高字符串。", "invalid_lip_sync_size");
  const params = normalizeLipSyncParams(body.params);
  const size = lipSyncSize(body.size);
  const media = lipSyncUploadFiles(files);
  const needed = [media.videos.length ? "VHS_LoadVideo" : "LoadImage", "LoadAudio", "ComfyMathExpression", "ImageFromBatch", "CreateVideo", "SaveVideo", ...(params.firstSeconds > 0 ? ["TrimAudioDuration"] : [])];
  if (hasNodeClass) {
    const missing = needed.filter((name) => !hasNodeClass(name));
    if (missing.length) fail(`缺少对口型媒体节点：${missing.join("、")}；不会静默回退为首帧。`, "lip_sync_nodes_missing", 409);
  }
  const audioInfo = await probe(media.audios[0], { comfyDir });
  const audioDuration = streamDuration(audioInfo, "audio");
  const effectiveDuration = params.firstSeconds > 0 ? Math.min(params.firstSeconds, audioDuration) : audioDuration;
  if (effectiveDuration < 0.2 || effectiveDuration > LIP_SYNC_MAX_SECONDS) {
    fail(`有效音频时长 ${effectiveDuration.toFixed(3)} 秒超出 0.2–${LIP_SYNC_MAX_SECONDS} 秒范围；请设置 firstSeconds 截取前段或更换音频。`, "lip_sync_audio_duration", 422);
  }
  const warnings = effectiveDuration > 15 ? ["音频超过 15 秒，超出 H3 常用训练时长，显存占用和生成耗时会明显增加。"] : [];
  let videoDuration = 0;
  if (media.videos.length) {
    const info = await probe(media.videos[0], { comfyDir });
    videoDuration = streamDuration(info, "video");
    if (videoDuration < 2 || videoDuration > 15) fail("H3 参考视频必须为 2–15 秒；请先裁剪，后端不会静默截断或取首帧。", "lip_sync_video_duration", 422);
  } else {
    const info = await probe(media.images[0], { comfyDir });
    const image = info.streams?.find((item) => item.codec_type === "video");
    if (!image || !["png", "mjpeg", "webp", "bmp", "tiff"].includes(image.codec_name) || !/(image2|png_pipe|jpeg_pipe|webp_pipe|bmp_pipe|tiff_pipe)/.test(info.format?.format_name || "")) {
      fail("图片内容与文件类型不匹配，请上传静态 PNG/JPEG/WebP/BMP/TIFF。", "invalid_lip_sync_media", 422);
    }
  }
  return { ...media, params, size, audioDuration, effectiveDuration, videoDuration, warnings };
}

function uploadedName(file) {
  if (!file || typeof file.name !== "string" || !file.name) fail("缺少已上传的对口型素材。", "invalid_lip_sync_media");
  return file.subfolder ? `${file.subfolder}/${file.name}` : file.name;
}

export function applyLipSyncGraph(workflow, { entry, context, stats } = {}) {
  if (entry?.id !== LIP_SYNC_ID) return workflow;
  const params = normalizeLipSyncParams(Object.fromEntries(Object.entries(context.params || {}).filter(([key, value]) => value !== undefined && !["ratio", "resolution_name", "generate_audio", "watermark"].includes(key))));
  if (context.mode !== "reference") fail("对口型仅支持 mode=reference。", "invalid_lip_sync_mode");
  const size = lipSyncSize(context.size);
  const images = context.uploadedImages || [], videos = context.uploadedVideos || [], audios = context.uploadedAudios || [];
  validateCounts(images, videos, audios);
  const next = structuredClone(workflow);
  for (const id of ["119", "120", "124", "125", "128", "129", "131", "132", "136", "138", "142", "171", "172", "179", "197", "202", "203", "204"]) {
    if (!next[id]?.inputs) fail(`对口型模板缺少节点 ${id}。`, "invalid_lip_sync_workflow", 409);
  }
  const ref = next["136"].inputs;
  for (const key of Object.keys(ref)) if (/^ref_(images|videos|video_audios|audios)(\.|$)/.test(key)) delete ref[key];
  next["138"].inputs.value = context.prompt || "";
  Object.assign(ref, { prompt: ["138", 0], ...size, length: ["131", 1] });
  next["131"].inputs = { expression: LIP_SYNC_FRAME_EXPRESSION, "values.a": ["132", 0] };
  next["132"].inputs.value = ["179", 0];
  next["171"].inputs.audio = uploadedName(audios[0]);
  let audio = ["171", 0];
  if (params.firstSeconds > 0) {
    // 原 AudioCrop 用 int() 解析秒数，不能裁 0.2 秒；原生节点按采样率裁剪，且不重编码。
    next["177"] = { class_type: "TrimAudioDuration", inputs: { audio, start_index: 0, duration: params.firstSeconds } };
    audio = ["177", 0];
  } else delete next["177"];
  ref["ref_audios.ref_audio_0"] = audio;
  next["179"].inputs.audio = audio;
  next["172"].inputs = { av_latent: ["136", 1], source_audio: audio, audio_vae: ["120", 0] };
  next["125"].inputs.latent_image = ["172", 0];
  // 保留源模板和原采样对齐链，仅在运行时把解码帧截到 ceil(真实波形秒数 * 24)。
  // VHS 的 -c:v copy -shortest 会丢视频尾帧；apad 路径又会截 AAC 尾包。
  // 原生封装逐轨 flush，保留裁后原音频完整波形，源模板不变，仅运行时修正输出。
  next["206"] = { class_type: "ComfyMathExpression", inputs: { expression: LIP_SYNC_OUTPUT_FRAME_EXPRESSION, "values.a": ["132", 0] } };
  next["207"] = { class_type: "ImageFromBatch", inputs: { image: ["122", 0], batch_index: 0, length: ["206", 1] } };
  next["208"] = { class_type: "CreateVideo", inputs: { images: ["207", 0], fps: 24, audio: ["172", 1] } };
  next["142"] = { class_type: "SaveVideo", inputs: { video: ["208", 0], filename_prefix: "lip-sync/pika", format: "mp4", "format.codec": "h264" } };
  next["124"].inputs.steps = params.steps;
  next["202"].inputs.strength_model = params.loraStrength;
  next["197"].inputs.attention = params.attention;
  next["129"].inputs.noise_seed = params.seed ?? crypto.randomInt(0, 2147483647);
  if (stats) stats.seed = next["129"].inputs.noise_seed;
  if (images.length) {
    next["137"] = { class_type: "LoadImage", inputs: { image: uploadedName(images[0]) } };
    ref["ref_images.ref_image_0"] = ["137", 0];
    delete next["205"];
  } else {
    delete next["137"];
    next["205"] = {
      class_type: "VHS_LoadVideo",
      inputs: { video: uploadedName(videos[0]), force_rate: 24, custom_width: 0, custom_height: 0, frame_load_cap: 360, skip_first_frames: 0, select_every_nth: 1, format: "None" },
    };
    ref["ref_videos.ref_video_0"] = ["205", 0];
  }
  // 显式尺寸替代原 ResolutionSelector；音频探针只做门禁，帧数仍由真实波形计算。
  return pruneToOutputs(next, ["142"]);
}
