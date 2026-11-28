import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createTaskStore } from "../src/tasks.js";

async function fixture(t) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gateway-tasks-test-"));
  const store = createTaskStore({ dataDir, publicBaseUrl: "http://127.0.0.1:8190" });
  t.after(async () => {
    // 内存终态先于原子写入完成；清理前排空持久化队列，避免写入与删目录竞态。
    await store.persistNow();
    await fsp.rm(dataDir, { recursive: true, force: true });
  });
  return { dataDir, store };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("timed out waiting for task state");
}

async function waitForPersistedStatus(dataDir, id, status, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const persisted = JSON.parse(await fsp.readFile(path.join(dataDir, "tasks.json"), "utf8"));
      if (persisted.tasks.find((task) => task.id === id)?.status === status) return;
    } catch {
      // The previous atomic snapshot may not include the terminal state yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for persisted status ${status}`);
}

function cancelledError() {
  return Object.assign(new Error("aborted"), { code: "cancelled" });
}

test("Chinese semantic output names preserve content and never overwrite duplicate IDs", async t => {
  const {dataDir,store}=await fixture(t);
  const first=await store.saveOutput("task-1",Buffer.from("old"),"png","陆明/蓝衣:%date%");
  const second=await store.saveOutput("task-1",Buffer.from("new"),"png","陆明/蓝衣:%date%");
  assert.equal(path.dirname(first.file),path.join(dataDir,"outputs"));
  assert.match(path.basename(first.file),/^陆明_蓝衣__date__task-1\.png$/);
  assert.notEqual(first.file,second.file);
  assert.equal(await fsp.readFile(first.file,"utf8"),"old");
  assert.equal(await fsp.readFile(second.file,"utf8"),"new");
  assert.equal(decodeURIComponent(first.url.split('/').at(-1)),path.basename(first.file));
  const plain=await store.saveOutput("legacy-id",Buffer.from("plain"),"mp4");
  assert.equal(path.basename(plain.file),"legacy-id.mp4");
});

test("video task persists semantic name without changing task identity", async t=>{
 const {dataDir,store}=await fixture(t);const task=store.create({model:"test"});const id=task.id;
 store.enqueue(task,async()=>({buffer:Buffer.from("video"),ext:"mp4",assetName:"灯塔重逢-视频"}));
 await waitFor(()=>task.status==="completed");
 await waitForPersistedStatus(dataDir,id,"completed");
 assert.equal(task.id,id);assert.ok(decodeURIComponent(task.url).includes("灯塔重逢-视频_"));
});

test("cancelling a queued task releases its run handles and persists immediately", async (t) => {
  const { dataDir, store } = await fixture(t);
  const blocker = store.create({ model: "test" });
  let releaseBlocker;
  store.enqueue(blocker, () => new Promise((resolve) => {
    releaseBlocker = resolve;
  }));
  const queued = store.create({ model: "test" });
  let queuedRuns = 0;
  store.enqueue(queued, async () => {
    queuedRuns += 1;
  });
  assert.equal(typeof queued._run, "function");

  const result = await store.cancel(queued.id);
  assert.equal(result.status, "cancelled");
  assert.equal(queued._run, undefined);
  assert.equal(queued._controller, undefined);
  assert.equal(queuedRuns, 0);
  const persisted = JSON.parse(await fsp.readFile(path.join(dataDir, "tasks.json"), "utf8"));
  assert.equal(persisted.tasks.find((task) => task.id === queued.id).status, "cancelled");

  releaseBlocker({ buffer: Buffer.from("video"), ext: "mp4" });
  await waitFor(() => blocker.status === "completed");
});

test("cancelling a running task exposes cancelling until the run settles", async (t) => {
  const { dataDir, store } = await fixture(t);
  const task = store.create({ model: "test" });
  store.enqueue(task, (current, onProgress, signal) => {
    onProgress({ promptId: "prompt-running" });
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(cancelledError()), { once: true });
    });
  });
  let releaseCancel;
  const pending = store.cancel(task.id, {
    cancel: () => new Promise((resolve) => {
      releaseCancel = resolve;
    }),
  });
  assert.equal(task.status, "cancelling");
  releaseCancel();
  await pending;
  await waitFor(() => task.status === "cancelled");
  await waitForPersistedStatus(dataDir, task.id, "cancelled");
  assert.equal(task.error, "aborted");
});

