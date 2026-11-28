import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { collectOutputFiles, GenerationError, runImage, runVideo, runAudio } from "./runner.js";
import { createComfyClient } from "./comfy-client.js";
import { reorderQwenEditFiles, reorderQwenEditPrompt } from "./qwen-edit.js";
import { extFromMime, mimeFromFilename } from "./util.js";
import { probeVideoInfo } from "./video-probe.js";
import { safeCreationAssetName } from "./creation-output-names.js";
const exec = promisify(execFile);
const bad = (message) => { throw Object.assign(new Error(message), { code: "drama_media_invalid", status: 400 }); };
const hash = (v) => createHash("sha256").update(v).digest("hex");
const h3Fields = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];

export function dramaImageSize(settings) {
  const [a, b] = String(settings.aspectRatio || "16:9").split(":").map(Number);
  const w = a > 0 ? a : 16, h = b > 0 ? b : 9;
  const short = Math.min(Number(String(settings.resolution || "768p").replace(/p$/i, "")) || 768, 1080);
  const landscape = w >= h;
  const long = Math.round(short * (landscape ? w / h : h / w) / 16) * 16;
  let width = landscape ? long : Math.ceil(short / 16) * 16;
  let height = landscape ? Math.ceil(short / 16) * 16 : long;
  while (width * height < 655360) { width += 16; height = Math.round(width * h / w / 16) * 16 || height + 16; }
  return `${width}x${height}`;
}

/** Only gateway-owned files are readable. Never fetch supplied URLs. */
export async function readDramaMedia(config, url, expected = "") {
  let parsed; try { parsed = new URL(String(url || ""), "http://127.0.0.1"); } catch { bad("媒体地址无效"); }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) || !["http:", "https:"].includes(parsed.protocol)) bad("后台仅接受已迁移至本机网关的媒体");
  const match = parsed.pathname.match(/^\/files\/([^/]+)$/);
  if (!match) bad("参考媒体尚在浏览器中，请先迁移到网关后提交后台任务");
  const name = decodeURIComponent(match[1]);
  if (!name || /[\\/\x00]/.test(name) || name === "." || name === "..") bad("媒体文件名无效");
  const root = await fs.realpath(config.outputDir);
  const target = path.join(root, name);
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink() || !stat.isFile() || path.dirname(await fs.realpath(target)) !== root) bad("媒体路径不是受管普通文件");
  if (stat.size > 512 * 1024 * 1024) bad("媒体文件过大");
  const mime = mimeFromFilename(name);
  if (expected && !mime.startsWith(`${expected}/`)) bad("媒体类型与任务不匹配");
  return { buffer: await fs.readFile(target), originalname: name, mimetype: mime, filename: name, path: target };
}

