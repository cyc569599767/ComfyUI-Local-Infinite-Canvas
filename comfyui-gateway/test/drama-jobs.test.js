import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDramaStore } from "../src/drama-projects.js";
import { createDramaJobManager } from "../src/drama-jobs.js";
const H3 = Object.fromEntries(["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"].map((k) => [k, k === "non_diegetic_music" ? "N/A" : "content"]));
async function fixture(t, overrides = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "drama-bg-test-"));
  const dramas = createDramaStore({ dataDir }); await dramas.load();
  const project = await dramas.create({ name: "后台测试", idea: "同场景对话", settings: { engine: "cloud" } });
  const calls = [], operations = [], modelCalls = [];
  const media = async ({ project: p, operation, signal, checkpoint }) => {
    signal.throwIfAborted(); calls.push(operation.kind); operations.push(structuredClone(operation)); await checkpoint({ promptId: "real-child-id" });
    if (operation.kind === "merge") return { patch: (x) => ({ films: [{ id: `film-test-${x.films.length + 1}`, title: "成片", chapterIds: operation.chapterIds, shotCount: x.shots.filter((shot) => operation.chapterIds.includes(shot.chapterId)).length, duration: 5, url: "/files/film.mp4" }, ...x.films] }) };
    if (operation.shotId) return { patch: (x) => ({ shots: x.shots.map((s) => s.id === operation.shotId ? { ...s, [operation.kind === "shot-image" ? "imageUrl" : "videoUrl"]: "/files/generated.mp4" } : s) }) };
    return { patch: (x) => ({ assets: { ...x.assets, [operation.assetKind]: x.assets[operation.assetKind].map((a) => a.id === operation.assetId ? { ...a, url: "/files/generated.png" } : a) } }) };
  };
  const dramaAi = {
    novelSetup: async () => ({ synopsis: "设定" }),
    chapterOutline: async ({ seq }) => ({ title: `章${seq}`, outline: "章纲", seq }),
    chapterPart: async ({ partIndex }) => `第${partIndex + 1}段正文`,
    assetUnit: async ({ assets }) => assets.characters.length ? { done: true } : { kind: "characters", item: { id: "char1", name: "人物", prompt: "人物图" }, done: false },
    h3PlanUnit: async () => ({ shots: [{ title: "镜头", positive: "画面", duration: 5, refs: { characters: ["char1"], scene: "", props: [] }, h3Prompt: H3 }], done: true }),
    ...overrides.dramaAi,
  };
  for (const [name, fn] of Object.entries(dramaAi)) dramaAi[name] = async (args) => { modelCalls.push(name); return fn(args); };
  const manager = createDramaJobManager({ dataDir, dramas, dramaAi, executeMedia: overrides.executeMedia || media }); await manager.load();
  return { dataDir, dramas, project, manager, calls, operations, modelCalls, dramaAi, media };
}
const cloud = { baseUrl: "http://localhost/v1", model: "test", apiKey: "SECRET_NEVER_STORE_123" };

test("后台连续生成章节正文，保存确认后推进，API响应和持久文件不含密钥", async (t) => {
  const f = await fixture(t);
  await f.manager.submit(f.project.id, { id: "drjob_setup", kind: "text", input: { step: "novel", chapterCount: 2, engine: "cloud" }, cloud });
  const result = await f.manager.wait("drjob_setup");
  assert.equal(result.status, "completed"); assert.equal(f.dramas.get(f.project.id).chapters.length, 2);
  await f.manager.submit(f.project.id, { id: "drjob_write", kind: "text", input: { step: "write", chapterId: "ch-1", targetWords: 800, engine: "cloud" }, cloud });
  assert.equal((await f.manager.wait("drjob_write")).status, "completed");
  const chapter = f.dramas.get(f.project.id).chapters[0]; assert.equal(chapter.writing.done, true); assert.match(chapter.content, /第1段正文\n\n第2段正文/);
  assert.ok(!(await fs.readFile(path.join(f.dataDir, "drama-jobs.json"), "utf8")).includes(cloud.apiKey));
});

test("重复ID幂等、改变输入冲突、同项目并发拒绝", async (t) => {
  let release, entered;
  const waitEntered = new Promise((r) => { entered = r; });
  const gate = new Promise((r) => { release = r; });
  const f = await fixture(t, { dramaAi: { novelSetup: async () => { entered(); await gate; return { synopsis: "设定" }; } } });
  const body = { id: "drjob_a", kind: "text", input: { step: "novel", chapterCount: 1, engine: "cloud" }, cloud };
  await f.manager.submit(f.project.id, body); await waitEntered;
  assert.equal((await f.manager.submit(f.project.id, body)).id, "drjob_a");
  await assert.rejects(f.manager.submit(f.project.id, { ...body, input: { ...body.input, chapterCount: 2 } }), /不一致/);
  await assert.rejects(f.manager.submit(f.project.id, { ...body, id: "drjob_b" }), /已有后台任务/);
  release(); assert.equal((await f.manager.wait("drjob_a")).status, "completed");
});

test("显式停止取消推理，不保存未完成单元，已完成结果保留", async (t) => {
  let entered;
  const ready = new Promise((r) => { entered = r; });
  const f = await fixture(t, { dramaAi: { novelSetup: async ({ signal }) => { entered(); await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })); } } });
  await f.manager.submit(f.project.id, { id: "drjob_stop", kind: "text", input: { step: "novel", engine: "cloud" }, cloud }); await ready;
  await f.manager.cancel(f.project.id, "drjob_stop");
  assert.equal((await f.manager.wait("drjob_stop")).status, "cancelled"); assert.equal(f.dramas.get(f.project.id).synopsis, "");
});

test("完整流水线在后台跑至合成，无页面参与；草案落地零额外模型", async (t) => {
  const f = await fixture(t);
  await f.manager.submit(f.project.id, { id: "drjob_pipeline", kind: "pipeline", input: { idea: "故事", engine: "cloud", stages: { assets: true, h3: true, storyboard: true, shotImage: true, shotVideo: true, film: true }, shotSettings: {}, targetShotCount: 1 }, cloud });
  const job = await f.manager.wait("drjob_pipeline"); assert.equal(job.status, "completed", job.error);
  assert.deepEqual(f.calls, ["asset-image", "shot-image", "shot-video", "merge"]);
  const p = f.dramas.get(f.project.id); assert.equal(p.films.length, 1); assert.equal(p.shots.length, 1); assert.equal(p.chapters[0].h3Generation.done, true);
  assert.ok(job.logs.length > 8);
  const loaded = createDramaJobManager({ dataDir: f.dataDir, dramas: f.dramas, dramaAi: f.dramaAi, executeMedia: f.media }); await loaded.load();
  assert.equal(loaded.get(p.id, job.id).status, "completed"); assert.equal(loaded.get(p.id, job.id).logs.length, job.logs.length);
});

