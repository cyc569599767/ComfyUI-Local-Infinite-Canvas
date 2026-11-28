import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { safeCreationAssetName } from "./creation-output-names.js";
import { extFromMime, mimeFromFilename, nowIso, randomId, safeFileName, writeJsonAtomic } from "./util.js";

function fileUrl(filename) {
  return `/files/${encodeURIComponent(filename)}`;
}

function publicTask(task) {
  if (!task) return null;
  return {
    id: task.id,
    object: task.object || "video",
    kind: task.kind || task.object || "video",
    result: task.result || null,
    outputFiles: task.outputFiles || [],
    status: task.status,
    progress: task.progress,
    ...(["voice_studio", "song_studio"].includes(task.kind) ? { phase: ["completed", "failed", "cancelled", "cancelling", "queued"].includes(task.status) ? task.status : task.phase || task.status } : {}),
    ...(task.kind === "song_studio" ? { steps: task.steps || null } : {}),
    model: task.model,
    request: task.request,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt || null,
    promptId: task.promptId || null,
    url: task.url || null,
    file: task.file || null,
    mimeType: task.mimeType || null,
    bytes: task.bytes || 0,
    error: task.error || null,
    ...(task.kind === "prompt_optimization" ? { cancelFailed: task.cancelFailed === true } : {}),
    partialOutput: task.partialOutput || null,
    ...(task.artifactDeleted ? { artifactDeleted: true } : {}),
    ...(task.deletedOutputFiles?.length ? { deletedOutputFiles: task.deletedOutputFiles } : {}),
  };
}