async function board(files, dir, id, signal) {
  // Prompt maps cells numerically; the image itself has no text labels or font dependency.
  const columns = Math.ceil(Math.sqrt(files.length));
  const cell = Math.min(512, Math.floor(1536 / columns));
  const rows = Math.ceil(files.length / columns);
  const args = ["-nostdin", "-y", "-v", "error"];
  for (const file of files) args.push("-i", file.path);
  const filters = files.map((_, i) => `[${i}:v]scale=${cell}:${cell}:force_original_aspect_ratio=decrease,pad=${cell}:${cell}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1[v${i}]`);
  const layout = files.map((_, i) => `${(i % columns) * cell}_${Math.floor(i / columns) * cell}`).join("|");
  if (files.length === 1) filters.push("[v0]null[out]");
  else filters.push(`${files.map((_, i) => `[v${i}]`).join("")}xstack=inputs=${files.length}:layout=${layout}:fill=white[out]`);
  const output = path.join(dir, `${id}-board.png`);
  args.push("-filter_complex", filters.join(";"), "-map", "[out]", "-frames:v", "1", "-threads", "1", output);
  await exec("ffmpeg", args, { signal, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
  return { buffer: await fs.readFile(output), originalname: path.basename(output), mimetype: "image/png", path: output, grid: `${columns}x${rows}` };
}

const mediaError = (message, code, status = 409) => new GenerationError(message, { code, status });
const keepSampling = (signal) => signal?.aborted && ["gateway-shutdown", "persist-failed"].includes(signal.reason);
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
const digest = (value) => hash(JSON.stringify(canonical(value)));
const sourceUrl = (comfy) => String(typeof comfy.baseUrl === "function" ? comfy.baseUrl() : comfy.baseUrl || "").replace(/\/+$/, "");
const sourceSnapshot = (comfy) => ({
  baseUrlHash: hash(sourceUrl(comfy)),
  configuredBaseUrlHash: hash(String(typeof comfy.configuredBaseUrl === "function" ? comfy.configuredBaseUrl() : sourceUrl(comfy)).replace(/\/+$/, "")),
});
function inputSnapshot(project, op) {
  const target = { projectId: project.id, kind: op.kind, ...(op.shotId ? { shotId: op.shotId } : { assetKind: op.assetKind, assetId: op.assetId }) };
  const item = op.shotId ? project.shots.find((s) => s.id === op.shotId) : project.assets[op.assetKind]?.find((a) => a.id === op.assetId);
  const content = (value) => value ? Object.fromEntries(Object.entries(value).filter(([key]) => !["status", "error", "updatedAt", "createdAt"].includes(key))) : null;
  const references = [];
  if (item?.refs) {
    for (const [kind, ids] of [["characters", item.refs.characters || []], ["scenes", item.refs.scene ? [item.refs.scene] : []], ["props", item.refs.props || []]]) {
      for (const id of ids) references.push({ kind, id, content: content(project.assets[kind]?.find((a) => a.id === id)) });
    }
  }
  return { target, inputDigest: digest({ target, operation: op, settings: project.settings, item: content(item), references }) };
}
function checkSnapshot(project, op, before) {
  const current = inputSnapshot(project, op);
  if (current.inputDigest !== before.inputDigest || digest(current.target) !== digest(before.target)) throw mediaError("生成期间目标或输入已更改，不能覆盖新编辑", "drama_media_conflict");
}
function bounded(work, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return work(); }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
async function cancelPrompt(comfy, promptId) {
  try {
    const signal = AbortSignal.timeout(5000);
    await bounded(async () => {
      if (typeof comfy.request === "function" && typeof comfy.configuredBaseUrl === "function") {
        // 原客户端 cancel 会吞掉队列删除错误；这里必须确认两项请求均已结束。
        const results = await Promise.allSettled([
          comfy.request("/queue", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ delete: [promptId] }), signal, timeout: 5000 }),
          comfy.interrupt(promptId, { signal }),
        ]);
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      } else if (typeof comfy.cancel === "function") await comfy.cancel(promptId, { signal });
      else await comfy.interrupt(promptId, { signal });
    }, signal);
  } catch (error) {
    throw mediaError(`取消 ComfyUI 任务失败：${error?.message || error}`, "generation_cancel_failed", 502);
  }
}
async function recoverOutput({ deps, recovery, operationId, expected, signal, checkpoint, onProgress, timeoutMs }) {
  const { comfy, config, readLocalOutput } = deps;
  const checkSource = () => {
    if (!sourceUrl(comfy) || digest(sourceSnapshot(comfy)) !== digest(recovery.comfySource)) throw mediaError("ComfyUI 来源已变更，不能跨服务器恢复原采样", "drama_media_source_changed");
  };
  checkSource();
  // 正式客户端的 GET 会自动发现其他端口；恢复必须使用原地址且禁用自动发现。
  const original = typeof comfy.request === "function" && typeof comfy.configuredBaseUrl === "function" ? createComfyClient({ baseUrl: sourceUrl(comfy), autoDiscover: false, retryAttempts: 1, timeoutMs: 5000, downloadTimeoutMs: timeoutMs }) : comfy;
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(mediaError("恢复原采样等待超时，未重新提交工作流", "drama_media_recovery_timeout", 504)), timeoutMs);
  const wait = (work) => bounded(work, controller.signal);
  const checkDeleted = async () => {
    if (await wait(() => deps.isPromptDeleted?.(recovery.promptId))) throw mediaError("原采样产物已删除，禁止恢复", "drama_media_deleted", 410);
  };
  const query = async (work) => {
    checkSource();
    const value = await wait(work);
    checkSource();
    return value;
  };
  const completed = (history) => {
    if (!history) return false;
    if (history.prompt?.[1] && history.prompt[1] !== recovery.promptId) throw mediaError("历史记录与原采样 ID 不匹配", "drama_media_uncertain");
    const status = history.status;
    if (/^(error|failed|interrupted|cancelled|canceled)$/i.test(status?.status_str || "") || status?.messages?.some((event) => ["execution_error", "execution_interrupted"].includes(event?.[0]))) throw mediaError("原 ComfyUI 采样失败或已中断，不能恢复产物", "comfy_execution_failed", 502);
    return status?.completed === true && status?.status_str === "success";
  };
  try {
    await checkDeleted();
    await wait(() => checkpoint({ operationId, promptId: recovery.promptId, phase: "recovering" }));
    let history;
    for (;;) {
      await checkDeleted();
      history = await query(() => original.history(recovery.promptId, { signal: controller.signal }));
      if (completed(history)) break;
      const queue = await query(() => original.queue({ signal: controller.signal }));
      const queued = [queue?.queue_running, queue?.queue_pending].some((items) => Array.isArray(items) && items.some((item) => item?.[1] === recovery.promptId));
      if (!queued) {
        // queue 移除后 history 才出现，补读一次而不是误判丢失或重采样。
        history = await query(() => original.history(recovery.promptId, { signal: controller.signal }));
        if (completed(history)) break;
        throw mediaError(history ? "原采样只有未完成的历史记录，拒绝部分产物" : "找不到原采样的历史或排队记录，禁止重新提交", "drama_media_uncertain");
      }
      onProgress?.({ phase: "recovering", promptId: recovery.promptId, progress: 0.05 });
      await wait(() => new Promise((resolve) => {
        const timer = setTimeout(done, Math.max(1, Number(config.pollIntervalMs) || 750));
        function done() { clearTimeout(timer); controller.signal.removeEventListener("abort", done); resolve(); }
        controller.signal.addEventListener("abort", done, { once: true });
      }));
    }
    await checkDeleted();
    const candidates = collectOutputFiles(history).filter((file) => mimeFromFilename(file.filename).startsWith(`${expected}/`));
    for (const file of candidates) {
      let viewed = await query(() => readLocalOutput?.(file));
      if (!viewed) viewed = await query(() => original.view(file, { signal: controller.signal }));
      const contentType = String(viewed?.contentType || "application/octet-stream").split(";")[0].trim().toLowerCase();
      const mimeType = contentType === "application/octet-stream" ? mimeFromFilename(file.filename) : contentType;
      const bytes = viewed?.buffer;
      const imageBytes = bytes?.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) || (bytes?.[0] === 0xff && bytes?.[1] === 0xd8) || /^GIF8[79]a/.test(bytes?.subarray(0, 6).toString() || "") || bytes?.subarray(8, 12).toString() === "WEBP";
      if (!bytes?.length || !mimeType.startsWith(`${expected}/`) || (expected !== "image" && imageBytes)) continue;
      await checkDeleted();
      await query(() => comfy.registerGeneratedOutput?.({ file, buffer: bytes, promptId: recovery.promptId, requestId: operationId }));
      await checkDeleted();
      await wait(() => checkpoint({ operationId, promptId: recovery.promptId, phase: "completed" }));
      return { promptId: recovery.promptId, files: [{ ...file, buffer: bytes, mimeType }] };
    }
    throw mediaError(`原采样没有匹配的 ${expected} 完整输出`, "no_output_files", 502);
  } catch (error) {
    if (signal.aborted && signal.reason === "user-stop") {
      try { checkSource(); } catch { throw mediaError("ComfyUI 来源已变更，不能确认原采样取消", "generation_cancel_failed", 502); }
      await cancelPrompt(original, recovery.promptId);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export function createDramaMediaExecutor(deps) {
  const { config, comfy, registry, setup, tasks, videoMerger, logger, readLocalOutput, reloadRegistryAndSnapshot, requireModel, requireWorkflowMode, buildContext, uploadImages } = deps;
  const runners = deps.runners || { runImage, runVideo, runAudio };
  return async function executeMedia({ job, project, operation: op, signal, onProgress, checkpoint, recovery }) {
    if (!recovery) signal.throwIfAborted();
    const shot = op.shotId ? project.shots.find((s) => s.id === op.shotId) : null;
    const asset = op.assetId ? project.assets[op.assetKind]?.find((a) => a.id === op.assetId) : null;
    if (op.shotId && !shot || op.assetId && !asset) bad("媒体目标不存在");
    const operationId = `${job.id}_${hash(JSON.stringify(op)).slice(0, 16)}`;
    const video = op.kind === "shot-video", audio = op.kind === "asset-audio";
    const snapshot = op.kind === "merge" ? null : inputSnapshot(project, op);
    const saveResult = async (result) => {
      signal.throwIfAborted();
      if (await deps.isPromptDeleted?.(result.promptId)) throw mediaError("原采样产物已删除，禁止恢复", "drama_media_deleted", 410);
      signal.throwIfAborted();
      const file = result.files?.[0]; if (!file?.buffer?.length) bad("模型没有返回媒体文件");
      const ext = extFromMime(file.mimeType, file.filename, video ? "mp4" : audio ? "wav" : "png");
      const assetName = safeCreationAssetName(file.assetName || recovery?.assetName);
      // 保留创作工作流原有命名；先保存名称回执，崩溃后仍能复用同一个命名产物。
      if (assetName) await checkpoint({ operationId, promptId: result.promptId, assetName, phase: "downloaded" });
      let saved;
      if (recovery) {
        const url = `/files/${encodeURIComponent(`${assetName ? `${assetName}_` : ""}${operationId}.${ext}`)}`;
        try {
          const existing = await readDramaMedia(config, url);
          if (!existing.buffer.equals(file.buffer)) throw mediaError("原操作输出文件已更改，不能覆盖", "drama_media_conflict");
          saved = { url };
        } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      signal.throwIfAborted();
      if (!saved) saved = await tasks.saveOutput(operationId, file.buffer, ext, assetName);
      signal.throwIfAborted();
      if (await deps.isPromptDeleted?.(result.promptId)) throw mediaError("原采样产物已删除，禁止恢复", "drama_media_deleted", 410);
      return { patch: (latest) => {
        checkSnapshot(latest, op, snapshot);
        if (shot) return { shots: latest.shots.map((s) => s.id === shot.id ? { ...s, ...(video ? { videoUrl: saved.url, videoStorageKey: "", videoTask: undefined } : { imageUrl: saved.url, imageStorageKey: "" }), status: "done", error: "" } : s) };
        return { assets: { ...latest.assets, [op.assetKind]: latest.assets[op.assetKind].map((a) => a.id === asset.id ? { ...a, url: saved.url, storageKey: "", status: "done" } : a) } };
      }, result: { url: saved.url, promptId: result.promptId } };
    };
    if (recovery) {
      if (op.kind === "merge" || recovery.recoveryVersion !== 1 || typeof recovery.promptId !== "string" || !recovery.promptId.trim() || recovery.operationId !== operationId || !recovery.target || !recovery.inputDigest || !recovery.comfySource || typeof recovery.model !== "string" || typeof recovery.mode !== "string") throw mediaError("恢复检查点不完整或操作不匹配，禁止重新提交", "drama_media_uncertain");
      checkSnapshot(project, op, recovery);
      const requestedTimeout = Number(video ? config.videoTimeoutMs : config.requestTimeoutMs);
      const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? Math.min(requestedTimeout, 2147483647) : 10 * 60 * 1000;
      return saveResult(await recoverOutput({ deps, recovery, operationId, expected: video ? "video" : audio ? "audio" : "image", signal, checkpoint, onProgress, timeoutMs }));
    }
    const durableComfy = Object.create(comfy);
    let submissionSource;
    let persistenceFailed = false;
    for (const method of ["cancel", "interrupt"]) if (typeof comfy[method] === "function") durableComfy[method] = async (...args) => {
      if (keepSampling(signal) || (persistenceFailed && signal.reason !== "user-stop")) return;
      if (submissionSource && digest(sourceSnapshot(comfy)) !== digest(submissionSource)) throw mediaError("ComfyUI 来源已变更，不能确认原采样取消", "generation_cancel_failed", 502);
      if (method === "cancel") return cancelPrompt(comfy, args[0]);
      try { return await comfy[method](...args); }
      catch (error) { throw mediaError(`取消 ComfyUI 任务失败：${error?.message || error}`, "generation_cancel_failed", 502); }
    };
    durableComfy.submit = async (...args) => {
      signal.throwIfAborted();
      if (digest(sourceSnapshot(comfy)) !== digest(submissionSource)) throw mediaError("ComfyUI 来源已变更，禁止提交", "drama_media_source_changed");
      await checkpoint({ operationId, phase: "submitting" });
      signal.throwIfAborted();
      if (digest(sourceSnapshot(comfy)) !== digest(submissionSource)) throw mediaError("ComfyUI 来源已变更，禁止提交", "drama_media_source_changed");
      const submitted = await comfy.submit(...args);
      try { await checkpoint({ operationId, phase: "submitted", promptId: submitted.prompt_id || submitted.promptId }); }
      catch (error) {
        persistenceFailed = true;
        if (signal.aborted && signal.reason === "user-stop") {
          if (digest(sourceSnapshot(comfy)) !== digest(submissionSource)) throw mediaError("ComfyUI 来源已变更，不能确认原采样取消", "generation_cancel_failed", 502);
          await cancelPrompt(comfy, submitted.prompt_id || submitted.promptId);
        }
        throw error;
      }
      return submitted;
    };
    const common = { comfy: durableComfy, logger, signal, requestId: operationId, timeoutMs: config.videoTimeoutMs, pollIntervalMs: config.pollIntervalMs, loraCatalog: setup.loraNames?.(), modelAliasFor: setup.modelAliasFor, loaderSpecs: setup.modelLoaderSpecs?.(), readLocalOutput };
    let checkpointWrites = Promise.resolve();
    let checkpointError;
    common.onProgress = (event) => {
      onProgress?.(event);
      if (event?.promptId) checkpointWrites = checkpointWrites.then(() => checkpoint({ operationId, promptId: event.promptId, phase: event.phase })).catch((e) => { checkpointError = e; persistenceFailed = true; });
    };
    let result;
    if (op.kind === "merge") {
      const order = new Map(project.chapters.map((c) => [c.id, c.seq]));
      const shots = project.shots.filter((s) => op.chapterIds.includes(s.chapterId) && (s.videoUrl || s.videoStorageKey)).sort((a, b) => (order.get(a.chapterId) - order.get(b.chapterId)) || a.seq - b.seq);
      if (!shots.length || shots.length > 120) bad("合成需要1–120段视频");
      let cursor = 0; const clips = [];
      for (const s of shots) {
        signal.throwIfAborted(); const file = await readDramaMedia(config, s.videoUrl, "video");
        const duration = op.fullClips ? probeVideoInfo(file, []).duration : Number(s.duration);
        if (!(duration > 0)) bad("视频真实时长读取失败，不能静默裁切");
        clips.push({ buffer: file.buffer, inPoint: 0, outPoint: duration, duration, start: cursor, track: 0, layer: 0, volume: 1 }); cursor += duration;
      }
      const [width, height] = dramaImageSize(project.settings).split("x").map(Number);
      result = await videoMerger.merge({ clips, totalSeconds: cursor, size: { width, height }, signal, requestId: operationId, onProgress });
      signal.throwIfAborted();
      const saved = await tasks.saveOutput(operationId, result.buffer, "mp4");
      const film = { id: `film-${job.id}`, title: op.title || `成片 ${project.films.length + 1}`, chapterIds: op.chapterIds, shotCount: shots.length, duration: Math.round(cursor), url: saved.url, storageKey: "", createdAt: new Date().toISOString() };
      return { patch: (latest) => ({ films: [film, ...latest.films.filter((f) => f.id !== film.id)] }), result: { filmId: film.id } };
    }
    await reloadRegistryAndSnapshot(); signal.throwIfAborted();
    const model = String(video ? op.videoModel || project.settings.videoModel : audio ? op.assetKind === "musics" ? "audio-music" : "audio-voice-design" : op.imageModel || project.settings.imageModel).split("::").at(-1);
    const baseEntry = requireModel(registry, setup, model, video ? "video" : audio ? "audio" : "image");
    let files = [], prompt = "", mode = "", params = {}, negative;
    if (video) {
      if (!Number.isInteger(shot.duration) || shot.duration < 4 || shot.duration > 15) bad("视频时长必须是4–15秒整数");
      files = [await readDramaMedia(config, shot.imageUrl, "image")];
      const workflow = baseEntry.id || model;
      mode = /frames|flf2v/.test(workflow) ? "frames" : "reference";
      if (/t2v/.test(workflow) && !/ref2v/.test(workflow)) bad("所选模型不支持首帧，不能静默丢弃图片");
      if (mode === "frames") params.frameMode = "first";
      prompt = shot.h3Prompt ? h3Fields.map((k) => `${k}:\n${shot.h3Prompt[k] || ""}`).join("\n\n") : [shot.positive, shot.actionProgression, shot.dialogue].filter(Boolean).join("\n");
    } else if (audio) {
      mode = op.assetKind === "musics" ? "music" : "voice-design";
      if (baseEntry.audioMode && baseEntry.audioMode !== mode) bad("音频模型模式不匹配");
      prompt = asset.prompt || asset.description || asset.name;
      params = mode === "music" ? { maxDuration: 60, lyrics: "" } : { voiceDescription: asset.voice || "清晰自然的成年普通话音色" };
    } else if (shot) {
      const refs = [];
      const add = (kind, id) => {
        const a = project.assets[kind]?.find((item) => item.id === id);
        if (!a) bad(`引用素材 ${id} 不存在`);
        if (!refs.some((v) => v.id === id)) refs.push(a);
      };
      for (const id of shot.refs.characters) add("characters", id);
      if (shot.refs.scene) add("scenes", shot.refs.scene);
      for (const id of shot.refs.props) add("props", id);
      files = await Promise.all(refs.map((a) => readDramaMedia(config, a.url, "image")));
      prompt = [shot.positive, shot.continuity?.openingState && `起始状态：${shot.continuity.openingState}`, shot.continuity?.screenDirection && `屏幕方向：${shot.continuity.screenDirection}`, shot.positionLock && `空间锚点：${shot.positionLock}`].filter(Boolean).join("\n");
      prompt += "\n人物参考只锁脸、服装和发型，不照搬参考图的姿势或背景；场景锁定家具和光线。严格服从本镜站位，隔桌相对不能画成并排。不生成参考拼板边框与文字。";
      const boundCapacity = Object.values(baseEntry.bindings || {}).reduce((max, binding) => binding?.from === "image" ? Math.max(max, binding.array ? Number(binding.max || binding.min || 1) : Number(binding.imageIndex || 0) + 1) : max, 0);
      const capacity = baseEntry.id === "image-qwen21" ? 3 : Number(baseEntry.imageInputs ?? baseEntry.maxImages ?? boundCapacity);
      if (files.length && capacity < 1) bad("模型未声明可用参考容量，不能丢弃参考");
      if (files.length > capacity) {
        const retained = refs.map((r, i) => ({ r, i })).filter(({ r }) => shot.refs.characters.includes(r.id)).slice(0, capacity - 1).map(({ i }) => i);
        const packed = refs.map((_, i) => i).filter((i) => !retained.includes(i));
        const combined = await board(packed.map((i) => files[i]), config.outputDir, operationId, signal);
        prompt += `\n参考图${retained.length + 1}为${combined.grid}素材拼板，不是最终画面，各格从左到右从上到下：${packed.map((i, n) => `第${n + 1}格=${refs[i].name}(${refs[i].id})`).join("；")}`;
        files = [...retained.map((i) => files[i]), combined];
        prompt += `\n独立人物图：${retained.map((i, n) => `图${n + 1}=${refs[i].name}(${refs[i].id})`).join("；")}`;
      } else prompt += `\n参考绑定：${refs.map((r, i) => `图${i + 1}=${r.name}(${r.id})`).join("；")}`;
      negative = shot.negative;
      mode = files.length ? "edit" : baseEntry.id === "image-qwen21" ? "t2i" : "";
    } else {
      prompt = [asset.prompt || asset.description, asset.name].filter(Boolean).join("\n");
      mode = baseEntry.id === "image-qwen21" ? "t2i" : "";
    }
    if (!prompt.trim()) bad("没有生成提示词");
    if (baseEntry.variants) requireWorkflowMode(setup, baseEntry, mode);
    const entry = baseEntry.variants && mode ? registry.resolveForMode(baseEntry, mode) : baseEntry;
    if (baseEntry.id === "image-qwen21" && mode === "edit" && files.length > 1) { prompt = reorderQwenEditPrompt(prompt, files.length); files = reorderQwenEditFiles(files); }
    signal.throwIfAborted();
    const uploadedImages = await uploadImages(comfy, files);
    const resolution = Number(String(project.settings.resolution).replace(/p$/i, "")) || 720;
    const context = buildContext({ prompt, negative, mode, count: 1, size: dramaImageSize(project.settings), quality: resolution >= 1080 ? "1080" : resolution >= 720 ? "720" : "480", seconds: video ? shot.duration : undefined, images: files, uploadedImages, params, presets: entry.presets, voiceDescription: params.voiceDescription, lyrics: params.lyrics });
    submissionSource = sourceSnapshot(comfy);
    await checkpoint({ recoveryVersion: 1, operationId, model, mode, comfySource: submissionSource, ...snapshot, phase: "ready" });
    signal.throwIfAborted();
    result = await runners[video ? "runVideo" : audio ? "runAudio" : "runImage"]({ ...common, entry, context, timeoutMs: video ? config.videoTimeoutMs : config.requestTimeoutMs });
    await checkpointWrites; if (checkpointError) throw checkpointError; signal.throwIfAborted();
    return saveResult(result);
  };
}