test("歌曲保存快照期间接受取消后不得完成，保留文件且重载不复活", async (t) => {
  for (const failure of ["none", "saving", "cancelled"]) {
    await t.test(`写盘故障：${failure}`, async (t) => {
      const { dataDir, store } = await fixture(t);
      const task = store.create({ id: `song_cancel_saving_${failure}`, object: "audio", kind: "song_studio" });
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const write = fsp.writeFile;
      const snapshots = [];
      let blocked = false, writeFailures = 0;
      const mocked = t.mock.method(fsp, "writeFile", async (file, data, ...args) => {
        if (String(file).startsWith(path.join(dataDir, "tasks.json."))) {
          const snapshot = JSON.parse(data).tasks.find((item) => item.id === task.id);
          snapshots.push(snapshot);
          if (!blocked && snapshot?.file && snapshot.status === "running" && snapshot.phase === "saving") {
            blocked = true;
            entered.resolve();
            await release.promise;
            if (failure === "saving") {
              writeFailures++;
              throw Object.assign(new Error("mock 保存快照磁盘已满"), { code: "ENOSPC" });
            }
          }
          if (failure === "cancelled" && snapshot?.status === "cancelled") {
            writeFailures++;
            throw Object.assign(new Error("mock 取消终态磁盘已满"), { code: "ENOSPC" });
          }
        }
        return write(file, data, ...args);
      });
      let runs = 0;
      const result = { seed: 0, format: "mp3" };
      store.enqueue(task, async () => {
        runs++;
        return { buffer: Buffer.from("完整歌曲"), ext: "mp3", mimeType: "audio/mpeg", promptId: "song-saved-prompt", result };
      });
      try {
        await entered.promise;
        assert.equal(await fsp.readFile(task.file, "utf8"), "完整歌曲");
        const savedFile = task.file;
        const cancelled = await store.cancel(task.id);
        assert.equal(cancelled.status, "cancelling");
        assert.equal(cancelled.completedAt, null);
        assert.equal(task._controller.signal.aborted, true);
        // 模拟取消接口的严格屏障，排在被阻塞的 saving 快照后。
        const cancellationPersisted = store.persistNow({ strict: true });
        release.resolve();
        await cancellationPersisted;
        await waitFor(() => !task._run);
        await store.persistNow();
        assert.equal(task.status, "cancelled");
        assert.equal(store.publicTask(task).phase, "cancelled");
        assert.ok(task.completedAt);
        assert.equal(task.file, savedFile);
        assert.deepEqual(task.outputFiles, [savedFile]);
        assert.deepEqual(task.result, result);
        assert.equal(task.promptId, "song-saved-prompt");
        assert.equal(store.contentPath(task.id), savedFile);
        assert.equal(await fsp.readFile(savedFile, "utf8"), "完整歌曲");
        assert.equal(snapshots.some((snapshot) => snapshot?.status === "completed"), false);
        assert.equal(writeFailures > 0, failure !== "none");
        const restored = createTaskStore({ dataDir });
        await restored.load();
        const recovered = restored.get(task.id);
        assert.equal(recovered.status, failure === "cancelled" ? "failed" : "cancelled");
        assert.equal(recovered.file, savedFile);
        assert.equal(recovered.url, task.url);
        assert.deepEqual(recovered.outputFiles, [savedFile]);
        assert.deepEqual(recovered.result, result);
        assert.equal(recovered.promptId, task.promptId);
        restored.enqueue(recovered, () => assert.fail("取消任务重载不能重新采样"));
        store.enqueue(task, () => assert.fail("取消任务不能重新采样"));
        assert.equal(runs, 1);
      } finally {
        release.resolve();
        await waitFor(() => !task._run);
        await store.persistNow();
        mocked.mock.restore();
        await store.persistNow({ strict: true });
      }
      const recovered = createTaskStore({ dataDir });
      await recovered.load();
      assert.equal(recovered.get(task.id).status, "cancelled", "磁盘恢复后取消终态可持久化");
      assert.equal(await fsp.readFile(recovered.get(task.id).file, "utf8"), "完整歌曲");
    });
  }
});