test("后台 H3 空增量确认完成并保存检查点，重载后不再调用模型", async (t) => {
  let modelCalls = 0;
  const f = await fixture(t, { dramaAi: { h3PlanUnit: async () => { modelCalls++; return { shots: [], done: true }; } } });
  const shot = {
    id: "draft-finished", chapterId: "c1", title: "归还信件", positive: "人物在书店柜台放下信件", duration: 6,
    dialogue: "信件还给你。", speakerId: "S1", speakingCharacterId: "char1",
    refs: { characters: ["char1"], scene: "scene1", props: [] },
    continuity: { openingState: "人物在柜台左侧手持信件", closingState: "人物放下信件后双手收回，仍在柜台左侧", screenDirection: "人物在左向右看，机位保持在柜台南侧" },
    h3Prompt: { ...H3, subject_definitions: "<Subject 1> 人物", detailed_description: "[Shot 1] <Subject 1> (S1) says, <d>[Chinese]信件还给你。</d>" },
    imageStorageKey: "image:draft-kept", videoStorageKey: "video:draft-kept",
  };
  const before = await f.dramas.update(f.project.id, {
    chapters: [{ id: "c1", seq: 1, title: "归还", outline: "人物归还信件", content: "人物说道：“信件还给你。”他放下信件后收回双手。", h3Plan: [shot], h3Generation: { done: false, targetShotCount: 8 } }],
    assets: { characters: [{ id: "char1", name: "人物", prompt: "蓝色工作服", storageKey: "image:character-kept" }], scenes: [{ id: "scene1", name: "书店", prompt: "书店柜台", storageKey: "image:scene-kept" }] },
    shots: [{ ...shot, id: "shot-existing", status: "done", imageStorageKey: "image:shot-kept", videoStorageKey: "video:shot-kept" }],
    generationCheckpoint: { cursor: "before-h3-finish" },
  });
  const body = { id: "drjob_h3_empty_finish", kind: "text", input: { step: "h3plan", chapterId: "c1", engine: "cloud" }, cloud };
  await f.manager.submit(f.project.id, body);
  const job = await f.manager.wait(body.id);
  assert.equal(job.status, "completed", job.error);
  assert.equal(modelCalls, 1, "空完成确认不继续请求静止尾镜");
  assert.deepEqual(job.checkpoint.done, ["text"]);
  assert.equal(job.checkpoint.text, null);
  assert.equal(job.progress.completed, 1);
  const after = f.dramas.get(f.project.id);
  assert.deepEqual(after.chapters, [{ ...before.chapters[0], h3Generation: { done: true, targetShotCount: 8 } }], "未达到目标镜数也可确认已覆盖的剧情，且不修改原镜头或正文");
  assert.deepEqual(after.shots, before.shots);
  assert.deepEqual(after.assets, before.assets);
  assert.ok(after.generationCheckpoint.cursor);
  assert.notEqual(after.generationCheckpoint.cursor, before.generationCheckpoint.cursor);
  const diskProject = JSON.parse(await fs.readFile(path.join(f.dataDir, "drama-projects.json"), "utf8")).projects.find((project) => project.id === f.project.id);
  assert.deepEqual(diskProject, after);
  const diskJob = JSON.parse(await fs.readFile(path.join(f.dataDir, "drama-jobs.json"), "utf8")).jobs.find((item) => item.id === job.id);
  assert.equal(diskJob.status, "completed");
  assert.deepEqual(diskJob.checkpoint, job.checkpoint);

  const dramas = createDramaStore({ dataDir: f.dataDir });
  await dramas.load();
  const loaded = createDramaJobManager({ dataDir: f.dataDir, dramas, dramaAi: f.dramaAi, executeMedia: f.media });
  await loaded.load();
  const reloaded = dramas.get(f.project.id);
  // load 会重新归一化项目时间戳，业务内容与生成检查点必须完全保留。
  assert.deepEqual(reloaded, { ...after, updatedAt: reloaded.updatedAt });
  assert.ok(Date.parse(reloaded.updatedAt) >= Date.parse(after.updatedAt));
  assert.deepEqual(loaded.get(f.project.id, job.id).checkpoint, job.checkpoint);
  assert.equal((await loaded.submit(f.project.id, body)).status, "completed", "同任务重放保留终态");
  await loaded.submit(f.project.id, { ...body, id: "drjob_h3_empty_finish_again" });
  const again = await loaded.wait("drjob_h3_empty_finish_again");
  assert.equal(again.status, "completed", again.error);
  assert.deepEqual(again.checkpoint.done, ["text"]);
  assert.equal(modelCalls, 1, "从磁盘恢复后新任务也不重调模型");
  assert.deepEqual(dramas.get(f.project.id), reloaded);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.dataDir, "drama-projects.json"), "utf8")).projects.find((project) => project.id === f.project.id), after);
  assert.deepEqual(f.calls, [], "完成确认不触发媒体生成");
});

test("后台拒绝无效 H3 空增量并保留原项目及可恢复检查点", async (t) => {
  const shot = { id: "draft-1", title: "归还信件", positive: "人物在柜台放下信件", duration: 6, dialogue: "", h3Prompt: H3 };
  for (const scenario of [
    { name: "初始空计划不能直接完成", shots: [], done: true },
    { name: "达到目标镜数也拒绝 done=false 空数组", shots: [shot], done: false },
    { name: "已有草案不完整不能空完成", shots: [{ ...shot, h3Prompt: { ...H3, summary: "" } }], done: true },
  ]) {
    await t.test(scenario.name, async (subtest) => {
      let modelCalls = 0;
      const f = await fixture(subtest, { dramaAi: { h3PlanUnit: async () => { modelCalls++; return { shots: [], done: scenario.done }; } } });
      const before = await f.dramas.update(f.project.id, {
        chapters: [{ id: "c1", seq: 1, content: "人物归还信件后离开书店。", h3Plan: scenario.shots, h3Generation: { done: false, targetShotCount: 1 } }],
        assets: { scenes: [{ id: "scene1", name: "书店", prompt: "书店柜台", storageKey: "image:scene-kept" }] },
        shots: [{ ...shot, id: "shot-kept", chapterId: "c1", imageStorageKey: "image:shot-kept", videoStorageKey: "video:shot-kept" }],
        generationCheckpoint: { cursor: "before-h3-rejection" },
      });
      const file = path.join(f.dataDir, "drama-projects.json");
      const beforeDisk = await fs.readFile(file, "utf8");
      const input = { step: "h3plan", chapterId: "c1", engine: "cloud" };
      await f.manager.submit(f.project.id, { id: "drjob_h3_empty_rejected", kind: "text", input, cloud });
      const job = await f.manager.wait("drjob_h3_empty_rejected");
      assert.equal(job.status, "failed");
      assert.ok(job.error);
      assert.equal(modelCalls, 1, "不能根据目标镜头数量自行标记完成或循环请求无效空单元");
      assert.deepEqual(job.checkpoint.done, []);
      assert.equal(job.progress.completed, 0);
      assert.deepEqual(job.checkpoint.text, { key: "text", next: { ...input, incremental: true, unitCursor: before.generationCheckpoint.cursor }, cursor: before.generationCheckpoint.cursor });
      assert.deepEqual(f.dramas.get(f.project.id), before);
      assert.equal(await fs.readFile(file, "utf8"), beforeDisk, "拒绝空单元不写入完成标记或新项目检查点");
      const diskJob = JSON.parse(await fs.readFile(path.join(f.dataDir, "drama-jobs.json"), "utf8")).jobs.find((item) => item.id === job.id);
      assert.equal(diskJob.status, "failed");
      assert.deepEqual(diskJob.checkpoint, job.checkpoint);
      assert.deepEqual(f.calls, []);
    });
  }
});

