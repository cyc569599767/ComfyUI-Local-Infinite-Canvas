import fs from "node:fs/promises";
import path from "node:path";
import { nowIso, writeJsonAtomic } from "./util.js";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const error = (message, status = 400) => Object.assign(new Error(message), { status });

/** 整批调度在网关内执行；页面断开不参与取消，子任务复用现有视频队列。 */
export async function createDigitalHumanJobs({ dataDir, tasks, submitVideo, cancelVideo, logger, intervalMs = 500 }) {
  const root = path.join(dataDir, "digital-human-jobs");
  await fs.mkdir(root, { recursive: true });
  const jobs = new Map(), running = new Map(), writes = new Map();
  let closed = false;
  const persist = (job) => {
    const payload = structuredClone(job);
    const work = (writes.get(job.id) || Promise.resolve()).catch(() => {}).then(() => writeJsonAtomic(path.join(root, job.id, "job.json"), payload));
    writes.set(job.id, work);
    return work;
  };
  const snapshot = (job) => ({ ...job, segments: job.segments.map((segment) => {
    const child = tasks.get(segment.taskId);
    return { ...segment, status: child?.status || segment.status, error: child?.error || segment.error || null };
  }) });
  // 重启不自动重新提交不确定子任务；已有 task ID 仍可查看并由视频恢复入口处理。
  for (const name of await fs.readdir(root)) {
    if (!/^dh_[a-zA-Z0-9_-]{1,100}$/.test(name)) continue;
    try {
      const job = JSON.parse(await fs.readFile(path.join(root, name, "job.json"), "utf8"));
      if (job.id !== name || !Array.isArray(job.segments)) continue;
      if (!TERMINAL.has(job.status)) {
        job.status = "failed"; job.error = "网关在批次结束前重启；保留原任务 ID，未重新提交。";
        job.segments = snapshot(job).segments.map((s) => !tasks.get(s.taskId) ? { ...s, status: "failed", error: job.error } : s);
        await persist(job);
      }
      jobs.set(name, job);
    } catch (cause) { logger?.warn?.(`数字人批次读取失败 ${name}: ${cause.message}`); }
  }
  function validate(input) {
    if (!/^dh_[a-zA-Z0-9_-]{1,100}$/.test(input?.id || "")) throw error("数字人批次 ID 无效");
    if (!Array.isArray(input.segments) || !input.segments.length || input.segments.length > 600) throw error("分镜数量应为 1–600");
    const ids = new Set();
    for (const s of input.segments) {
      if (!s || typeof s.id !== "string" || !s.id || s.id.length > 200 || ids.has(s.id) || typeof s.prompt !== "string" || !s.prompt.trim() || s.prompt.length > 6000 || !Number.isInteger(s.seconds) || s.seconds < 2 || s.seconds > 15) throw error("数字人分镜参数无效");
      ids.add(s.id);
    }
    if (!/^\d+x\d+$/.test(input.size || "") || ![480, 720, 1080].includes(input.resolution) || !/^\d+:\d+$/.test(input.ratio || "")) throw error("数字人画幅参数无效");
  }
  async function drive(job, files, request) {
    try {
      job.status = "running"; await persist(job);
      for (const segment of job.segments) {
        if (closed) return;
        if (job.cancelRequested) {
          segment.status = "cancelled";
          continue;
        }
        let child = tasks.get(segment.taskId);
        if (!child) {
          // submitted 在执行前落盘；崩溃/断连后绝不由页面重发。
          segment.status = "submitting"; await persist(job);
          if (closed) return;
          if (job.cancelRequested) { segment.status = "cancelled"; continue; }
          try { await submitVideo(segment, job, files, request); }
          catch (cause) {
            child = tasks.get(segment.taskId);
            if (!child || !["queued", "running", "cancelling"].includes(child.status)) {
              segment.status = "failed"; segment.error = cause.message;
            }
          }
        }
        child = tasks.get(segment.taskId);
        while (child && !TERMINAL.has(child.status)) {
          if (closed) return;
          if (job.cancelRequested) {
            try { await cancelVideo(segment.taskId); job.error = null; }
            catch (cause) { job.error = `停止未确认：${cause.message}`; await persist(job); }
          }
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
          child = tasks.get(segment.taskId);
        }
        if (child) { segment.status = child.status; segment.error = child.error || null; }
        else if (segment.status !== "failed") { segment.status = "failed"; segment.error = "后台未受理分镜任务；未重新提交"; }
        await persist(job);
      }
      job.status = job.cancelRequested ? "cancelled" : job.segments.some((s) => s.status === "failed") ? "failed" : "completed";
      job.error = job.cancelRequested ? "任务已停止" : job.segments.find((s) => s.error)?.error || null;
      job.completedAt = nowIso(); await persist(job);
    } catch (cause) {
      job.status = "failed"; job.error = cause.message;
      await persist(job).catch(() => {});
      logger?.warn?.(`数字人批次 ${job.id}: ${cause.message}`);
    }
  }
  return {
    get(id) { const job = jobs.get(id); return job ? snapshot(job) : null; },
    async create(input, files, request) {
      validate(input);
      if (closed) throw error("网关正在关闭", 503);
      const existing = jobs.get(input.id);
      if (existing) { await (writes.get(input.id) || Promise.resolve()); return snapshot(existing); }
      if (files.length !== 2 || files.filter((f) => f.fieldname === "image" && f.mimetype.startsWith("image/")).length !== 1 || files.filter((f) => f.fieldname === "audio" && f.mimetype.startsWith("audio/")).length !== 1 || files.some((f) => !f.buffer?.length)) throw error("需要一张人物图和一段音频");
      const job = { id: input.id, status: "queued", createdAt: nowIso(), size: input.size, ratio: input.ratio, resolution: input.resolution, cancelRequested: false,
        segments: input.segments.map((s, i) => ({ id: s.id, prompt: s.prompt, seconds: s.seconds, taskId: `video_${input.id}_${i}`, status: "pending" })) };
      jobs.set(job.id, job);
      // 输入素材已经完整接收；文件与整批清单持久化成功才接受任务。
      const accepted = (async () => {
        await fs.mkdir(path.join(root, job.id), { recursive: true });
        for (const f of files) await fs.writeFile(path.join(root, job.id, `${f.fieldname}.bin`), f.buffer, { flag: "wx" });
        await writeJsonAtomic(path.join(root, job.id, "job.json"), job);
      })();
      writes.set(job.id, accepted);
      try { await accepted; }
      catch (cause) { job.status = "failed"; job.error = `任务持久化失败：${cause.message}`; throw cause; }
      const work = drive(job, files, request).finally(() => running.delete(job.id));
      running.set(job.id, work);
      return snapshot(job);
    },
    async cancel(id) {
      const job = jobs.get(id);
      if (!job) throw error("数字人批次不存在", 404);
      if (TERMINAL.has(job.status)) return snapshot(job);
      job.cancelRequested = true; await persist(job);
      for (const s of job.segments) {
        const child = tasks.get(s.taskId);
        if (child && !TERMINAL.has(child.status)) await cancelVideo(s.taskId);
      }
      return snapshot(job);
    },
    async close() { closed = true; await Promise.allSettled([...running.values()]); await Promise.allSettled([...writes.values()]); },
  };
}