test("提示词结果仅存JSON，完成后load不依赖视频文件，视频仍检查文件", async (t) => {
  const { dataDir, store } = await fixture(t);
  const result = { prompt: "黄昏街道", mode: "文生视频(T2VA)", duration: 6 };
  const task = store.create({ id: "optimize_json", object: "prompt_optimization" });
  store.enqueue(task, async () => result);
  await waitFor(() => task.status === "completed");
  const missingVideo = store.create({ id: "missing_video" });
  missingVideo.status = "completed";
  await store.persistNow();
  const recovered = createTaskStore({ dataDir });
  await recovered.load();
  assert.equal(recovered.get(task.id).status, "completed");
  assert.deepEqual(recovered.get(task.id).result, result);
  assert.equal(recovered.get(task.id).file, null);
  assert.deepEqual(await fsp.readdir(path.join(dataDir, "outputs")), []);
  assert.equal(recovered.get(missingVideo.id).status, "failed");
  assert.equal(recovered.get(missingVideo.id).error, "输出文件不存在");
});

test("提示词执行忽略signal并迟到成功时，任务仍保持cancelled且不保存result", async (t) => {
  const { dataDir, store } = await fixture(t);
  const task = store.create({ id: "optimize_late", object: "prompt_optimization" });
  let finish;
  store.enqueue(task, () => new Promise((resolve) => { finish = resolve; }));
  await store.cancel(task.id);
  finish({ prompt: "不应落盘", mode: "文生视频(T2VA)", duration: 6 });
  await waitFor(() => task.status === "cancelled");
  await store.persistNow();
  assert.equal(task.result, null);
  assert.equal(task._run, undefined);
  assert.doesNotMatch(await fsp.readFile(path.join(dataDir, "tasks.json"), "utf8"), /不应落盘/);
});

test("提示词预留取消不复活，load保留待确认取消而不重提优化", async (t) => {
  const { dataDir, store } = await fixture(t);
  const reserved = store.create({ id: "optimize_reserved", object: "prompt_optimization" });
  await store.cancel(reserved.id);
  store.enqueue(reserved, () => assert.fail("取消的预留任务不可执行"));
  assert.equal(store.create({ id: reserved.id, object: "prompt_optimization" }), reserved);
  assert.equal(reserved.status, "cancelled");
  assert.equal(reserved._run, undefined);
  for (const status of ["queued", "running", "cancelling", "completed"]) {
    const task = store.create({ id: `optimize_${status}`, object: "prompt_optimization" });
    task.status = status;
  }
  await store.persistNow();
  const recovered = createTaskStore({ dataDir });
  await recovered.load();
  assert.equal(recovered.get(reserved.id).status, "cancelled");
  for (const status of ["queued", "running", "completed"]) {
    const task = recovered.get(`optimize_${status}`);
    assert.equal(task.status, "failed");
    assert.equal(task.error, status === "completed" ? "提示词结果不存在" : "网关在任务完成前重启");
  }
  const cancelling = recovered.get("optimize_cancelling");
  assert.equal(cancelling.status, "cancelling");
  assert.equal(cancelling.cancelFailed, true);
  assert.equal(cancelling.completedAt, null);
  assert.match(cancelling.error, /取消尚未确认/);
  recovered.enqueue(cancelling, () => assert.fail("恢复取消状态不能重新执行优化"));
  const missingId = await recovered.cancel(cancelling.id, { cancel: () => assert.fail("未知ID不可中断其他任务") });
  assert.equal(missingId.status, "cancelling");
  assert.equal(missingId.cancelFailed, true);
  assert.match(missingId.error, /未知 promptId/);
  assert.equal(missingId.completedAt, null);
});