test("失败错误脱敏、日志超过200不截断，恢复不重做已保存单元", async (t) => {
  const f = await fixture(t, { dramaAi: { novelSetup: async ({ onProgress }) => { for (let i = 0; i < 220; i++) onProgress({ phase: "waiting", message: `进度${i}` }); throw new Error(`provider ${cloud.apiKey}`); } } });
  await f.manager.submit(f.project.id, { id: "drjob_logs", kind: "text", input: { step: "novel", engine: "cloud" }, cloud });
  const j = await f.manager.wait("drjob_logs"); assert.equal(j.status, "failed"); assert.ok(j.logs.length > 220); assert.ok(!JSON.stringify(j).includes(cloud.apiKey));
});

test("重启状态为interrupted，未确认媒体禁止重采样", async (t) => {
  const f = await fixture(t);
  const raw = { version: 1, jobs: [{ id: "drjob_crash", projectId: f.project.id, kind: "shot-media", input: {}, status: "running", logs: [], progress: { completed: 0, total: 1 }, checkpoint: { done: [], media: { key: "s1", started: true, details: { promptId: "in-flight" } } }, createdAt: new Date().toISOString() }] };
  await fs.writeFile(path.join(f.dataDir, "drama-jobs.json"), JSON.stringify(raw));
  await f.manager.load();
  assert.equal(f.manager.get(f.project.id, "drjob_crash").status, "interrupted");
  await assert.rejects(f.manager.resume(f.project.id, "drjob_crash"), /不能自动重采样/);
  assert.equal(f.calls.length, 0);
});

test("新媒体检查点跨重启合并快照，只恢复原prompt且不重新采样", async (t) => {
  let samples = 0, recovered = 0, ready;
  const entered = new Promise((resolve) => { ready = resolve; });
  const executor = async ({ project, operation, recovery, signal, checkpoint }) => {
    if (!recovery) {
      samples++;
      await checkpoint({ recoveryVersion: 1, operationId: "op-original", model: "fixed-model", target: { prompt: "原提示词" }, phase: "ready" });
      await checkpoint({ phase: "submitting" });
      await checkpoint({ promptId: "original-comfy-id", phase: "submitted" });
      ready();
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("observer stopped")), { once: true }));
    }
    recovered++;
    assert.equal(recovery.promptId, "original-comfy-id");
    assert.equal(recovery.model, "fixed-model");
    assert.deepEqual(recovery.target, { prompt: "原提示词" });
    return { patch: { assets: { ...project.assets, characters: project.assets.characters.map((a) => a.id === operation.assetId ? { ...a, url: "/files/original.png" } : a) } }, result: { promptId: recovery.promptId, url: "/files/original.png" } };
  };
  const f = await fixture(t, { executeMedia: executor });
  await f.dramas.update(f.project.id, { assets: { characters: [{ id: "a", name: "人物", prompt: "原提示词" }] } });
  const body = { id: "drjob_recover_known", kind: "asset-media", input: { kind: "characters", assetIds: ["a"] } };
  await f.manager.submit(f.project.id, body); await entered;
  await f.manager.shutdown(); await f.manager.wait(body.id);
  const restarted = createDramaJobManager({ dataDir: f.dataDir, dramas: f.dramas, dramaAi: f.dramaAi, executeMedia: executor });
  await restarted.load();
  assert.equal(restarted.get(f.project.id, body.id).status, "interrupted");
  await Promise.all([restarted.resume(f.project.id, body.id), restarted.resume(f.project.id, body.id)]);
  const result = await restarted.wait(body.id);
  assert.equal(result.status, "completed", result.error);
  assert.equal(samples, 1); assert.equal(recovered, 1);
  assert.equal(result.outputs[0].promptId, "original-comfy-id");
  assert.deepEqual(result.checkpoint.done, ["assets:characters:a"]);
  assert.equal(f.dramas.get(f.project.id).assets.characters[0].url, "/files/original.png");
});

test("恢复缺历史失败后仍保留原prompt，不退回新采样", async (t) => {
  const f = await fixture(t);
  const operation = { kind: "asset-image", assetId: "a", assetKind: "characters" };
  await f.dramas.update(f.project.id, { assets: { characters: [{ id: "a", name: "人物", prompt: "图" }] } });
  const job = { id: "drjob_missing_history", projectId: f.project.id, kind: "asset-media", input: { kind: "characters", assetIds: ["a"] }, status: "running", logs: [], progress: { completed: 0, total: 1 }, checkpoint: { done: [], media: { key: "assets:characters:a", operation, started: true, details: { recoveryVersion: 1, promptId: "missing-original" } } }, createdAt: new Date().toISOString() };
  await fs.writeFile(path.join(f.dataDir, "drama-jobs.json"), JSON.stringify({ version: 1, jobs: [job] }));
  let recoveries = 0;
  const manager = createDramaJobManager({ dataDir: f.dataDir, dramas: f.dramas, dramaAi: f.dramaAi, executeMedia: async ({ recovery }) => {
    assert.equal(recovery?.promptId, "missing-original"); recoveries++; throw new Error("原采样历史不存在；不重采样");
  } });
  await manager.load();
  for (let i = 0; i < 2; i++) {
    await manager.resume(f.project.id, job.id);
    const result = await manager.wait(job.id);
    assert.equal(result.status, "failed");
    assert.equal(result.checkpoint.media.details.promptId, "missing-original");
  }
  assert.equal(recoveries, 2); assert.equal(f.dramas.get(f.project.id).assets.characters[0].url, "");
});

test("重启只中断活动状态，保留终态与显式停止日志", async (t) => {
  const f = await fixture(t);
  const states = ["queued", "running", "cancelling", "completed", "failed", "cancelled", "interrupted"];
  await fs.writeFile(path.join(f.dataDir, "drama-jobs.json"), JSON.stringify({ version: 1, jobs: states.map((status) => ({
    id: `drjob_restart_${status}`, projectId: f.project.id, kind: "merge", input: { chapterIds: ["c1"] }, status,
    logs: [{ seq: 1, phase: status, message: status }], checkpoint: { done: [], media: null }, createdAt: new Date().toISOString(),
  })) }));
  await f.manager.load();
  for (const status of states) {
    const job = f.manager.get(f.project.id, `drjob_restart_${status}`);
    assert.equal(job.status, ["queued", "running", "cancelling"].includes(status) ? "interrupted" : status);
    assert.equal(job.logs[0].phase, status);
  }
  assert.equal(f.manager.busy(), false);
  assert.equal(f.calls.length, 0);
});

test("重启继续重放已保存媒体回执而不重新采样", async (t) => {
  const f = await fixture(t);
  const patch = { synopsis: "已采样的结果" };
  const job = { id: "drjob_receipt", projectId: f.project.id, kind: "merge", input: { chapterIds: ["c1"] }, status: "running", logs: [], progress: { completed: 0, total: 1 }, checkpoint: { done: [], media: { key: "merge", started: true, patch, projectBefore: f.project.updatedAt } }, createdAt: new Date().toISOString() };
  await fs.writeFile(path.join(f.dataDir, "drama-jobs.json"), JSON.stringify({ version: 1, jobs: [job] }));
  await f.manager.load();
  await f.manager.resume(f.project.id, job.id);
  const completed = await f.manager.wait(job.id);
  assert.equal(completed.status, "completed", completed.error);
  assert.equal(f.dramas.get(f.project.id).synopsis, patch.synopsis);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(completed.checkpoint.done, ["merge"]);
});

