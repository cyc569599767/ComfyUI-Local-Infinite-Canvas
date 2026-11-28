import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDigitalHumanJobs } from "../src/digital-human-jobs.js";

const input = (id = "dh_test") => ({ id, size: "480x864", ratio: "9:16", resolution: 480, segments: ["one", "two"].map((id) => ({ id, prompt: "人物自然说话", seconds: 2 })) });
const files = () => [{ fieldname: "image", mimetype: "image/png", buffer: Buffer.from("image") }, { fieldname: "audio", mimetype: "audio/wav", buffer: Buffer.from("audio") }];
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
async function fixture(t, hooks = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "digital-human-test-"));
  const tasks = new Map(), submissions = [], cancels = [];
  const manager = await createDigitalHumanJobs({ dataDir, tasks, intervalMs: 5,
    submitVideo: async (segment, job) => {
      submissions.push(segment.taskId);
      const saved = JSON.parse(await fs.readFile(path.join(dataDir, "digital-human-jobs", job.id, "job.json"), "utf8"));
      assert.equal(saved.segments.find((s) => s.id === segment.id).status, "submitting");
      tasks.set(segment.taskId, { status: "completed" });
      await hooks.submit?.(segment, job, tasks);
    },
    cancelVideo: async (id) => { cancels.push(id); if (hooks.cancel) return hooks.cancel(id, tasks); tasks.set(id, { status: "cancelled" }); },
  });
  t.after(async () => { await manager.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  return { manager, tasks, submissions, cancels, dataDir };
}
async function terminal(manager, id = "dh_test") {
  const deadline = Date.now() + 3000;
  while (!["completed", "failed", "cancelled"].includes(manager.get(id)?.status)) {
    assert.ok(Date.now() < deadline, "后台未进入终态");
    await new Promise((r) => setTimeout(r, 5));
  }
  return manager.get(id);
}

test("整批输入先落盘，浏览器不再查询也推进后续镜头；并发同ID只提交一批", async (t) => {
  const gate = deferred(), entered = deferred();
  const f = await fixture(t, { submit: async (s) => { if (s.id === "one") { entered.resolve(); await gate.promise; } } });
  await Promise.all([f.manager.create(input(), files(), {}), f.manager.create(input(), files(), {})]);
  await entered.promise;
  assert.equal(f.submissions.length, 1);
  assert.equal(await fs.readFile(path.join(f.dataDir, "digital-human-jobs/dh_test/audio.bin"), "utf8"), "audio");
  gate.resolve();
  assert.equal((await terminal(f.manager)).status, "completed");
  assert.deepEqual(f.submissions, ["video_dh_test_0", "video_dh_test_1"]);
  await f.manager.create(input(), files(), {});
  assert.equal(f.submissions.length, 2);
});

test("仅显式停止取消当前镜头且不创建剩余镜头", async (t) => {
  const entered = deferred();
  const f = await fixture(t, { submit: async (s, _j, tasks) => { tasks.set(s.taskId, { status: "running" }); entered.resolve(); } });
  await f.manager.create(input(), files(), {}); await entered.promise;
  await f.manager.cancel("dh_test");
  const final = await terminal(f.manager);
  assert.equal(final.status, "cancelled");
  assert.equal(final.segments[1].status, "cancelled");
  assert.equal(f.submissions.length, 1);
  assert.ok(f.cancels.every((id) => id === "video_dh_test_0"));
});

test("一镜失败不抹掉错误，后台继续其余已授权镜头", async (t) => {
  const f = await fixture(t, { submit: async (s, _j, tasks) => { if (s.id === "one") { tasks.set(s.taskId, { status: "failed", error: "模型不可用" }); throw new Error("模型不可用"); } } });
  await f.manager.create(input(), files(), {});
  const final = await terminal(f.manager);
  assert.equal(final.status, "failed");
  assert.equal(final.segments[0].error, "模型不可用");
  assert.equal(final.segments[1].status, "completed");
});

test("取消失败不谎报停止，保留取消意图，恢复后停止", async (t) => {
  const entered = deferred(); let unavailable = true;
  const f = await fixture(t, { submit: async (s, _j, tasks) => { tasks.set(s.taskId, { status: "running" }); entered.resolve(); }, cancel: async (id, tasks) => { if (unavailable) throw new Error("网关不可达"); tasks.set(id, { status: "cancelled" }); } });
  await f.manager.create(input(), files(), {}); await entered.promise;
  await assert.rejects(f.manager.cancel("dh_test"), /不可达/);
  assert.equal(f.manager.get("dh_test").status, "running");
  assert.equal(f.manager.get("dh_test").cancelRequested, true);
  unavailable = false;
  assert.equal((await terminal(f.manager)).status, "cancelled");
});

test("输入/路径/重复镜头校验失败不提交", async (t) => {
  const f = await fixture(t);
  for (const value of [{ ...input(), id: "../unsafe" }, { ...input(), segments: [] }, { ...input(), segments: [input().segments[0], input().segments[0]] }, { ...input(), size: "bad" }]) await assert.rejects(f.manager.create(value, files(), {}));
  await assert.rejects(f.manager.create(input(), [files()[0]], {}));
  assert.equal(f.submissions.length, 0);
});

test("持久化失败禁止提交，不能回退为内存任务", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.dataDir, "digital-human-jobs/dh_test"), "block directory");
  await assert.rejects(f.manager.create(input(), files(), {}));
  assert.equal(f.submissions.length, 0);
  assert.equal(f.manager.get("dh_test").status, "failed");
});

test("重载保留已完成批次与子ID，未完成批次不自动重采样", async (t) => {
  const f = await fixture(t);
  await f.manager.create(input(), files(), {}); await terminal(f.manager); await f.manager.close();
  const p = path.join(f.dataDir, "digital-human-jobs/dh_test/job.json");
  const saved = JSON.parse(await fs.readFile(p, "utf8"));
  saved.status = "running";
  await fs.writeFile(p, JSON.stringify(saved));
  let created = 0;
  const recovered = await createDigitalHumanJobs({ dataDir: f.dataDir, tasks: f.tasks, submitVideo: () => { created++; }, cancelVideo: async () => {} });
  assert.equal(recovered.get("dh_test").status, "failed");
  assert.deepEqual(recovered.get("dh_test").segments.map((s) => s.taskId), ["video_dh_test_0", "video_dh_test_1"]);
  assert.equal(created, 0);
  await recovered.close();
});
