import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createTaskStore } from "../src/tasks.js";

async function fixture(t) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "model3d-tasks-"));
  const store = createTaskStore({ dataDir });
  t.after(async () => {
    await store.persistNow();
    await fsp.rm(dataDir, { recursive: true, force: true });
  });
  return { dataDir, store };
}

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("等待任务状态超时");
}

function artifact(filename, mimeType) {
  return { filename, mimeType, buffer: Buffer.from(filename) };
}

function output() {
  return {
    promptId: "prompt-model3d",
    result: { created: 123, prompt_id: "prompt-model3d", seed: 42, mode: "real", resolution: 7, model: { format: "glb" } },
    artifacts: {
      model: artifact("scene.glb", "model/gltf-binary"),
      preview: artifact("render.png", "image/png"),
      video: artifact("turntable.mp4", "video/mp4"),
      depth: artifact("depth.png", "image/png"),
    },
  };
}

test("3D完整多产物结果持久化、load保持结果，清理删除全部产物", async (t) => {
  const { dataDir, store } = await fixture(t);
  const task = store.create({ id: "model3d_saved", object: "model3d", kind: "scene3d", model: "scene-workflow" });
  store.enqueue(task, async () => output());
  await waitFor(() => task.status === "completed");
  await store.persistNow();
  assert.equal(task.outputFiles.length, 4);
  assert.equal(task.url, task.result.model.url);
  assert.equal(task.mimeType, "model/gltf-binary");
  assert.equal(store.contentPath(task.id), task.file);
  const disk = JSON.parse(await fsp.readFile(path.join(dataDir, "tasks.json"), "utf8"));
  const persisted = disk.tasks[0];
  assert.equal(persisted.object, "model3d");
  assert.equal(persisted.kind, "scene3d");
  assert.deepEqual(persisted.result, task.result);
  assert.equal(JSON.stringify(persisted).includes('"buffer"'), false);
  for (const key of ["model", "preview", "video", "depth"]) assert.match(persisted.result[key].url, /^\/files\//);
  assert.equal(new Set(task.outputFiles).size, 4);
  const restored = createTaskStore({ dataDir });
  await restored.load();
  assert.deepEqual(restored.publicTask(restored.get(task.id)), store.publicTask(task));
  restored.get(task.id).completedAt = new Date(Date.now() - 3 * 86400000).toISOString();
  const cleaned = await restored.cleanup({ retentionDays: 1 });
  assert.deepEqual(cleaned, { removed: 1, filesDeleted: 4 });
  assert.deepEqual(await fsp.readdir(path.join(dataDir, "outputs")), []);
  assert.equal(restored.get(task.id), null);
});

test("同ID同kind复用，重复enqueue不覆盖原worker，异kind冲突", async (t) => {
  const { store } = await fixture(t);
  const task = store.create({ id: "model3d_idempotent", object: "model3d", kind: "model3d" });
  let release;
  let runs = 0;
  store.enqueue(task, async () => {
    runs += 1;
    await new Promise((resolve) => { release = resolve; });
    return output();
  });
  const same = store.create({ id: task.id, object: "model3d", kind: "model3d" });
  assert.equal(same, task);
  store.enqueue(same, async () => { runs += 100; return output(); });
  assert.throws(() => store.create({ id: task.id, object: "model3d", kind: "scene3d" }), { code: "task_id_conflict", status: 409 });
  release();
  await waitFor(() => task.status === "completed");
  store.enqueue(same, async () => { runs += 1000; });
  assert.equal(runs, 1);
});

test("多产物保存中失败清除已经落盘的模型，不公布半成品result", async (t) => {
  const { dataDir, store } = await fixture(t);
  const task = store.create({ id: "model3d_partial", object: "model3d" });
  store.enqueue(task, async () => {
    const result = output();
    result.artifacts.preview.buffer = undefined;
    return result;
  });
  await waitFor(() => task.status === "failed");
  await store.persistNow();
  assert.equal(task.result, null);
  assert.equal(task.file, null);
  assert.deepEqual(await fsp.readdir(path.join(dataDir, "outputs")), []);
});

test("多产物落盘期间取消不会变成完成，也不残留产物", async (t) => {
  const { dataDir, store } = await fixture(t);
  const originalWrite = fsp.writeFile;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const writing = new Promise((resolve) => { started = resolve; });
  const mocked = t.mock.method(fsp, "writeFile", async (...args) => {
    const result = await originalWrite(...args);
    if (String(args[0]).endsWith("model3d_save_cancel_model.glb")) {
      started();
      await gate;
    }
    return result;
  });
  const task = store.create({ id: "model3d_save_cancel", object: "model3d" });
  try {
    store.enqueue(task, async () => output());
    await writing;
    await store.cancel(task.id);
  } finally {
    release();
    mocked.mock.restore();
  }
  await waitFor(() => task.status === "cancelled");
  assert.equal(task.result, null);
  assert.equal(task.url, null);
  assert.deepEqual(await fsp.readdir(path.join(dataDir, "outputs")), []);
});

test("load兼容旧视频记录，未完成3D只标失败不恢复执行", async (t) => {
  const { dataDir, store } = await fixture(t);
  const video = await store.saveOutput("legacy-video", Buffer.from("video"), "mp4");
  await fsp.writeFile(path.join(dataDir, "tasks.json"), JSON.stringify({ version: 1, tasks: [
    { id: "legacy-video", status: "running", model: "legacy", createdAt: new Date().toISOString() },
    { id: "model3d_interrupted", object: "model3d", kind: "model3d", status: "running", result: null },
  ] }));
  await store.load();
  const legacy = store.publicTask(store.get("legacy-video"));
  assert.equal(legacy.object, "video");
  assert.equal(legacy.status, "completed");
  assert.equal(legacy.url, video.url);
  assert.equal(legacy.file, video.file);
  assert.equal(store.get("model3d_interrupted").status, "failed");
  assert.equal(store.get("model3d_interrupted").error, "网关在任务完成前重启");
  assert.equal(store.get("model3d_interrupted")._run, undefined);
});