export function createTaskStore({ dataDir, outputDir = path.join(dataDir, "outputs"), logger, retentionDays = 0, maxTasks = 0, outputRegistry = null } = {}) {
  const tasks = new Map();
  const queue = [];
  const file = path.join(dataDir, "tasks.json");
  fs.mkdirSync(outputDir, { recursive: true });
  let running = false;
  let persistTimer = null;
  let persistQueue = Promise.resolve();
  let loaded = false;

  function taskTime(task) {
    return Date.parse(task.completedAt || task.updatedAt || task.createdAt) || 0;
  }

  async function removeOutput(task) {
    const files = new Set([task?.file, ...(task?.outputFiles || [])].filter(Boolean));
    const root = path.resolve(outputDir);
    let removed = 0;
    for (const file of files) {
      const resolved = path.resolve(file);
      if (!resolved.startsWith(`${root}${path.sep}`)) continue;
      try {
        await fsp.unlink(resolved);
        removed += 1;
      } catch (error) {
        if (error?.code !== "ENOENT") logger?.warn?.(`删除输出文件失败：${error.message}`);
      }
    }
    return removed;
  }

  // 只清理终态任务；retentionDays / maxTasks 为 0 时保持现有行为，不删除任何记录。
  async function cleanup({ retentionDays: days = retentionDays, maxTasks: limit = maxTasks } = {}) {
    const terminal = [...tasks.values()].filter((task) => ["completed", "failed", "cancelled"].includes(task.status));
    const cutoff = days > 0 ? Date.now() - days * 86400000 : null;
    const drop = new Set();
    for (const task of terminal) {
      if (cutoff !== null && taskTime(task) < cutoff) drop.add(task.id);
    }
    if (limit > 0) {
      const oldest = terminal.filter((task) => !drop.has(task.id)).sort((a, b) => taskTime(a) - taskTime(b));
      while (tasks.size - drop.size > limit && oldest.length) drop.add(oldest.shift().id);
    }
    if (!drop.size) return { removed: 0, filesDeleted: 0 };
    let filesDeleted = 0;
    for (const id of drop) {
      filesDeleted += await removeOutput(tasks.get(id));
      tasks.delete(id);
    }
    await persistNow();
    logger?.info?.(`清理任务 ${drop.size} 个，删除输出文件 ${filesDeleted} 个`);
    return { removed: drop.size, filesDeleted };
  }

  function persistNow({ strict = false } = {}) {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const payload = { version: 1, updatedAt: nowIso(), tasks: [...tasks.values()].map(publicTask) };
    const operation = persistQueue.then(() => writeJsonAtomic(file, payload));
    persistQueue = operation.catch((error) => {
      logger?.warn?.(`保存任务失败：${error.message}`);
    });
    return strict ? operation : persistQueue;
  }

  function schedulePersist() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persistNow();
    }, 250);
    if (typeof persistTimer.unref === "function") persistTimer.unref();
  }

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(await fsp.readFile(file, "utf8"));
      for (const item of raw.tasks || []) {
        if (!item?.id) continue;
        const task = { ...item, object: item.object || "video", kind: item.kind || item.object || "video" };
        if (task.object === "image" && Array.isArray(task.result?.data) && !task.artifactDeleted) {
          invalidateImageOutputs(task, (target) => (task.deletedOutputFiles || []).includes(target) || outputRegistry?.isDeleted(target));
        }
        if (task.artifactDeleted || (task.object !== "image" && (outputRegistry?.isPromptDeleted(task.promptId || task.partialOutput?.promptId) || [task.file, ...(task.outputFiles || []), ...(task.object === "video" ? [path.join(outputDir, `${task.id}.mp4`)] : [])].some((file) => outputRegistry?.isDeleted(file))))) {
          invalidateArtifacts(task);
          tasks.set(task.id, task);
          continue;
        }
        // 文本任务只依赖 tasks.json 中的结果，不要求视频或 3D 产物文件。
        if (task.kind === "prompt_optimization") {
          if (task.status === "cancelling") {
            task.cancelFailed = true;
            task.error = task.error || "提示词任务取消尚未确认，请重试停止";
            task.completedAt = null;
          } else if (["running", "queued"].includes(task.status)) {
            task.status = "failed";
            task.error = "网关在任务完成前重启";
            task.completedAt = nowIso();
          } else if (task.status === "completed" && (typeof task.result?.prompt !== "string" || typeof task.result?.mode !== "string" || !Number.isFinite(task.result?.duration))) {
            task.status = "failed";
            task.error = "提示词结果不存在";
            task.completedAt = nowIso();
          }
          tasks.set(task.id, task);
          continue;
        }
        // 旧版本任务记录没存 file；按 task id 在输出目录里找回，避免把已完成任务误判失败。
        if (!task.file && task.object === "video") {
          const candidate = path.join(outputDir, `${task.id}.mp4`);
          if (fs.existsSync(candidate)) task.file = candidate;
        }
        if (task.file && fs.existsSync(task.file) && (task.object === "video" || (task.kind === "song_studio" && task.phase === "saving" && task.status === "running") || (task.status === "completed" && (task.object === "audio" || task.result)))) {
          task.url = fileUrl(path.basename(task.file));
          if (task.status !== "completed") {
            task.status = "completed";
            task.progress = 1;
            task.error = null;
            task.completedAt = task.completedAt || nowIso();
          }
        } else if (task.status === "running" || task.status === "cancelling" || task.status === "queued") {
          task.status = "failed";
          task.error = "网关在任务完成前重启";
          task.completedAt = nowIso();
        }
        if (task.status === "completed" && (!task.file || !fs.existsSync(task.file))) {
          task.status = "failed";
          task.error = "输出文件不存在";
          task.completedAt = nowIso();
        }
        if (task.object === "image" && task.status === "completed" && (!task.result?.data?.length || task.outputFiles?.some((file) => file && !(task.deletedOutputFiles || []).includes(file) && !fs.existsSync(file)))) {
          task.status = "failed";
          task.error = "图片产物文件不存在";
        }
        tasks.set(task.id, task);
      }
      await persistNow();
    } catch {
      // 第一次运行没有 tasks.json。
    }
  }

  function invalidateArtifacts(task) {
    task.artifactDeleted = true;
    task.status = "failed";
    task.error = "artifact_deleted";
    task.url = null;
    task.result = null;
    task.partialOutput = null;
    task.updatedAt = nowIso();
    task.completedAt ||= task.updatedAt;
  }

  function invalidateImageOutputs(task, isDeleted) {
    // Keep output indices stable: a removed slot is a tombstone, not an array splice.
    const outputs = task.outputFiles || [];
    const deleted = new Set(task.deletedOutputFiles || []);
    let changed = false;
    const data = task.result.data.map((item, index) => {
      let target = outputs[index];
      if (!target && item?.url) {
        try {
          const match = new URL(item.url, "http://localhost").pathname.match(/^\/files\/([^/]+)$/);
          const name = match && decodeURIComponent(match[1]);
          if (name && !/[\\/]/.test(name)) target = path.join(outputDir, name);
        } catch { /* Unknown addresses cannot authorize deletion. */ }
      }
      if (!item?.artifactDeleted && target && isDeleted(target)) {
        changed = true;
        deleted.add(target);
        return { ...item, url: null, b64_json: undefined, artifactDeleted: true };
      }
      return item;
    });
    if (!changed) return;
    task.deletedOutputFiles = [...deleted];
    task.result = { ...task.result, data };
    const primary = data.findIndex((item) => item && !item.artifactDeleted && item.url);
    if (primary < 0) invalidateArtifacts(task);
    else {
      task.file = outputs[primary] || task.file;
      task.url = data[primary].url;
      task.updatedAt = nowIso();
    }
  }

  async function markArtifactsDeleted(files, promptIds = [], taskIds = []) {
    const normalize = (file) => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
    const deleted = new Set(files.map(normalize));
    const affected = [...tasks.values()].filter((task) => taskIds.includes(task.id) || promptIds.includes(task.promptId || task.partialOutput?.promptId) || [task.file, ...(task.outputFiles || [])].some((file) => file && deleted.has(normalize(file))));
    if (affected.some((task) => ["queued", "running", "cancelling"].includes(task.status) || task._run)) {
      throw Object.assign(new Error("任务仍在执行，不能删除产物"), { status: 409, code: "media_delete_active_task" });
    }
    for (const task of affected) {
      if (task.object === "image" && Array.isArray(task.result?.data)) {
        invalidateImageOutputs(task, (target) => deleted.has(normalize(target)));
      } else invalidateArtifacts(task);
    }
    if (affected.length) await persistNow({ strict: true });
  }

  function get(id) {
    return tasks.get(id) || null;
  }

  function list() {
    return [...tasks.values()].map(publicTask).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  function create({ id = randomId("task_"), object = "video", kind = object, model, request = {} } = {}) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      throw Object.assign(new Error("任务 ID 无效"), { status: 400, code: "invalid_task_id" });
    }
    const existing = tasks.get(id);
    if (existing) {
      if ((existing.kind || existing.object || "video") !== kind) {
        throw Object.assign(new Error("任务 ID 已被其他类型使用"), { status: 409, code: "task_id_conflict" });
      }
      return existing;
    }
    const task = {
      id,
      object,
      kind,
      result: null,
      outputFiles: [],
      status: "queued",
      progress: 0,
      model,
      request,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      completedAt: null,
      promptId: null,
      url: null,
      file: null,
      mimeType: null,
      bytes: 0,
      error: null,
    };
    tasks.set(task.id, task);
    void persistNow();
    return task;
  }

  function reserve(input) {
    const created = !tasks.has(input.id);
    const task = create(input);
    if (task.object !== input.object || task.kind !== input.kind) {
      throw Object.assign(new Error("任务 ID 已被其他类型使用"), { status: 409, code: "task_id_conflict" });
    }
    return { task, created };
  }

  function enqueue(task, run) {
    // create/持久化之间可有同 ID 请求或取消，只有第一次排队能取得执行权。
    if (task.status !== "queued" || task._run) return task;
    task._run = run;
    queue.push(task);
    void pump();
    return task;
  }

  async function pump() {
    if (running) return;
    const task = queue.shift();
    if (!task) return;
    running = true;
    const controller = new AbortController();
    task._controller = controller;
    try {
      task.status = "running";
      task.progress = 0.02;
      task.updatedAt = nowIso();
      schedulePersist();
      const result = await task._run(
        task,
        (event) => {
          const progress = typeof event === "number" ? event : event?.progress;
          if (Number.isFinite(progress)) task.progress = Math.max(task.progress || 0, progress);
          if (event?.promptId) task.promptId = event.promptId;
          if (["voice_studio", "song_studio"].includes(task.kind) && event?.phase) task.phase = event.phase;
          if (task.kind === "song_studio" && Number.isFinite(event?.steps?.step) && Number.isFinite(event?.steps?.total)) task.steps = { step: event.steps.step, total: event.steps.total };
          task.updatedAt = nowIso();
          schedulePersist();
        },
        controller.signal,
      );
      if (task._cancelFailed) {
        task.status = "failed";
        task.completedAt = task.completedAt || nowIso();
      } else if (task._cancelled) {
        task.status = "cancelled";
        task.error = "任务已取消";
        task.completedAt = nowIso();
      } else {
        if (task.kind === "prompt_optimization") {
          controller.signal.throwIfAborted();
          task.result = { prompt: result.prompt, mode: result.mode, duration: result.duration };
        } else {
          const saved = await saveResult(task.id, result, controller.signal);
          Object.assign(task, saved);
          if (task.kind === "song_studio") {
            // 先持久化已完整保存的文件关联，再公开 completed；磁盘异常不得假报成功。
            task.phase = "saving";
            task.promptId = result.promptId || task.promptId;
            task.result = result.result || task.result;
            await persistNow({ strict: true });
            // 快照写入期间仍可取消；保留已落盘文件的关联，不得覆盖为 completed。
            controller.signal.throwIfAborted();
          }
        }
        task.status = "completed";
        task.progress = 1;
        task.promptId = result.promptId || task.promptId;
        task.completedAt = nowIso();
        if (task.kind === "song_studio") await persistNow({ strict: true });
      }
    } catch (error) {
      if (task.kind === "prompt_optimization" && error?.code === "prompt_optimize_cancel_failed") {
        task.cancelFailed = true;
        task.status = "cancelling";
        task.error = error.details?.reason === "prompt_id_unknown"
          ? "提示词任务取消失败：未知 promptId，无法确认取消，请检查 ComfyUI 队列"
          : "提示词任务取消失败，请重试停止或检查 ComfyUI 队列";
      } else if ((task.object === "image" || ["voice_studio", "song_studio"].includes(task.kind)) && error?.code === "generation_cancel_failed") {
        task.status = "failed";
        task.error = error.message;
      } else {
        task.status = !task._cancelFailed && (task._cancelled || error?.code === "cancelled") ? "cancelled" : "failed";
        if (!task._cancelFailed) task.error = error?.message || String(error);
      }
      // 生成其实成功了、只是文件没取回来时，把线索留下：
      // 用户能凭 promptId 去 ComfyUI 的 output 目录自己取，不必重跑一遍。
      // 只写一句「失败」会让人以为视频没了，然后重新生成——白烧一次算力。
      if (error?.code === "output_download_failed" && error.details) {
        task.partialOutput = {
          promptId: error.details.promptId || task.promptId || null,
          filename: error.details.filename || null,
          subfolder: error.details.subfolder || "",
          type: error.details.type || "output",
        };
      }
      task.completedAt = task.status === "cancelling" ? null : nowIso();
      logger?.warn?.(`任务 ${task.id} 失败：${task.error}`);
    } finally {
      delete task._run;
      delete task._controller;
      delete task._cancelled;
      delete task._cancelFailed;
      task.updatedAt = nowIso();
      running = false;
      await persistNow();
      void pump();
    }
  }

  async function saveResult(id, output, signal) {
    const outputFiles = [];
    try {
      signal?.throwIfAborted();
      if (output.images) {
        if (!output.images.length) throw new Error("图片任务没有返回产物");
        const data = [];
        let primary;
        for (const [index, image] of output.images.entries()) {
          signal?.throwIfAborted();
          const saved = await saveOutput(`${id}_${index}`, image.buffer, extFromMime(image.mimeType, image.filename, "png"), image.assetName);
          outputFiles.push(saved.file);
          primary ||= { ...saved, mimeType: image.mimeType || "image/png" };
          data.push({ url: saved.url, bytes: saved.bytes, mimeType: image.mimeType || "image/png" });
        }
        signal?.throwIfAborted();
        return { ...primary, outputFiles, result: { data, seed: output.usedSeed ?? null } };
      }
      if (!output.artifacts) {
        const saved = await saveOutput(id, output.buffer, output.ext || extFromMime(output.mimeType, output.filename, "mp4"), output.assetName);
        outputFiles.push(saved.file);
        signal?.throwIfAborted();
        return { ...saved, outputFiles, mimeType: output.mimeType || (/\.(wav|mp3|flac|m4a|ogg|opus)$/i.test(saved.file) ? mimeFromFilename(saved.file) : "video/mp4"), ...(output.result ? { result: output.result } : {}) };
      }
      const result = { ...output.result };
      let primary;
      for (const [key, artifact] of Object.entries(output.artifacts)) {
        signal?.throwIfAborted();
        if (!artifact) {
          result[key] = null;
          continue;
        }
        const saved = await saveOutput(`${id}_${key}`, artifact.buffer, extFromMime(artifact.mimeType, artifact.filename), artifact.assetName);
        outputFiles.push(saved.file);
        result[key] = { ...result[key], url: saved.url, bytes: saved.bytes, filename: artifact.filename };
        if (key === "model") primary = { ...saved, mimeType: artifact.mimeType || "application/octet-stream" };
      }
      signal?.throwIfAborted();
      if (!primary) throw new Error("3D 任务缺少主模型产物");
      return { ...primary, outputFiles, result };
    } catch (error) {
      // 保存中途失败或取消不能留下孤立的部分产物。
      await removeOutput({ outputFiles });
      throw error;
    }
  }

  async function saveOutput(id, buffer, ext = "mp4", assetName = "") {
    const name = safeCreationAssetName(assetName);
    const extension = safeFileName(ext).replace(/[^a-z0-9]/gi, "") || "bin";
    const stem = `${name ? `${name}_` : ""}${safeFileName(id)}`;
    let filename = `${stem}.${extension}`;
    let target = path.join(outputDir, filename);
    try { await fsp.writeFile(target, buffer, { flag: "wx" }); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      filename = `${stem}_${randomId("")}.${extension}`;
      target = path.join(outputDir, filename);
      await fsp.writeFile(target, buffer, { flag: "wx" });
    }
    await outputRegistry?.registerGateway(target, buffer);
    return { file: target, url: fileUrl(filename), bytes: buffer.length };
  }

  async function cancel(id, comfy) {
    const task = tasks.get(id);
    if (!task) return null;
    if (["completed", "failed", "cancelled"].includes(task.status)) return publicTask(task);
    if (task.status === "queued") {
      const index = queue.indexOf(task);
      if (index >= 0) queue.splice(index, 1);
      delete task._run;
      delete task._controller;
      delete task._cancelled;
      delete task._cancelFailed;
      task.status = "cancelled";
      task.error = "任务已取消";
      task.completedAt = nowIso();
      task.updatedAt = nowIso();
      await persistNow();
      return publicTask(task);
    }

    if (task.kind === "prompt_optimization") {
      // 执行中由优化器独占取消；执行已退出或恢复快照后，按原 promptId 重试，绝不重提优化。
      if (task._controller) {
        task._cancelled = true;
        task.status = "cancelling";
        task.updatedAt = nowIso();
        schedulePersist();
        task._controller.abort();
        return publicTask(task);
      }
      if (task._cancelPromise) return task._cancelPromise;
      task.status = "cancelling";
      task.cancelFailed = false;
      task.error = null;
      task.completedAt = null;
      task.updatedAt = nowIso();
      task._cancelPromise = Promise.resolve().then(async () => {
        try {
          if (!task.promptId) {
            task.cancelFailed = true;
            task.error = "提示词任务取消失败：未知 promptId，无法确认取消，请检查 ComfyUI 队列";
          } else {
            await comfy.cancel(task.promptId);
            task.status = "cancelled";
            task.error = "任务已取消";
            task.completedAt = nowIso();
          }
        } catch {
          task.cancelFailed = true;
          task.error = "提示词任务取消失败，请重试停止或检查 ComfyUI 队列";
        } finally {
          task.updatedAt = nowIso();
          await persistNow();
        }
        return publicTask(task);
      });
      try {
        return await task._cancelPromise;
      } finally {
        delete task._cancelPromise;
      }
    }

    task._cancelled = true;
    task._cancelFailed = false;
    task.status = "cancelling";
    task.updatedAt = nowIso();
    schedulePersist();
    task._controller?.abort();
    try {
      // 提示词优化器负责等待自身的取消请求，避免重复 interrupt 波及下一项任务。
      if (task.kind !== "prompt_optimization" && !["voice_studio", "song_studio"].includes(task.kind) && task.object !== "image" && task.promptId && comfy) await (typeof comfy.cancel === "function" ? comfy.cancel(task.promptId) : comfy.interrupt(task.promptId));
    } catch (error) {
      task._cancelFailed = true;
      task.status = "failed";
      task.error = `任务取消失败：${error?.message || error}`;
      task.completedAt = nowIso();
      task.updatedAt = nowIso();
      await persistNow();
      throw error;
    }
    return publicTask(task);
  }

  async function cancelInFlight(comfy, { timeoutMs = 2500 } = {}) {
    const active = [...tasks.values()].filter((task) => task.status === "running" || task.status === "cancelling" || task.status === "queued");
    if (!active.length) return { total: 0, timedOut: false };
    let timer = null;
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(0, Number(timeoutMs) || 0));
    });
    const work = Promise.allSettled(active.map((task) => cancel(task.id, comfy))).then(() => "done");
    let outcome = "done";
    try {
      outcome = await Promise.race([work, guard]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return { total: active.length, timedOut: outcome === "timeout" };
  }

  function contentPath(id) {
    const task = tasks.get(id);
    if (!task?.file || task.artifactDeleted || outputRegistry?.isDeleted(task.file)) return null;
    const resolved = path.resolve(task.file);
    const root = path.resolve(outputDir);
    return resolved.startsWith(`${root}${path.sep}`) && fs.existsSync(resolved) ? resolved : null;
  }

  return { load, create, reserve, enqueue, get, list, cancel, cancelInFlight, contentPath, publicTask, saveOutput, saveResult, persistNow, cleanup, markArtifactsDeleted };
}