test("恢复媒体回执不能覆盖随后编辑的项目", async (t) => {
  const f = await fixture(t);
  const job = { id: "drjob_receipt_conflict", projectId: f.project.id, kind: "merge", input: { chapterIds: ["c1"] }, status: "running", logs: [], progress: { completed: 0, total: 1 }, checkpoint: { done: [], media: { key: "merge", started: true, patch: { synopsis: "旧媒体结果" }, projectBefore: "2000-01-01T00:00:00.000Z" } }, createdAt: new Date().toISOString() };
  await f.dramas.update(f.project.id, { synopsis: "用户的新编辑" });
  await fs.writeFile(path.join(f.dataDir, "drama-jobs.json"), JSON.stringify({ version: 1, jobs: [job] }));
  await f.manager.load();
  await f.manager.resume(f.project.id, job.id);
  const failed = await f.manager.wait(job.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /不能覆盖新内容/);
  assert.equal(f.dramas.get(f.project.id).synopsis, "用户的新编辑");
  assert.equal(f.calls.length, 0);
});

test("媒体预检失败可以安全继续，并发继续只排队一次", async (t) => {
  let calls = 0;
  const f = await fixture(t, { executeMedia: async ({ checkpoint }) => {
    calls++;
    await checkpoint({ phase: "preflight" });
    if (calls === 1) throw new Error("模型预检失败");
    await checkpoint({ phase: "submitting" });
    return { patch: { films: [] } };
  } });
  await f.manager.submit(f.project.id, { id: "drjob_preflight", kind: "merge", input: { chapterIds: ["c1"] } });
  const failed = await f.manager.wait("drjob_preflight");
  assert.equal(failed.status, "failed");
  assert.equal(failed.checkpoint.media.started, false);
  await Promise.all([f.manager.resume(f.project.id, failed.id), f.manager.resume(f.project.id, failed.id)]);
  const completed = await f.manager.wait(failed.id);
  assert.equal(completed.status, "completed");
  assert.equal(calls, 2);
  assert.equal(completed.logs.filter((entry) => entry.phase === "queued").length, 2);
});

test("提交后未收到子任务ID也禁止继续重采样", async (t) => {
  let calls = 0;
  const f = await fixture(t, { executeMedia: async ({ checkpoint }) => {
    calls++;
    await checkpoint({ phase: "submitting" });
    throw new Error("提交响应丢失");
  } });
  await f.manager.submit(f.project.id, { id: "drjob_unknown", kind: "merge", input: { chapterIds: ["c1"] } });
  const failed = await f.manager.wait("drjob_unknown");
  assert.equal(failed.status, "failed");
  assert.equal(failed.checkpoint.media.started, true);
  await assert.rejects(f.manager.resume(f.project.id, failed.id), { code: "drama_media_uncertain" });
  assert.equal(calls, 1);
});

test("媒体取消失败保留未确认检查点，不能误报已取消或继续采样", async (t) => {
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  const f = await fixture(t, { executeMedia: async ({ checkpoint, signal }) => {
    await checkpoint({ phase: "submitting", promptId: "cancel-failed-child" });
    entered();
    try {
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("无法确认子任务停止"), { code: "generation_cancel_failed" })), { once: true }));
    } catch (error) {
      await checkpoint({ phase: "cancel-failed", promptId: "cancel-failed-child" });
      throw error;
    }
  } });
  await f.manager.submit(f.project.id, { id: "drjob_cancel_failed", kind: "merge", input: { chapterIds: ["c1"] } });
  await ready;
  await f.manager.cancel(f.project.id, "drjob_cancel_failed");
  const job = await f.manager.wait("drjob_cancel_failed");
  assert.equal(job.status, "interrupted");
  assert.match(job.error, /无法确认子任务停止/);
  assert.equal(job.checkpoint.media.details.promptId, "cancel-failed-child");
  assert.equal(job.checkpoint.media.details.phase, "cancel-failed");
  await assert.rejects(f.manager.resume(f.project.id, job.id), { code: "drama_media_uncertain" });
});

test("完成提交期间的停止请求不会把终态改回cancelling", async (t) => {
  const f = await fixture(t);
  const getProject = f.dramas.get;
  let cancellation, scheduled = false;
  f.dramas.get = (id) => {
    const project = getProject(id);
    if (!scheduled && f.manager.get(id, "drjob_finish_cancel")?.checkpoint.done.includes("merge")) {
      scheduled = true;
      queueMicrotask(() => { cancellation = f.manager.cancel(id, "drjob_finish_cancel"); });
    }
    return project;
  };
  await f.manager.submit(f.project.id, { id: "drjob_finish_cancel", kind: "merge", input: { chapterIds: ["c1"] } });
  await f.manager.wait("drjob_finish_cancel");
  assert.ok(cancellation);
  assert.equal((await cancellation).status, "completed");
  assert.equal(f.manager.get(f.project.id, "drjob_finish_cancel").status, "completed");
  assert.equal(f.manager.busy(), false);
});

test("同ID并发提交只启动一次，其他ID竞争同项目被拒绝", async (t) => {
  let calls = 0, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, { executeMedia: async ({ checkpoint }) => {
    calls++;
    await checkpoint({ phase: "submitting" });
    await gate;
    return { patch: { films: [] } };
  } });
  const body = { id: "drjob_parallel", kind: "merge", input: { chapterIds: ["c1"] } };
  try {
    const results = await Promise.allSettled([
      f.manager.submit(f.project.id, body),
      f.manager.submit(f.project.id, body),
      f.manager.submit(f.project.id, { ...body, id: "drjob_parallel_other" }),
    ]);
    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[1].status, "fulfilled");
    assert.equal(results[2].status, "rejected");
    assert.equal(results[2].reason.code, "drama_job_busy");
  } finally { release(); }
  assert.equal((await f.manager.wait(body.id)).status, "completed");
  assert.equal(calls, 1);
});

test("等待其他项目媒体时可立即停止，不能提前释放后续采样队列", async (t) => {
  let entered, release, timer, secondWait;
  const ready = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const f = await fixture(t, { executeMedia: async ({ project, checkpoint }) => {
    calls.push(project.id);
    await checkpoint({ phase: "submitting" });
    if (calls.length === 1) { entered(); await gate; }
    return { patch: { films: [] } };
  } });
  const second = await f.dramas.create({ name: "排队项目" });
  const third = await f.dramas.create({ name: "后续项目" });
  const input = { chapterIds: ["c1"] };
  await f.manager.submit(f.project.id, { id: "drjob_media_first", kind: "merge", input });
  await ready;
  try {
    await f.manager.submit(second.id, { id: "drjob_media_second", kind: "merge", input });
    // 幂等请求会排入写队列，确保第二任务已建立媒体检查点。
    for (let attempt = 0; attempt < 20 && !f.manager.get(second.id, "drjob_media_second").checkpoint.media; attempt++) {
      await f.manager.submit(second.id, { id: "drjob_media_second", kind: "merge", input });
    }
    assert.ok(f.manager.get(second.id, "drjob_media_second").checkpoint.media);
    await f.manager.cancel(second.id, "drjob_media_second");
    secondWait = f.manager.wait("drjob_media_second");
    const stopped = await Promise.race([secondWait, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1000); })]);
    assert.equal(stopped?.status, "cancelled", "排队取消不能等待前一个采样结束");
    await f.manager.submit(third.id, { id: "drjob_media_third", kind: "merge", input });
    for (let attempt = 0; attempt < 20 && !f.manager.get(third.id, "drjob_media_third").checkpoint.media; attempt++) {
      await f.manager.submit(third.id, { id: "drjob_media_third", kind: "merge", input });
    }
    assert.ok(f.manager.get(third.id, "drjob_media_third").checkpoint.media);
    assert.deepEqual(calls, [f.project.id]);
  } finally {
    clearTimeout(timer);
    release();
    await f.manager.wait("drjob_media_first");
    await secondWait;
    await f.manager.wait("drjob_media_third");
  }
  assert.deepEqual(calls, [f.project.id, third.id]);
});

