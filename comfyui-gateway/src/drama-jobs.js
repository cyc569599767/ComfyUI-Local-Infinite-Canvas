import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { writeJsonAtomic } from "./util.js";
import { generateDramaUnit } from "./drama-generation.js";
import { isCompleteH3Prompt } from "./drama-skill.js";

const ACTIVE = new Set(["queued", "running", "cancelling"]);
const KINDS = new Set(["text", "shot-media", "asset-media", "merge", "pipeline"]);
const TEXT = new Set(["novel", "chapters", "write", "assets", "h3plan", "h3", "locks", "storyboard"]);
const ASSETS = ["characters", "scenes", "props", "audios", "musics"];
const VISUAL_ASSETS = ["characters", "scenes", "props"];
const hasMedia = (item, prefix = "") => [prefix ? `${prefix}Url` : "url", prefix ? `${prefix}StorageKey` : "storageKey"].some((field) => typeof item?.[field] === "string" && item[field].trim());
const completeH3 = (shot) => isCompleteH3Prompt(shot.h3Prompt) && Boolean(shot.positive?.trim());
const matchingFilm = (project) => project.shots.length > 0 && project.films.some((film) => hasMedia(film) && film.shotCount === project.shots.length && film.chapterIds.length === project.chapters.length && new Set(film.chapterIds).size === project.chapters.length && project.chapters.every((chapter) => film.chapterIds.includes(chapter.id)));
const clone = (v) => structuredClone(v);
const now = () => new Date().toISOString();
const fail = (message, code = "drama_job_invalid", status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const cleanInput = (v) => {
  if (Array.isArray(v)) return v.map(cleanInput);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => !/^(cloud|apiKey|token|authorization|headers|password|secret)$/i.test(k)).map(([k, value]) => [k, cleanInput(value)]));
  return v;
};
const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
// 新协议已保存真实采样ID与输入快照时，仅允许接回原采样；旧未知提交仍拒绝重跑。
const recoverableMedia = (pending) => Boolean(pending?.started && ["shot-image", "shot-video", "asset-image", "asset-audio"].includes(pending.operation?.kind) && pending.details?.recoveryVersion === 1 && typeof pending.details.promptId === "string" && pending.details.promptId.trim());

function appendStoryboard(project, chapter) {
  const existing = project.shots.filter((shot) => shot.chapterId === chapter.id);
  const ignored = new Set(["id", "chapterId", "seq", "imageStorageKey", "imageUrl", "videoStorageKey", "videoUrl", "videoTask", "status", "error"]);
  const matched = new Map();
  for (const shot of existing) {
    const draft = chapter.h3Plan[shot.seq - 1];
    if (!draft || matched.has(shot.seq) || Object.keys(draft).some((field) => !ignored.has(field) && JSON.stringify(draft[field]) !== JSON.stringify(shot[field]))) {
      fail(`第${chapter.seq}章已有分镜 ${shot.id} 与 H3 草案冲突；已保留旧镜头和媒体，请先核对，自动流程不能覆盖`, "drama_job_conflict", 409);
    }
    matched.set(shot.seq, shot);
  }
  const used = new Set(project.shots.map((shot) => shot.id));
  const added = [];
  for (const [index, draft] of chapter.h3Plan.entries()) {
    if (matched.has(index + 1)) continue;
    const baseId = `${chapter.id}-h3-${index + 1}`.slice(0, 58); let id = baseId;
    for (let suffix = 1; used.has(id); suffix++) id = `${baseId}-${suffix}`;
    used.add(id);
    added.push({ ...draft, id, seq: index + 1, chapterId: chapter.id, imageStorageKey: "", imageUrl: "", videoStorageKey: "", videoUrl: "", videoTask: undefined, status: "idle", error: "" });
  }
  return [...project.shots, ...added];
}