test("提示词取消失败持久恢复后可再次停止，重试合并且不重新运行优化", async (t) => {
  const { dataDir, store } = await fixture(t);
  const task = store.create({ id: "optimize_retry_cancel", object: "prompt_optimization" });
  let runs = 0;
  store.enqueue(task, (_task, onProgress, signal) => {
    runs += 1;
    onProgress({ promptId: "prompt-retry" });
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(Object.assign(new Error("私密上游内容"), {
        code: "prompt_optimize_cancel_failed",
      })), { once: true });
    });
  });
  await store.cancel(task.id);
  await waitFor(() => task.cancelFailed && !task._controller);
  await store.persistNow();
  const failed = store.publicTask(task);
  assert.equal(failed.status, "cancelling");
  assert.equal(failed.cancelFailed, true);
  assert.equal(failed.completedAt, null);
  assert.equal(failed.promptId, "prompt-retry");
  assert.doesNotMatch(JSON.stringify(failed), /私密上游内容/);
  const recovered = createTaskStore({ dataDir });
  await recovered.load();
  assert.deepEqual(recovered.publicTask(recovered.get(task.id)), failed);
  recovered.enqueue(recovered.get(task.id), () => assert.fail("不得重新运行优化"));
  const rejected = await recovered.cancel(task.id, { cancel: async (id) => {
    assert.equal(id, "prompt-retry");
    throw new Error("私密重试内容");
  } });
  assert.equal(rejected.status, "cancelling");
  assert.equal(rejected.cancelFailed, true);
  assert.equal(rejected.completedAt, null);
  assert.doesNotMatch(JSON.stringify(rejected), /私密重试内容/);
  assert.deepEqual(await recovered.cleanup({ maxTasks: 1, retentionDays: 1 }), { removed: 0, filesDeleted: 0 });
  let finishCancel;
  let cancelCalls = 0;
  const comfy = { cancel: (id) => {
    assert.equal(id, "prompt-retry");
    cancelCalls += 1;
    return new Promise((resolve) => { finishCancel = resolve; });
  } };
  const first = recovered.cancel(task.id, comfy);
  const second = recovered.cancel(task.id, comfy);
  await waitFor(() => Boolean(finishCancel));
  assert.equal(recovered.get(task.id).status, "cancelling");
  assert.equal(recovered.get(task.id).completedAt, null);
  finishCancel();
  const [cancelled, repeated] = await Promise.all([first, second]);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancelFailed, false);
  assert.ok(cancelled.completedAt);
  assert.equal(cancelled.result, null);
  assert.deepEqual(repeated, cancelled);
  assert.equal(cancelCalls, 1);
  assert.equal(runs, 1);
  const disk = JSON.parse(await fsp.readFile(path.join(dataDir, "tasks.json"), "utf8"));
  assert.deepEqual(disk.tasks.find((item) => item.id === task.id), JSON.parse(JSON.stringify(cancelled)));
});

test("a downstream cancellation failure becomes failed instead of false cancelled", async (t) => {
  const { dataDir, store } = await fixture(t);
  const task = store.create({ model: "test" });
  store.enqueue(task, (current, onProgress, signal) => {
    onProgress({ promptId: "prompt-failure" });
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(cancelledError()), { once: true });
    });
  });

  await assert.rejects(
    store.cancel(task.id, {
      cancel: async () => {
        throw new Error("injected downstream failure");
      },
    }),
    /injected downstream failure/,
  );
  await waitForPersistedStatus(dataDir, task.id, "failed");
  assert.equal(task.status, "failed");
  assert.match(task.error, /任务取消失败.*injected downstream failure/);
  const persisted = JSON.parse(await fsp.readFile(path.join(dataDir, "tasks.json"), "utf8"));
  assert.equal(persisted.tasks.find((item) => item.id === task.id).status, "failed");
});