test("shutdown不等待忽略取消的执行器，关闭后拒绝新任务与继续", async (t) => {
  let entered, release, timer;
  const ready = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, { executeMedia: async ({ checkpoint }) => {
    await checkpoint({ phase: "submitting", promptId: "shutdown-child" });
    entered();
    await gate;
    await checkpoint({ promptId: "late-child" });
    return { patch: { synopsis: "关闭后不能保存" } };
  } });
  const body = { id: "drjob_shutdown", kind: "merge", input: { chapterIds: ["c1"] } };
  await f.manager.submit(f.project.id, body);
  await ready;
  const closing = f.manager.shutdown();
  try {
    const returned = await Promise.race([closing.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), 1000); })]);
    assert.equal(returned, true, "shutdown不应等待无响应的执行器");
    assert.equal(f.manager.get(f.project.id, body.id).status, "interrupted");
    const raw = JSON.parse(await fs.readFile(path.join(f.dataDir, "drama-jobs.json"), "utf8"));
    assert.equal(raw.jobs[0].status, "interrupted");
    await assert.rejects(f.manager.submit(f.project.id, { ...body, id: "drjob_after_shutdown" }), { code: "drama_job_shutdown" });
    await assert.rejects(f.manager.resume(f.project.id, body.id), { code: "drama_job_shutdown" });
  } finally {
    clearTimeout(timer);
    release();
    await closing;
    await f.manager.wait(body.id);
  }
  assert.equal(f.dramas.get(f.project.id).synopsis, "");
  assert.equal(f.manager.get(f.project.id, body.id).checkpoint.media.details.promptId, "shutdown-child");
});

test("自动流水线无需勾选，单章精简输入严格按落盘顺序完成并重复零调用", async (t) => {
  let f;
  const order = [];
  const diskProject = async () => JSON.parse(await fs.readFile(path.join(f.dataDir, "drama-projects.json"), "utf8")).projects.find((p) => p.id === f.project.id);
  f = await fixture(t, { dramaAi: {
    assetUnit: async ({ assets }) => {
      const p = await diskProject();
      assert.equal(p.chapters.length, 1);
      assert.equal(p.chapters[0].outline, "只用故事输入，不扩写小说");
      assert.equal(p.chapters[0].content, "");
      const kinds = ["characters", "scenes", "props"];
      const kind = kinds.find((key) => !assets[key].length);
      order.push(kind ? `extract:${kind}` : "extract:done");
      return kind ? { kind, item: { id: kind, name: kind, prompt: "素材图" }, done: false } : { done: true };
    },
    h3PlanUnit: async ({ chapter }) => {
      const p = await diskProject();
      assert.equal(p.textGeneration.assets.done, true);
      assert.ok(["characters", "scenes", "props"].every((kind) => p.assets[kind].every((asset) => asset.url)));
      order.push(`h3:${chapter.h3Plan.length + 1}`);
      return { shots: [{ title: `镜${chapter.h3Plan.length + 1}`, positive: "画面", duration: 5, h3Prompt: H3 }], done: chapter.h3Plan.length === 1 };
    },
  }, executeMedia: async (args) => {
    const p = await diskProject();
    const op = args.operation;
    if (op.kind === "asset-image") assert.equal(p.textGeneration.assets.done, true);
    if (op.kind === "shot-image") {
      assert.equal(p.chapters[0].h3Generation.done, true);
      assert.equal(p.shots.length, 2, "全部草案落盘后才调用图像模型");
    }
    if (op.kind === "shot-video") assert.ok(p.shots.every((shot) => shot.imageUrl), "全部首帧落盘后才生成任何视频");
    if (op.kind === "merge") assert.ok(p.shots.every((shot) => shot.videoUrl));
    order.push(op.kind);
    return f.media(args);
  } });
  const input = { automatic: true, idea: "只用故事输入，不扩写小说", engine: "cloud", chapterCount: 6, shotSettings: { imageModel: "selected-image", videoModel: "selected-video" } };
  await f.manager.submit(f.project.id, { id: "drjob_auto_order", kind: "pipeline", input, cloud });
  const job = await f.manager.wait("drjob_auto_order");
  assert.equal(job.status, "completed", job.error);
  assert.deepEqual(order, ["extract:characters", "extract:scenes", "extract:props", "extract:done", "asset-image", "asset-image", "asset-image", "h3:1", "h3:2", "shot-image", "shot-image", "shot-video", "shot-video", "merge"]);
  assert.ok(!f.modelCalls.includes("novelSetup") && !f.modelCalls.includes("chapterOutline") && !f.modelCalls.includes("chapterPart"));
  assert.ok(f.operations.filter((op) => ["asset-image", "shot-image"].includes(op.kind)).every((op) => op.imageModel === "selected-image"));
  assert.ok(f.operations.filter((op) => op.kind === "shot-video").every((op) => op.videoModel === "selected-video"));
  const before = f.dramas.get(f.project.id), previousOrder = [...order], previousModels = [...f.modelCalls];
  await f.manager.submit(f.project.id, { id: "drjob_auto_noop", kind: "pipeline", input: { automatic: true } });
  const repeated = await f.manager.wait("drjob_auto_noop");
  assert.equal(repeated.status, "completed", repeated.error);
  assert.deepEqual(order, previousOrder);
  assert.deepEqual(f.modelCalls, previousModels);
  assert.deepEqual(f.dramas.get(f.project.id), before, "完成再次点击连项目都不改写");
});

test("自动继续未完成章纲与正文，保留原目标和已保存正文，不启动其它扩写", async (t) => {
  let f;
  const outlined = [], written = [];
  f = await fixture(t, { dramaAi: {
    chapterOutline: async ({ seq, chapterCount }) => { outlined.push([seq, chapterCount]); return { seq, title: `章${seq}`, outline: `纲${seq}` }; },
    chapterPart: async ({ chapter, partIndex, totalParts, targetWords }) => {
      written.push([chapter.id, partIndex, totalParts, targetWords]);
      assert.equal(f.dramas.get(f.project.id).textGeneration.chapters.done, true);
      return "续写第二段";
    },
    assetUnit: async () => {
      const p = f.dramas.get(f.project.id);
      assert.equal(p.chapters[0].content, "保留第一段\n\n续写第二段");
      assert.equal(p.chapters[0].writing.done, true);
      assert.equal(p.chapters[1].content, "已有完整正文");
      assert.equal(p.chapters[2].content, "");
      return { done: true };
    },
  } });
  await f.dramas.update(f.project.id, {
    chapters: [
      { id: "c1", seq: 1, outline: "纲1", content: "保留第一段", writing: { targetWords: 800, totalParts: 2, completedParts: 1, done: false } },
      { id: "c2", seq: 2, outline: "纲2", content: "已有完整正文" },
    ],
    textGeneration: { chapters: { targetCount: 3, done: false }, assets: { done: false, completedUnits: 1 } },
    assets: { characters: [{ id: "char1", name: "人物", prompt: "图", url: "/existing.png" }] },
  });
  await f.manager.submit(f.project.id, { id: "drjob_auto_partial_text", kind: "pipeline", input: { automatic: true, chapterCount: 6, targetWords: 6000 }, cloud });
  const job = await f.manager.wait("drjob_auto_partial_text");
  assert.equal(job.status, "completed", job.error);
  assert.deepEqual(outlined, [[3, 3]]);
  assert.deepEqual(written, [["c1", 1, 2, 800]]);
  assert.equal(f.dramas.get(f.project.id).textGeneration.chapters.targetCount, 3);
  assert.ok(!f.modelCalls.includes("novelSetup"));
  assert.ok(!f.calls.includes("asset-image"));
});