/** Durable scheduler. HTTP disconnects never own the execution AbortController. */
export function createDramaJobManager({ dataDir, dramas, dramaAi, executeMedia, logger }) {
  const file = path.join(dataDir, "drama-jobs.json");
  let jobs = new Map();
  let writes = Promise.resolve();
  let shuttingDown = false;
  let shutdownWork;
  const checkOpen = () => { if (shuttingDown) fail("后台任务管理器正在关闭", "drama_job_shutdown", 503); };
  const controllers = new Map();
  const workers = new Map();
  const credentials = new Map();
  let mediaQueue = Promise.resolve();
  const serializedMedia = async (args) => {
    const previous = mediaQueue;
    let release, onAbort;
    mediaQueue = new Promise((resolve) => { release = resolve; });
    try {
      args.signal.throwIfAborted();
      await Promise.race([previous, new Promise((_, reject) => {
        onAbort = () => reject(Object.assign(new Error("媒体排队已取消"), { name: "AbortError" }));
        args.signal.addEventListener("abort", onAbort, { once: true });
      })]);
      args.signal.removeEventListener("abort", onAbort);
      args.signal.throwIfAborted();
      return await executeMedia(args);
    } finally {
      if (onAbort) args.signal.removeEventListener("abort", onAbort);
      // 排队取消可立即退出，但后续任务仍须等待原来的前置媒体。
      void previous.then(release);
    }
  };
  const safeText = (id, value) => {
    let text = String(value || "").slice(0, 4000);
    const key = credentials.get(id)?.apiKey;
    if (key) text = text.split(key).join("[redacted]");
    return text.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/([?&](?:key|token|api_key)=)[^\s&]+/gi, "$1[redacted]");
  };
  function transaction(fn) {
    const op = writes.then(async () => {
      const next = new Map([...jobs].map(([id, job]) => [id, clone(job)]));
      const result = fn(next);
      await writeJsonAtomic(file, { version: 1, jobs: [...next.values()] });
      jobs = next;
      return result;
    });
    writes = op.catch(() => {});
    return op;
  }
  async function change(id, mutate) {
    return transaction((next) => {
      const job = next.get(id);
      if (!job) fail("后台任务不存在", "drama_job_not_found", 404);
      mutate(job);
      job.updatedAt = now();
      return clone(job);
    });
  }
  function log(job, phase, message) {
    job.phase = phase;
    job.message = safeText(job.id, message);
    job.logs.push({ seq: (job.logs.at(-1)?.seq || 0) + 1, at: now(), phase, message: job.message });
  }
  const active = (projectId) => clone([...jobs.values()].find((j) => j.projectId === projectId && ACTIVE.has(j.status)) || null);
  const get = (projectId, id) => { const j = jobs.get(id); return j?.projectId === projectId ? clone(j) : null; };
  const list = (projectId) => [...jobs.values()].filter((j) => j.projectId === projectId).map(clone).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  async function load() {
    let raw;
    try { raw = JSON.parse(await fs.readFile(file, "utf8")); }
    catch (e) { if (e.code === "ENOENT") return; throw new Error("后台任务文件读取失败，不能以空列表覆盖原记录"); }
    if (raw.version !== 1 || !Array.isArray(raw.jobs)) throw new Error("后台任务文件格式无效");
    jobs = new Map(raw.jobs.map((job) => [job.id, job]));
    await transaction((next) => {
      for (const j of next.values()) if (ACTIVE.has(j.status)) {
        j.status = "interrupted"; j.updatedAt = now();
        j.error = "网关重启，保留检查点；需核对在途媒体后显式继续，不会自动重采样";
        log(j, "interrupted", j.error);
      }
    });
  }
  function validate(kind, input) {
    if (!KINDS.has(kind)) fail("不支持的后台任务类型");
    if (!input || typeof input !== "object" || Array.isArray(input)) fail("任务输入必须是对象");
    if (kind === "text" && !TEXT.has(input.step)) fail("不支持的文本阶段");
    if (kind === "shot-media" && (!Array.isArray(input.shotIds) || !input.shotIds.length || !(input.mode?.image || input.mode?.video))) fail("请选择分镜及媒体阶段");
    if (kind === "asset-media" && (!ASSETS.includes(input.kind) || !Array.isArray(input.assetIds) || !input.assetIds.length)) fail("请选择素材");
    if (kind === "merge" && (!Array.isArray(input.chapterIds) || !input.chapterIds.length)) fail("请选择合成章节");
    if (kind === "pipeline" && input.automatic !== true && (!input.stages || !Object.values(input.stages).some(Boolean))) fail("请至少选择一个流水线阶段");
    if (JSON.stringify(input).length > 500000) fail("任务输入过大");
  }
  async function submit(projectId, body = {}) {
    checkOpen();
    const { id, kind } = body;
    if (typeof id !== "string" || !/^drjob_[\w-]{1,100}$/.test(id)) fail("任务 ID 无效");
    if (!dramas.get(projectId)) fail("漫剧项目不存在", "drama_not_found", 404);
    const input = cleanInput(body.input);
    validate(kind, input);
    const cloudMeta = body.cloud ? { baseUrl: body.cloud.baseUrl, model: body.cloud.model, apiFormat: body.cloud.apiFormat } : null;
    const fingerprint = digest({ projectId, kind, input, cloudMeta });
    let created = false;
    const job = await transaction((next) => {
      checkOpen();
      if (next.has(id)) {
        const existing = next.get(id);
        if (existing.fingerprint !== fingerprint) fail("任务 ID 与先前输入不一致", "drama_job_conflict", 409);
        return clone(existing);
      }
      if (kind === "pipeline" && input.automatic === true) {
        const unresolved = [...next.values()].find((j) => j.projectId === projectId && j.status !== "completed" && j.checkpoint?.media?.started && !j.checkpoint.media.patch);
        if (unresolved) fail(`原任务 ${unresolved.id} 的媒体结果尚未确认；请恢复原任务 ID 并核对原采样，不能新建任务重采样`, "drama_media_uncertain", 409);
        const pendingShot = dramas.get(projectId).shots.find((shot) => ["pending", "running", "cancelling"].includes(shot.videoTask?.status));
        if (pendingShot) fail(`镜头 ${pendingShot.id} 的原视频任务 ${pendingShot.videoTask.id} 尚未结束；请恢复原视频任务 ID，不能重新采样`, "drama_media_uncertain", 409);
      }
      if ([...next.values()].some((j) => j.projectId === projectId && ACTIVE.has(j.status))) fail("此项目已有后台任务，请等待或显式停止", "drama_job_busy", 409);
      const j = { id, projectId, kind, input, fingerprint, status: "queued", phase: "queued", message: "后台任务已保存", logs: [], progress: { completed: 0, total: 0 }, createdAt: now(), updatedAt: now(), checkpoint: { done: [], text: null, media: null }, cloudModel: cloudMeta?.model || "" };
      log(j, "queued", "后台任务已保存；刷新和离开页面不影响执行");
      next.set(id, j); created = true; return clone(j);
    });
    if (created) { if (body.cloud) credentials.set(id, clone(body.cloud)); launch(id); }
    return job;
  }
  function launch(id) {
    if (shuttingDown || workers.has(id)) return;
    const controller = new AbortController(); controllers.set(id, controller);
    const work = run(id, controller).catch((e) => logger?.error?.(`后台任务持久化异常 ${id}: ${safeText(id, e.message)}`)).finally(() => { workers.delete(id); controllers.delete(id); });
    workers.set(id, work);
  }
  async function run(id, controller) {
    const signal = controller.signal;
    const check = () => { signal.throwIfAborted(); if (!dramas.get(jobs.get(id).projectId)) fail("项目已删除", "drama_not_found", 404); };
    const progress = (event = {}) => {
      if (signal.aborted) return;
      const message = safeText(id, event.message || event.phase || "后台处理中");
      const job = jobs.get(id);
      if (job.message === message && job.phase === event.phase) return;
      void change(id, (j) => { if (!signal.aborted) log(j, event.phase || "running", message); }).catch(() => controller.abort("persist-failed"));
    };
    const project = () => dramas.get(jobs.get(id).projectId);
    const done = (key) => jobs.get(id).checkpoint.done.includes(key);
    const complete = async (key) => change(id, (j) => { check(); if (!j.checkpoint.done.includes(key)) j.checkpoint.done.push(key); j.progress.completed = j.checkpoint.done.length; j.progress.total = Math.max(j.progress.total, j.progress.completed); j.checkpoint.text = null; j.checkpoint.media = null; log(j, "saved", `已保存 ${key}`); });
    const text = async (key, input) => {
      if (done(key)) return;
      let next = jobs.get(id).checkpoint.text?.key === key ? jobs.get(id).checkpoint.text.next : { ...input };
      for (let count = 0; count < 900; count++) {
        check();
        const p = project();
        next = { ...next, incremental: true, unitCursor: p.generationCheckpoint?.cursor || "" };
        const previous = jobs.get(id).checkpoint.text;
        if (previous?.key === key && previous.cursor !== next.unitCursor) { next.restart = false; if (next.step === "write") next.resume = true; }
        await change(id, (j) => { check(); j.checkpoint.text = { key, next, cursor: next.unitCursor }; log(j, next.step, `执行 ${key}，单元 ${count + 1}`); });
        check();
        let result;
        if (next.step === "storyboard") result = await storyboard(p, next, signal, credentials.get(id), progress);
        else {
          const engine = next.engine || jobs.get(id).input.engine || p.settings.engine;
          if (engine === "cloud" && !credentials.get(id)?.apiKey) fail("云端凭据不在内存，请从配置重新授权后继续", "drama_job_credentials_required");
          result = await generateDramaUnit({ id: p.id, body: next, project: p, dramas, dramaAi, idea: next.idea ?? p.idea, style: next.style ?? p.settings.style, music: next.musicEnabled ?? p.settings.musicEnabled === true,
            generation: { engine, cloud: credentials.get(id), signal, onProgress: progress },
            persist: async (patch) => { check(); return dramas.update(p.id, patch); } });
        }
        check();
        if (!result) fail("阶段没有返回有效结果");
        if (!result.next) { await complete(key); return; }
        next = { ...result.next, engine: input.engine };
        await change(id, (j) => { check(); j.checkpoint.text = { key, next, cursor: result.project.generationCheckpoint?.cursor || "" }; log(j, "saved", `${key} 当前单元已保存，后台继续下一单元`); });
      }
      fail("后台单元超过上限，已保留全部检查点");
    };
    const media = async (key, operation) => {
      if (done(key)) return;
      check();
      const pending = jobs.get(id).checkpoint.media;
      if (pending?.key === key && pending.patch) {
        await dramas.update(project().id, (latest) => {
          if (pending.projectBefore && latest.updatedAt !== pending.projectBefore && !Object.entries(pending.patch).every(([field, value]) => JSON.stringify(latest[field]) === JSON.stringify(value))) fail("媒体保存恢复前项目已编辑，请核对产物后手动关联，不能覆盖新内容", "drama_media_conflict", 409);
          return pending.patch;
        });
        await complete(key); return;
      }
      const recovering = pending?.key === key && recoverableMedia(pending);
      if (pending?.started && !pending.patch && (!recovering || digest(pending.operation) !== digest(operation))) fail("上次媒体操作结果尚未确认，已保留子任务信息；禁止自动重采样，请先核对输出", "drama_media_uncertain", 409);
      if (recovering) await change(id, (j) => { check(); log(j, "recovering", `按原采样 ID ${pending.details.promptId} 续查 ${key}，不重新提交`); });
      else await change(id, (j) => { check(); j.checkpoint.media = { key, operation, started: false }; log(j, operation.kind, `后台执行 ${key}`); });
      const result = await serializedMedia({ job: get(project().id, id), project: project(), operation, ...(recovering ? { recovery: clone(pending.details) } : {}), signal, onProgress: progress,
        checkpoint: async (data) => { checkOpen(); return change(id, (j) => { checkOpen(); j.checkpoint.media = { ...j.checkpoint.media, started: j.checkpoint.media?.started || data.phase === "submitting" || Boolean(data.promptId), details: { ...j.checkpoint.media?.details, ...cleanInput(data) } }; }); } });
      check();
      if (!result?.patch) fail("后台媒体没有保存有效结果");
      const before = project();
      const patch = typeof result.patch === "function" ? result.patch(before) : result.patch;
      // Durable receipt precedes project commit. Crash after commit can replay this patch without sampling.
      await change(id, (j) => { check(); j.checkpoint.media = { ...j.checkpoint.media, patch, projectBefore: before.updatedAt }; });
      check(); await dramas.update(before.id, (latest) => {
        if (latest.updatedAt !== before.updatedAt) fail("媒体生成期间项目已编辑，产物保留但不覆盖编辑", "drama_media_conflict", 409);
        return patch;
      });
      await change(id, (j) => { check(); j.outputs ||= []; j.outputs.push({ key, ...cleanInput(result.result || {}), savedAt: now() }); });
      await complete(key);
    };
    const shotsMedia = async (input, prefix = "shots") => {
      for (const shotId of [...new Set(input.shotIds)]) {
        check(); let shot = project().shots.find((s) => s.id === shotId);
        if (!shot) fail("选中镜头已不存在", "drama_target_missing", 409);
        if (input.mode.image && (input.force || (!shot.imageUrl && !shot.imageStorageKey))) await media(`${prefix}:${shotId}:image`, { kind: "shot-image", shotId, imageModel: input.imageModel, force: input.force });
        shot = project().shots.find((s) => s.id === shotId);
        if (input.mode.video && (input.force || (!shot.videoUrl && !shot.videoStorageKey))) {
          if (!shot.imageUrl && !shot.imageStorageKey) fail("镜头没有首帧，先出图再出视频");
          await media(`${prefix}:${shotId}:video`, { kind: "shot-video", shotId, videoModel: input.videoModel, force: input.force });
        }
      }
    };
    const assetsMedia = async (input, prefix = "assets") => {
      for (const assetId of [...new Set(input.assetIds)]) {
        check(); const asset = project().assets[input.kind]?.find((a) => a.id === assetId);
        if (!asset) fail("选中素材已不存在", "drama_target_missing", 409);
        if (input.force || (!asset.storageKey && !asset.url)) await media(`${prefix}:${input.kind}:${assetId}`, { kind: ["audios", "musics"].includes(input.kind) ? "asset-audio" : "asset-image", assetId, assetKind: input.kind, ...(input.imageModel ? { imageModel: input.imageModel } : {}), force: input.force });
      }
    };
    const automaticPipeline = async (input) => {
      const ensure = (ready, message) => { check(); if (!ready(project())) fail(message, "drama_pipeline_incomplete", 409); };
      const inputReady = (p) => p.chapters.length > 0 && p.textGeneration?.chapters?.done !== false && p.chapters.every((c) => c.writing?.done !== false && Boolean((c.content || c.outline)?.trim()));
      const assetsReady = (p) => p.textGeneration?.assets?.done !== false && (p.textGeneration?.assets?.done === true || ASSETS.some((kind) => p.assets[kind].length));
      const costumesReady = (p) => VISUAL_ASSETS.every((kind) => p.assets[kind].every((asset) => hasMedia(asset)));
      const h3Ready = (p) => p.chapters.every((c) => {
        const shots = p.shots.filter((shot) => shot.chapterId === c.id);
        const plan = c.h3Plan.length ? c.h3Plan : shots;
        return c.h3Generation?.done !== false && plan.length > 0 && plan.every(completeH3) && shots.every(completeH3);
      });
      const storyboardReady = (p) => p.shots.length > 0 && p.shots.every((shot) => p.chapters.some((c) => c.id === shot.chapterId) && completeH3(shot)) && p.chapters.every((c) => {
        const shots = p.shots.filter((shot) => shot.chapterId === c.id);
        return shots.length > 0 && (!c.h3Plan.length || appendStoryboard(p, c).length === p.shots.length);
      });
      check();
      if (!done("pipeline:setup")) {
        const p = project();
        const idea = input.idea?.trim() || p.idea;
        const engine = input.engine || p.settings.engine;
        const createChapter = !p.chapters.length && p.textGeneration?.chapters?.done !== false;
        if (createChapter && !idea?.trim()) fail("请先填写故事想法或章节内容");
        if (idea !== p.idea || engine !== p.settings.engine || createChapter) await dramas.update(p.id, (latest) => {
          if (JSON.stringify(latest.chapters) !== JSON.stringify(p.chapters) || latest.idea !== p.idea) fail("故事输入已修改，请读取最新项目后继续", "drama_job_conflict", 409);
          return { idea, settings: { engine }, ...(createChapter ? { chapters: [{ id: "ch-1", seq: 1, title: latest.name, outline: idea, content: "", status: "outlined", shotCount: 0 }] } : {}) };
        });
        await complete("pipeline:setup");
      }
      if (project().textGeneration?.chapters?.done === false) await text("pipeline:novel", { step: "chapters", chapterCount: project().textGeneration.chapters.targetCount, engine: input.engine });
      for (const c of project().chapters) if (c.writing?.done === false) await text(`pipeline:write:${c.id}`, { step: "write", chapterId: c.id, resume: true, engine: input.engine });
      ensure(inputReady, "章节或正文尚未完整落盘，不能进入素材阶段");

      if (!assetsReady(project())) await text("pipeline:assets", { step: "assets", engine: input.engine });
      ensure((p) => inputReady(p) && assetsReady(p), "素材提取尚未完整落盘，不能生成定妆图");
      const imageModel = input.shotSettings?.imageModel || input.imageModel;
      for (const kind of VISUAL_ASSETS) await assetsMedia({ kind, assetIds: project().assets[kind].map((asset) => asset.id), imageModel }, "pipeline:costume");
      ensure((p) => inputReady(p) && assetsReady(p) && costumesReady(p), "定妆图尚未全部落盘，不能生成 H3");

      for (const c of project().chapters) {
        const shots = project().shots.filter((shot) => shot.chapterId === c.id);
        if (c.h3Plan.some((shot) => !completeH3(shot))) fail(`第${c.seq}章 H3 草案缺少六段完整提示词或首帧 positive；请先补全，不能直接出片`, "drama_pipeline_incomplete", 409);
        if ((c.h3Plan.length && c.h3Generation?.done === false) || (!c.h3Plan.length && !shots.length)) await text(`pipeline:h3:${c.id}`, { step: "h3plan", chapterId: c.id, targetShotCount: input.targetShotCount, engine: input.engine });
        // 旧镜头只编译缺失 H3，绝不重排镜头或清除其编辑、媒体。
        if (shots.some((shot) => !isCompleteH3Prompt(shot.h3Prompt))) await text(`pipeline:h3-existing:${c.id}`, { step: "h3", chapterId: c.id, engine: input.engine });
      }
      ensure((p) => inputReady(p) && assetsReady(p) && costumesReady(p) && h3Ready(p), "H3 尚未完整落盘（六段提示词及 positive 均必填），不能落地分镜");
      // 先检查全部章节的冲突，再追加缺失镜头，不覆盖已有分镜。
      for (const c of project().chapters) if (c.h3Plan.length) appendStoryboard(project(), c);
      for (const c of project().chapters) if (c.h3Plan.length && appendStoryboard(project(), c).length > project().shots.length) await text(`pipeline:storyboard:${c.id}`, { step: "storyboard", chapterId: c.id, preserveExisting: true, engine: input.engine });
      ensure((p) => h3Ready(p) && storyboardReady(p), "分镜尚未全部落盘，不能生成首帧");

      await shotsMedia({ shotIds: project().shots.map((shot) => shot.id), mode: { image: true }, imageModel }, "pipeline");
      ensure((p) => h3Ready(p) && storyboardReady(p) && p.shots.every((shot) => hasMedia(shot, "image")), "首帧尚未全部落盘，不能生成视频");
      await shotsMedia({ shotIds: project().shots.map((shot) => shot.id), mode: { video: true }, videoModel: input.shotSettings?.videoModel || input.videoModel }, "pipeline");
      ensure((p) => h3Ready(p) && storyboardReady(p) && p.shots.every((shot) => hasMedia(shot, "image") && hasMedia(shot, "video")), "视频尚未全部落盘，禁止合成部分结果");
      if (!matchingFilm(project())) {
        if (project().films.length >= 60) fail("成片已达保存上限；请先整理旧成片，自动流程不会挤掉已保存的成片", "drama_pipeline_incomplete", 409);
        await media("pipeline:merge", { kind: "merge", chapterIds: project().chapters.map((c) => c.id), fullClips: input.fullClips === true });
      }
      ensure(matchingFilm, "合成结果未完整落盘，不能标记自动流程完成");
    };
    const pipeline = async (input) => {
      if (input.automatic === true) return automaticPipeline(input);
      const stage = input.stages;
      check();
      if (!done("pipeline:setup")) {
        await dramas.update(project().id, (p) => ({ idea: input.idea?.trim() || p.idea, settings: { engine: input.engine || p.settings.engine },
          ...(!p.chapters.length && !stage.novel && (input.idea || p.idea)?.trim() ? { chapters: [{ id: "ch-1", seq: 1, title: p.name, outline: input.idea?.trim() || p.idea, content: "", status: "outlined", shotCount: 0 }] } : {}) }));
        await complete("pipeline:setup");
      }
      const hasAssets = () => ["characters", "scenes", "props"].some((k) => project().assets[k]?.length);
      if (stage.novel && (!project().chapters.length || project().textGeneration?.chapters?.done === false)) await text("pipeline:novel", { step: project().textGeneration?.chapters?.done === false ? "chapters" : "novel", chapterCount: input.chapterCount, engine: input.engine });
      if (stage.write) for (const c of project().chapters) if (c.outline && (!c.content || c.writing?.done === false)) await text(`pipeline:write:${c.id}`, { step: "write", chapterId: c.id, targetWords: input.targetWords, engine: input.engine });
      if (stage.assets && (!hasAssets() || project().textGeneration?.assets?.done === false)) await text("pipeline:assets", { step: "assets", engine: input.engine });
      if (project().textGeneration?.assets?.done === false && (stage.h3 || stage.shotImage)) fail("素材提取尚未完成，请继续素材阶段");
      if (stage.shotImage) for (const kind of ["characters", "scenes", "props"]) await assetsMedia({ kind, assetIds: project().assets[kind].map((a) => a.id), imageModel: input.shotSettings?.imageModel }, "pipeline:costume");
      if (stage.h3) {
        if (!project().chapters.length || !hasAssets()) fail("生成 H3 需要章节与素材");
        for (const c of project().chapters) if (c.h3Generation?.done === false || (!c.h3Plan?.length && !project().shots.some((s) => s.chapterId === c.id))) await text(`pipeline:h3:${c.id}`, { step: "h3plan", chapterId: c.id, targetShotCount: input.targetShotCount, engine: input.engine });
      }
      if (stage.storyboard) for (const c of project().chapters) if (!project().shots.some((s) => s.chapterId === c.id)) await text(`pipeline:storyboard:${c.id}`, { step: "storyboard", chapterId: c.id, engine: input.engine });
      if ((stage.shotImage || stage.shotVideo || stage.film) && !project().shots.length) fail("没有可生产的分镜");
      if (stage.shotImage) await shotsMedia({ shotIds: project().shots.map((s) => s.id), mode: { image: true }, imageModel: input.shotSettings?.imageModel }, "pipeline");
      if (stage.shotVideo) await shotsMedia({ shotIds: project().shots.map((s) => s.id), mode: { video: true }, videoModel: input.shotSettings?.videoModel }, "pipeline");
      if (stage.film) {
        if (project().shots.some((s) => !s.videoUrl && !s.videoStorageKey)) fail("视频未全部完成，禁止合成部分结果后误报完成");
        await media("pipeline:merge", { kind: "merge", chapterIds: project().chapters.map((c) => c.id), fullClips: input.fullClips === true });
      }
    };
    try {
      check(); await change(id, (j) => { check(); j.status = "running"; j.error = ""; log(j, "running", "后台开始执行"); });
      const { kind, input } = jobs.get(id);
      const recovery = jobs.get(id).checkpoint.media;
      // 先处理未提交到项目的原媒体，避免前置阶段或已有URL的跳过逻辑清掉恢复检查点。
      if (recovery?.started && recovery.operation) await media(recovery.key, recovery.operation);
      if (kind === "text") await text("text", input);
      else if (kind === "shot-media") await shotsMedia(input);
      else if (kind === "asset-media") await assetsMedia(input);
      else if (kind === "merge") await media("merge", { ...input, kind: "merge" });
      else await pipeline(input);
      check(); await change(id, (j) => { check(); j.status = "completed"; j.completedAt = now(); log(j, "completed", "后台任务完成，结果已保存"); });
    } catch (error) {
      if (shuttingDown) return;
      await change(id, (j) => {
        if (shuttingDown) return;
        const stopped = signal.aborted && signal.reason === "user-stop" && error.code !== "generation_cancel_failed";
        j.status = stopped ? "cancelled" : signal.aborted ? "interrupted" : "failed";
        j.error = safeText(id, stopped ? "用户已显式停止，已完成结果保留" : error.message || error);
        j.completedAt = now(); log(j, j.status, j.error);
      });
    }
  }
  async function storyboard(project, body, signal, cloud, onProgress) {
    const target = body.chapterId ? project.chapters.find((c) => c.id === body.chapterId) : project.chapters.find((c) => !project.shots.some((s) => s.chapterId === c.id));
    if (!target) fail("没有待生成分镜的章节");
    if (target.h3Generation?.done === false) fail("H3 草案未完成");
    if (body.legacy === true) {
      const board = await dramaAi.storyboard({ chapter: target, context: dramas.chapterContext(project.id, target.id), style: project.settings.style, maxShotSeconds: body.maxShotSeconds || project.settings.maxShotSeconds, targetShotCount: body.targetShotCount, musicEnabled: project.settings.musicEnabled, engine: body.engine || project.settings.engine, cloud, signal, onProgress });
      signal.throwIfAborted();
      const updated = await dramas.update(project.id, (latest) => {
        if (JSON.stringify(latest.shots) !== JSON.stringify(project.shots)) fail("旧分镜生成期间内容已修改", "drama_job_conflict", 409);
        const others = latest.shots.filter((s) => s.chapterId !== target.id);
        const previous = body.append ? latest.shots.filter((s) => s.chapterId === target.id) : [];
        const start = Math.max(0, ...previous.map((s) => s.seq));
        const assets = { ...latest.assets };
        for (const kind of ["characters", "scenes", "props"]) assets[kind] = [...assets[kind], ...(board[kind] || []).filter((a) => !assets[kind].some((old) => old.id === a.id || old.name === a.name))];
        return { assets, shots: [...others, ...previous, ...board.shots.map((s, i) => ({ ...s, chapterId: target.id, seq: start + i + 1 }))], chapters: latest.chapters.map((c) => c.id === target.id ? { ...c, status: "storyboarded" } : c) };
      });
      return { project: updated };
    }
    if (!target.h3Plan?.length || target.h3Plan.some((s) => !isCompleteH3Prompt(s.h3Prompt) || !s.positive?.trim())) fail("请先生成完整 H3 草案");
    signal.throwIfAborted();
    const updated = await dramas.update(project.id, (latest) => {
      const current = latest.chapters.find((c) => c.id === target.id);
      if (JSON.stringify(current?.h3Plan) !== JSON.stringify(target.h3Plan)) fail("草案已被修改", "drama_job_conflict", 409);
      if (body.preserveExisting === true) {
        if (current.h3Generation?.done === false) fail("H3 草案未完成");
        return { shots: appendStoryboard(latest, current), chapters: latest.chapters.map((c) => c.id === target.id ? { ...c, status: "storyboarded" } : c), pipeline: { stage: "分镜已就绪", note: "由 H3 草案补齐缺失分镜，保留已有镜头与媒体", updatedAt: now() } };
      }
      const others = latest.shots.filter((s) => s.chapterId !== target.id), used = new Set(others.map((s) => s.id));
      const converted = target.h3Plan.map((draft, index) => {
        const baseId = `${target.id}-h3-${index + 1}`.slice(0, 58); let id = baseId;
        for (let suffix = 1; used.has(id); suffix++) id = `${baseId}-${suffix}`;
        used.add(id);
        const old = latest.shots.find((s) => s.chapterId === target.id && s.id === id);
        const same = old && ["positive", "duration", "refs", "h3Prompt"].every((k) => JSON.stringify(old[k]) === JSON.stringify(draft[k]));
        return { ...draft, id, seq: index + 1, chapterId: target.id, ...(same ? { imageStorageKey: old.imageStorageKey, imageUrl: old.imageUrl, videoStorageKey: old.videoStorageKey, videoUrl: old.videoUrl, videoTask: old.videoTask, status: old.status } : { imageStorageKey: "", imageUrl: "", videoStorageKey: "", videoUrl: "", status: "idle" }) };
      });
      return { shots: [...others, ...converted], chapters: latest.chapters.map((c) => c.id === target.id ? { ...c, status: "storyboarded" } : c), pipeline: { stage: "分镜已就绪", note: "由 H3 草案落地，无额外模型调用", updatedAt: now() } };
    });
    return { project: updated };
  }
  async function cancel(projectId, id) {
    const j = get(projectId, id); if (!j) fail("任务不存在", "drama_job_not_found", 404);
    if (!ACTIVE.has(j.status)) return j;
    const latest = await change(id, (job) => {
      if (!shuttingDown && ACTIVE.has(job.status) && job.status !== "cancelling") { job.status = "cancelling"; log(job, "cancelling", "已保存显式停止意图"); }
    });
    if (latest.status === "cancelling") controllers.get(id)?.abort("user-stop");
    return get(projectId, id);
  }
  async function resume(projectId, id, { cloud } = {}) {
    checkOpen();
    let queued = false;
    await transaction((next) => {
      checkOpen();
      const job = next.get(id); if (job?.projectId !== projectId) fail("任务不存在", "drama_job_not_found", 404);
      if (ACTIVE.has(job.status) || job.status === "completed") return;
      if (workers.has(id)) fail("上次任务尚未完全退出", "drama_job_busy", 409);
      const pending = job.checkpoint.media;
      if (pending?.started && !pending.patch && !recoverableMedia(pending)) fail("上次媒体执行结果未确认，不能自动重采样；请核对子任务或输出后再继续", "drama_media_uncertain", 409);
      if ([...next.values()].some((j) => j.id !== id && j.projectId === projectId && ACTIVE.has(j.status))) fail("项目已有其他后台任务", "drama_job_busy", 409);
      job.status = "queued"; job.updatedAt = now(); log(job, "queued", "显式继续，已完成单元跳过");
      queued = true;
    });
    if (queued) { if (cloud) credentials.set(id, clone(cloud)); launch(id); }
    return get(projectId, id);
  }
  function shutdown() {
    if (shutdownWork) return shutdownWork;
    shuttingDown = true;
    for (const controller of controllers.values()) controller.abort("gateway-shutdown");
    // 只等待持久化，忽略取消信号的执行器不能阻塞关闭。
    shutdownWork = transaction((next) => {
      for (const job of next.values()) if (ACTIVE.has(job.status)) {
        job.status = "interrupted"; job.updatedAt = now();
        job.error = "网关关闭，保留检查点；在途媒体结果需核对后显式继续";
        log(job, "interrupted", job.error);
      }
    });
    return shutdownWork;
  }
  return { load, submit, list, get, active, cancel, resume, shutdown, busy: () => [...jobs.values()].some((j) => ACTIVE.has(j.status)), wait: async (id) => { await workers.get(id); return clone(jobs.get(id)); } };
}