test("自动续跑空章节的旧章纲进度，不以单章输入抢占第一章", async (t) => {
  const seqs = [];
  const f = await fixture(t, { dramaAi: { chapterOutline: async ({ seq, chapterCount }) => { seqs.push([seq, chapterCount]); return { seq, title: `章${seq}`, outline: "模型章纲" }; } } });
  await f.dramas.update(f.project.id, { textGeneration: { chapters: { targetCount: 2, done: false } } });
  await f.manager.submit(f.project.id, { id: "drjob_auto_empty_partial", kind: "pipeline", input: { automatic: true, chapterCount: 6 }, cloud });
  const job = await f.manager.wait("drjob_auto_empty_partial");
  assert.equal(job.status, "completed", job.error);
  assert.deepEqual(seqs, [[1, 2], [2, 2]]);
  assert.equal(f.dramas.get(f.project.id).chapters[0].outline, "模型章纲");
  assert.ok(!f.modelCalls.includes("novelSetup"));
});

test("自动分镜补缺不改旧镜头和媒体；缺首帧与视频分别补齐且保留旧片", async (t) => {
  const f = await fixture(t);
  const drafts = [1, 2, 3].map((seq) => ({ id: `draft-${seq}`, seq, title: `镜头${seq}`, positive: `画面${seq}`, duration: 5, h3Prompt: H3 }));
  const before = await f.dramas.update(f.project.id, {
    chapters: [{ id: "c1", seq: 1, outline: "剧情", h3Plan: drafts }],
    assets: { characters: [{ id: "char1", name: "人物", url: "/character.png" }] },
    shots: [
      { ...drafts[0], id: "custom-kept", chapterId: "c1", imageUrl: "/old-frame.png", videoUrl: "/old-video.mp4", status: "done" },
      { ...drafts[2], id: "c1-h3-3", chapterId: "c1", imageUrl: "/third-frame.png" },
    ],
    films: [{ id: "old-film", chapterIds: ["c1"], shotCount: 2, url: "/old-film.mp4" }],
  });
  await f.manager.submit(f.project.id, { id: "drjob_auto_missing_shots", kind: "pipeline", input: { automatic: true } });
  const job = await f.manager.wait("drjob_auto_missing_shots");
  assert.equal(job.status, "completed", job.error);
  assert.deepEqual(f.modelCalls, []);
  assert.deepEqual(f.calls, ["shot-image", "shot-video", "shot-video", "merge"]);
  assert.equal(f.operations[0].shotId, "c1-h3-2");
  assert.deepEqual(f.dramas.get(f.project.id).shots.find((shot) => shot.id === "custom-kept"), before.shots[0]);
  assert.deepEqual(f.dramas.get(f.project.id).films.find((film) => film.id === "old-film"), before.films[0]);
  assert.equal(f.dramas.get(f.project.id).shots.length, 3);
});

test("自动兼容已有旧分镜，仅编译缺失 H3，不重建草案或清空媒体", async (t) => {
  const compiled = [];
  const f = await fixture(t, { dramaAi: { h3: async ({ shots }) => { compiled.push(shots[0].id); return { results: [{ shotId: shots[0].id, h3Prompt: H3 }] }; } } });
  const before = await f.dramas.update(f.project.id, {
    chapters: [{ id: "c1", seq: 1, content: "已有正文" }],
    assets: { scenes: [{ id: "scene", name: "场景", storageKey: "scene-kept" }] },
    shots: [{ id: "old-shot", chapterId: "c1", title: "旧镜头", positive: "用户编辑的画面", dialogue: "用户编辑对白", duration: 5, imageStorageKey: "image-kept", videoStorageKey: "video-kept" }],
    films: [{ id: "old-film", chapterIds: ["c1"], shotCount: 1, storageKey: "film-kept" }],
  });
  await f.manager.submit(f.project.id, { id: "drjob_auto_compile_old", kind: "pipeline", input: { automatic: true }, cloud });
  const job = await f.manager.wait("drjob_auto_compile_old");
  assert.equal(job.status, "completed", job.error);
  assert.deepEqual(compiled, ["old-shot"]);
  assert.deepEqual(f.modelCalls, ["h3"]);
  assert.deepEqual(f.calls, []);
  const after = f.dramas.get(f.project.id);
  assert.deepEqual(after.shots, [{ ...before.shots[0], h3Prompt: H3 }]);
  assert.deepEqual(after.chapters, before.chapters);
  assert.deepEqual(after.films, before.films);
});

test("完整项目仅缺一帧或一段视频时只补该项，不重新合成匹配旧片", async (t) => {
  for (const missing of ["image", "video"]) await t.test(missing, async (subtest) => {
    const f = await fixture(subtest);
    const before = await f.dramas.update(f.project.id, {
      chapters: [{ id: "c1", seq: 1, outline: "剧情" }],
      assets: { characters: [{ id: "char1", name: "人物", url: "/existing.png" }] },
      shots: [1, 2].map((seq) => ({ id: `shot${seq}`, chapterId: "c1", seq, positive: "画面", h3Prompt: H3, imageUrl: "/image.png", videoUrl: "/video.mp4", ...(seq === 2 ? { [`${missing}Url`]: "" } : {}) })),
      films: [{ id: "existing-film", chapterIds: ["c1"], shotCount: 2, url: "/film.mp4" }],
    });
    await f.manager.submit(f.project.id, { id: "drjob_auto_one_missing", kind: "pipeline", input: { automatic: true } });
    const job = await f.manager.wait("drjob_auto_one_missing");
    assert.equal(job.status, "completed", job.error);
    assert.deepEqual(f.modelCalls, []);
    assert.deepEqual(f.calls, [`shot-${missing}`]);
    assert.equal(f.operations[0].shotId, "shot2");
    assert.deepEqual(f.dramas.get(f.project.id).shots[0], before.shots[0]);
    assert.deepEqual(f.dramas.get(f.project.id).films, before.films);
  });
});

test("自动续跑部分 H3 从原目标补完全部章节，再统一落地分镜", async (t) => {
  let f;
  const targets = [];
  const draft = { id: "first-draft", seq: 1, title: "首镜", positive: "原画面", duration: 5, h3Prompt: H3 };
  f = await fixture(t, { dramaAi: { h3PlanUnit: async ({ chapter, targetShotCount }) => {
    targets.push([chapter.id, chapter.h3Plan.length, targetShotCount]);
    assert.equal(f.dramas.get(f.project.id).shots.length, 1, "所有章节 H3 完成前不落地新镜头");
    return { shots: [{ title: "新增镜头", positive: "新增画面", duration: 5, h3Prompt: H3 }], done: true };
  } } });
  const before = await f.dramas.update(f.project.id, {
    chapters: [
      { id: "c1", seq: 1, outline: "剧情1", h3Plan: [draft], h3Generation: { done: false, targetShotCount: 8 } },
      { id: "c2", seq: 2, outline: "剧情2" },
    ],
    assets: { characters: [{ id: "char1", name: "人物", url: "/character.png" }] },
    shots: [{ ...draft, id: "c1-h3-1", chapterId: "c1", imageUrl: "/kept.png", videoUrl: "/kept.mp4" }],
  });
  await f.manager.submit(f.project.id, { id: "drjob_auto_partial_h3", kind: "pipeline", input: { automatic: true, targetShotCount: 2 }, cloud });
  const job = await f.manager.wait("drjob_auto_partial_h3");
  assert.equal(job.status, "completed", job.error);
  assert.deepEqual(targets, [["c1", 1, 8], ["c2", 0, 2]]);
  const after = f.dramas.get(f.project.id);
  assert.deepEqual(after.shots.find((shot) => shot.id === "c1-h3-1"), before.shots[0]);
  assert.deepEqual(after.chapters[0].h3Plan[0], before.chapters[0].h3Plan[0]);
  assert.equal(after.shots.length, 3);
  assert.deepEqual(f.calls, ["shot-image", "shot-image", "shot-video", "shot-video", "merge"]);
});

test("自动任务继续原媒体 ID 后检测后续阶段，不清除恢复检查点或重复采样", async (t) => {
  let f, submitted = 0, recovered = 0;
  f = await fixture(t, { executeMedia: async (args) => {
    if (args.operation.kind !== "asset-image") return f.media(args);
    if (!args.recovery) {
      submitted++;
      await args.checkpoint({ recoveryVersion: 1, promptId: "original-auto-prompt", phase: "submitted", model: "chosen-image" });
      throw new Error("原采样仍在运行");
    }
    recovered++;
    assert.equal(args.recovery.promptId, "original-auto-prompt");
    assert.equal(args.operation.imageModel, "chosen-image");
    return f.media(args);
  } });
  const input = { automatic: true, shotSettings: { imageModel: "chosen-image" } };
  await f.manager.submit(f.project.id, { id: "drjob_auto_recover", kind: "pipeline", input, cloud });
  const first = await f.manager.wait("drjob_auto_recover");
  assert.equal(first.status, "failed");
  assert.equal(first.checkpoint.media.details.promptId, "original-auto-prompt");
  await assert.rejects(f.manager.submit(f.project.id, { id: "drjob_auto_wrong_new", kind: "pipeline", input, cloud }), { code: "drama_media_uncertain" });
  await f.manager.resume(f.project.id, "drjob_auto_recover", { cloud });
  const resumed = await f.manager.wait("drjob_auto_recover");
  assert.equal(resumed.status, "completed", resumed.error);
  assert.equal(submitted, 1);
  assert.equal(recovered, 1);
  assert.deepEqual(f.calls, ["asset-image", "shot-image", "shot-video", "merge"]);
});

test("自动流程拒绝覆盖已编辑分镜，草案与旧媒体均保持不变", async (t) => {
  const f = await fixture(t);
  const draft = { id: "draft", seq: 1, title: "原镜头", positive: "原画面", duration: 5, h3Prompt: H3 };
  const before = await f.dramas.update(f.project.id, {
    chapters: [{ id: "c1", seq: 1, outline: "剧情", h3Plan: [draft, { ...draft, id: "draft2", seq: 2 }] }],
    assets: { characters: [{ id: "char1", name: "人物", url: "/character.png" }] },
    shots: [{ ...draft, id: "edited", chapterId: "c1", dialogue: "编辑过的对白", imageUrl: "/kept.png", videoUrl: "/kept.mp4" }],
  });
  await f.manager.submit(f.project.id, { id: "drjob_auto_conflict", kind: "pipeline", input: { automatic: true } });
  const job = await f.manager.wait("drjob_auto_conflict");
  assert.equal(job.status, "failed");
  assert.match(job.error, /冲突.*保留.*不能覆盖/);
  assert.deepEqual(f.dramas.get(f.project.id), before);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.modelCalls, []);
});

test("自动流程不把部分 H3 或完成标记当作完整提示词", async (t) => {
  for (const scenario of [
    { name: "仍在增量生成", done: false, prompt: H3, positive: "画面", continueModel: true },
    { name: "完成标记但缺一段", done: true, prompt: { ...H3, summary: "" }, positive: "画面" },
    { name: "旧草案缺首帧提示词", prompt: H3, positive: "" },
  ]) await t.test(scenario.name, async (subtest) => {
    const f = await fixture(subtest, { dramaAi: { h3PlanUnit: async () => { throw new Error("H3 尚未完成"); } } });
    await f.dramas.update(f.project.id, {
      chapters: [{ id: "c1", seq: 1, outline: "剧情", h3Plan: [{ id: "draft", title: "镜头", positive: scenario.positive, h3Prompt: scenario.prompt }], ...(scenario.done === undefined ? {} : { h3Generation: { done: scenario.done, targetShotCount: 1 } }) }],
      assets: { characters: [{ id: "char1", name: "人物", url: "/character.png" }] },
    });
    await f.manager.submit(f.project.id, { id: "drjob_auto_h3_invalid", kind: "pipeline", input: { automatic: true }, cloud });
    const job = await f.manager.wait("drjob_auto_h3_invalid");
    assert.equal(job.status, "failed");
    assert.match(job.error, /H3|positive/);
    assert.deepEqual(f.modelCalls, scenario.continueModel ? ["h3PlanUnit"] : []);
    assert.equal(f.dramas.get(f.project.id).shots.length, 0);
    assert.deepEqual(f.calls, []);
  });
});

test("自动任务在阶段真实产物缺失时止步，不越级或假报完成", async (t) => {
  for (const stopKind of ["asset-image", "shot-image", "shot-video", "merge"]) await t.test(stopKind, async (subtest) => {
    let f;
    const seen = [];
    f = await fixture(subtest, { executeMedia: async (args) => {
      seen.push(args.operation.kind);
      return args.operation.kind === stopKind ? { patch: {} } : f.media(args);
    } });
    await f.manager.submit(f.project.id, { id: "drjob_auto_invalid_output", kind: "pipeline", input: { automatic: true }, cloud });
    const job = await f.manager.wait("drjob_auto_invalid_output");
    assert.equal(job.status, "failed");
    assert.match(job.error, /落盘/);
    assert.deepEqual(seen, ["asset-image", "shot-image", "shot-video", "merge"].slice(0, ["asset-image", "shot-image", "shot-video", "merge"].indexOf(stopKind) + 1));
  });
});

test("自动素材增量失败只保留已落盘素材，下一次继续后才生成定妆图", async (t) => {
  let f, complete = false;
  f = await fixture(t, { dramaAi: { assetUnit: async ({ assets }) => {
    if (!assets.characters.length) return { kind: "characters", item: { id: "char1", name: "人物", prompt: "图" }, done: false };
    if (!complete) throw new Error("素材抽取中断");
    return { done: true };
  } } });
  await f.manager.submit(f.project.id, { id: "drjob_auto_assets_fail", kind: "pipeline", input: { automatic: true }, cloud });
  assert.equal((await f.manager.wait("drjob_auto_assets_fail")).status, "failed");
  assert.equal(f.dramas.get(f.project.id).assets.characters.length, 1);
  assert.equal(f.dramas.get(f.project.id).textGeneration.assets.done, false);
  assert.deepEqual(f.calls, []);
  complete = true;
  await f.manager.resume(f.project.id, "drjob_auto_assets_fail", { cloud });
  const resumed = await f.manager.wait("drjob_auto_assets_fail");
  assert.equal(resumed.status, "completed", resumed.error);
  assert.equal(f.dramas.get(f.project.id).assets.characters.length, 1);
  assert.deepEqual(f.calls, ["asset-image", "shot-image", "shot-video", "merge"]);
});

test("自动新任务不能绕过未知或已知原采样检查点", async (t) => {
  for (const state of ["failed", "cancelled", "interrupted"]) for (const known of [false, true]) await t.test(`${state}-${known}`, async (subtest) => {
    const f = await fixture(subtest);
    const old = { id: "drjob_original_media", projectId: f.project.id, kind: "asset-media", input: {}, status: state, logs: [], checkpoint: { done: [], media: { key: "original", started: true, operation: { kind: "asset-image", assetId: "a", assetKind: "characters" }, ...(known ? { details: { recoveryVersion: 1, promptId: "original-prompt" } } : {}) } }, createdAt: new Date().toISOString() };
    await fs.writeFile(path.join(f.dataDir, "drama-jobs.json"), JSON.stringify({ version: 1, jobs: [old] }));
    await f.manager.load();
    await assert.rejects(f.manager.submit(f.project.id, { id: "drjob_auto_bypass", kind: "pipeline", input: { automatic: true }, cloud }), (error) => error.code === "drama_media_uncertain" && /drjob_original_media.*恢复原任务 ID/.test(error.message));
    assert.equal(f.manager.get(f.project.id, "drjob_auto_bypass"), null);
    assert.deepEqual(f.modelCalls, []);
    assert.deepEqual(f.calls, []);
  });
});

test("自动任务阻止绕过旧视频任务，提示恢复原视频 ID", async (t) => {
  for (const status of ["pending", "running", "cancelling"]) await t.test(status, async (subtest) => {
    const f = await fixture(subtest);
    await f.dramas.update(f.project.id, { chapters: [{ id: "c1", outline: "剧情" }], shots: [{ id: "old-shot", chapterId: "c1", positive: "画面", videoTask: { id: "original-video", provider: "openai", model: "h3", status, config: { baseUrl: "http://localhost/v1" } } }] });
    await assert.rejects(f.manager.submit(f.project.id, { id: "drjob_auto_video_bypass", kind: "pipeline", input: { automatic: true }, cloud }), (error) => error.code === "drama_media_uncertain" && /original-video.*恢复原视频任务 ID/.test(error.message));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.modelCalls, []);
  });
});

test("自动合成匹配全章节集合和镜数，无变化不重合成，旧片始终保留", async (t) => {
  for (const scenario of [
    { name: "章节集合无关顺序", ids: ["c2", "c1"], count: 2, merge: false, storageKey: "saved-film" },
    { name: "旧片只覆盖部分章节", ids: ["c1"], count: 2, merge: true },
    { name: "旧片包含额外章节", ids: ["c1", "c2", "old"], count: 2, merge: true },
    { name: "旧片镜头数量不匹配", ids: ["c1", "c2"], count: 1, merge: true },
  ]) await t.test(scenario.name, async (subtest) => {
    const f = await fixture(subtest);
    const before = await f.dramas.update(f.project.id, {
      chapters: ["c1", "c2"].map((id, i) => ({ id, seq: i + 1, outline: "剧情" })),
      assets: { characters: [{ id: "char1", name: "人物", storageKey: "character" }] },
      shots: ["c1", "c2"].map((chapterId, i) => ({ id: `shot${i}`, chapterId, seq: 1, positive: "画面", h3Prompt: H3, imageStorageKey: "image", videoStorageKey: "video" })),
      films: [{ id: "old-film", chapterIds: scenario.ids, shotCount: scenario.count, ...(scenario.storageKey ? { storageKey: scenario.storageKey } : { url: "/old-film.mp4" }) }],
    });
    await f.manager.submit(f.project.id, { id: "drjob_auto_film_match", kind: "pipeline", input: { automatic: true } });
    const job = await f.manager.wait("drjob_auto_film_match");
    assert.equal(job.status, "completed", job.error);
    assert.deepEqual(f.modelCalls, []);
    assert.deepEqual(f.calls, scenario.merge ? ["merge"] : []);
    assert.deepEqual(f.dramas.get(f.project.id).films.find((film) => film.id === "old-film"), before.films[0]);
  });
});

test("成片达到保存上限时自动流程止步，不挤掉已有成片", async (t) => {
  const f = await fixture(t);
  const before = await f.dramas.update(f.project.id, {
    chapters: [{ id: "c1", outline: "剧情" }],
    assets: { scenes: [{ id: "scene1", name: "场景", url: "/scene.png" }] },
    shots: [{ id: "shot1", chapterId: "c1", positive: "画面", h3Prompt: H3, imageUrl: "/image.png", videoUrl: "/video.mp4" }],
    films: Array.from({ length: 60 }, (_, index) => ({ id: `film-${index}`, chapterIds: ["old"], shotCount: 1, url: `/old-${index}.mp4` })),
  });
  await f.manager.submit(f.project.id, { id: "drjob_auto_full_films", kind: "pipeline", input: { automatic: true } });
  const job = await f.manager.wait("drjob_auto_full_films");
  assert.equal(job.status, "failed");
  assert.match(job.error, /保存上限/);
  assert.deepEqual(f.dramas.get(f.project.id).films, before.films);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.modelCalls, []);
});

test("自动素材阶段写盘失败保留原检查点，不进入任何媒体阶段", async (t) => {
  const f = await fixture(t);
  await f.dramas.update(f.project.id, { chapters: [{ id: "c1", outline: "剧情" }] });
  const before = f.dramas.get(f.project.id);
  const update = f.dramas.update;
  f.dramas.update = async (id, patch) => {
    if (f.modelCalls.includes("assetUnit")) throw new Error("模拟素材写盘失败");
    return update(id, patch);
  };
  await f.manager.submit(f.project.id, { id: "drjob_auto_save_failure", kind: "pipeline", input: { automatic: true }, cloud });
  const job = await f.manager.wait("drjob_auto_save_failure");
  assert.equal(job.status, "failed");
  assert.match(job.error, /写盘失败/);
  assert.deepEqual(f.dramas.get(f.project.id), before);
  assert.deepEqual(f.modelCalls, ["assetUnit"]);
  assert.deepEqual(f.calls, []);
  assert.equal(job.checkpoint.text.key, "pipeline:assets");
});

test("坏任务文件不能被空记录覆盖", async (t) => {
  const f = await fixture(t); await fs.writeFile(path.join(f.dataDir, "drama-jobs.json"), "broken");
  await assert.rejects(f.manager.load(), /读取失败/); assert.equal(await fs.readFile(path.join(f.dataDir, "drama-jobs.json"), "utf8"), "broken");
});
