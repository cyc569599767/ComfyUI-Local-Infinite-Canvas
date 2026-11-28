import assert from "node:assert/strict";
import http from "node:http";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { before, after, test } from "node:test";
import { createGatewayApp, stopGateway } from "../src/server.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";
let root, gateway, server, url;
let ready = true;
let uploadGate = null;
let uploads = 0;
const submissions = [];
const cancellations = [];
const endpoints = ["/v1/3d/generations", "/v1/3d/scenes"];

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("等待测试状态超时");
}

before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "model3d-http-"));
  const workflowDir = path.join(root, "workflows");
  await fsp.mkdir(workflowDir);
  const entries = ["image-idol-3d", "image-moge-scene"].map((id) => ({
    id, name: id, type: "image", file: `${id}.json`,
    bindings: { seed: { node: "1", input: "seed", from: "params.seed", random: true } },
  }));
  await fsp.writeFile(path.join(workflowDir, "registry.json"), JSON.stringify({ version: 1, workflows: entries }));
  for (const entry of entries) {
    await fsp.writeFile(path.join(workflowDir, entry.file), JSON.stringify({ "1": { class_type: "Test3d", inputs: { kind: entry.id, seed: 1 } } }));
  }
  gateway = await createGatewayApp({
    comfyUrl: "http://127.0.0.1:1", comfyDir: "", comfyFrontendDir: "", comfyWorkflowsDir: "", workflowDir,
    desktopDistribution: true, scanOnStart: false, watchWorkflows: false, updateEnabled: false,
    resourcesIndexUrl: "", resourcesIndexUrlBackup: "", dataDir: path.join(root, "data"), outputDir: path.join(root, "data", "outputs"),
    requestTimeoutMs: 5000, pollIntervalMs: 5,
  });
  Object.assign(gateway.comfy, {
    systemStats: async () => ({}), objectInfo: async () => ({ Test3d: { input: { required: {} } } }), folderPaths: async () => ({}),
    uploadImage: async (_buffer, filename) => {
      uploads += 1;
      if (uploadGate) await uploadGate.promise;
      return { name: filename, subfolder: "", type: "input" };
    },
    submit: async (workflow, { signal }) => {
      const promptId = String(submissions.length + 1);
      submissions.push({ workflow, signal, promptId });
      return { promptId };
    },
    history: async (id) => {
      if (!ready) return null;
      const scene = submissions[Number(id) - 1].workflow["1"].inputs.kind === "image-moge-scene";
      const output = (filename) => ({ filename, type: "output" });
      return { status: { completed: true }, outputs: { result: {
        "3d": [output(scene ? "scene.glb" : "subject.ply")],
        images: [output("render.png"), ...(scene ? [output("depth.png")] : [])],
        videos: scene ? [] : [output("turntable.mp4")],
      } } };
    },
    view: async ({ filename }) => ({ buffer: Buffer.from(`测试产物:${filename}`), contentType: filename.endsWith("png") ? "image/png" : filename.endsWith("mp4") ? "video/mp4" : "application/octet-stream" }),
    cancel: async (id) => { cancellations.push(id); },
  });
  await gateway.setup.scan();
  server = gateway.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  uploadGate?.resolve();
  ready = true;
  if (gateway) await stopGateway(gateway);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (root) await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function form(id, asyncRequest = true) {
  const body = new FormData();
  if (asyncRequest) body.set("async", "true");
  if (id) body.set("task_id", id);
  body.set("mode", "real");
  body.set("seed", "42");
  body.set("resolution", "7");
  body.set("image", new Blob(["测试图片"], { type: "image/png" }), "input.png");
  return body;
}

async function post(endpoint, body) {
  const response = await fetch(`${url}${endpoint}`, { method: "POST", body });
  return { status: response.status, data: await response.json() };
}

async function getTask(id, headers) {
  const response = await fetch(`${url}/v1/tasks/${id}`, { headers });
  return { status: response.status, data: await response.json() };
}

async function terminal(id) {
  const result = await waitFor(async () => {
    const response = await getTask(id);
    return ["completed", "failed", "cancelled"].includes(response.data.status) && response.data;
  });
  await gateway.tasks.persistNow();
  return result;
}

for (const [index, endpoint] of endpoints.entries()) {
  test(`${endpoint} 上传后202回包前断开POST，按原ID查询仍能完成`, async () => {
    const id = `model3d_disconnect_${index}`;
    const count = submissions.length;
    const cancelCount = cancellations.length;
    const uploadCount = uploads;
    ready = false;
    uploadGate = deferred();
    const encoded = new Request(`${url}${endpoint}`, { method: "POST", body: form(id) });
    const body = Buffer.from(await encoded.arrayBuffer());
    const request = http.request(`${url}${endpoint}`, { method: "POST", headers: { "content-type": encoded.headers.get("content-type"), "content-length": body.length } });
    request.on("error", () => {});
    request.end(body);
    await waitFor(() => uploads > uploadCount);
    const reserved = await getTask(id);
    assert.equal(reserved.status, 200);
    assert.equal(reserved.data.status, "queued");
    assert.equal(gateway.tasks.get(id)._run, undefined);
    const closed = new Promise((resolve) => request.once("close", resolve));
    request.destroy();
    await closed;
    uploadGate.resolve();
    uploadGate = null;
    await waitFor(() => gateway.tasks.get(id)?.promptId);
    assert.equal(submissions.length, count + 1);
    assert.equal(submissions.at(-1).signal.aborted, false);
    assert.equal(cancellations.length, cancelCount);
    assert.equal((await getTask(id)).data.object, "model3d");
    ready = true;
    const completed = await terminal(id);
    assert.equal(completed.status, "completed", JSON.stringify(completed));
    assert.equal(completed.url, completed.result.model.url);
    assert.equal(completed.outputFiles.length, 3);
    for (const key of index ? ["model", "preview", "depth"] : ["model", "preview", "video"]) {
      const result = completed.result[key];
      assert.match(result.url, /^http:\/\//);
      const downloaded = await fetch(`${url}${new URL(result.url).pathname}`);
      assert.equal(downloaded.status, 200);
      assert.equal(await downloaded.text(), `测试产物:${result.filename}`);
    }
    assert.equal(cancellations.length, cancelCount);
    assert.equal(completed.result[index ? "resolution" : "seed"], index ? 7 : 42);
    if (!index) assert.equal(completed.result.mode, "real");
    else assert.equal(completed.result.model.format, "glb");
    const persisted = JSON.parse(await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8")).tasks.find((item) => item.id === id);
    assert.match(persisted.result.model.url, /^\/files\//);
    assert.match(persisted.result.preview.url, /^\/files\//);
    assert.equal(persisted.file, completed.file);
    const redirected = await getTask(id, { "x-forwarded-host": "canvas.example.test", "x-forwarded-proto": "https" });
    assert.equal(new URL(redirected.data.result.model.url).origin, "https://canvas.example.test");
    assert.equal(new URL(redirected.data.result.preview.url).origin, "https://canvas.example.test");
    assert.match(gateway.tasks.get(id).result.model.url, /^\/files\//);
  });
}

test("任务已建立但202回包丢失，刷新查询和同ID重提仍只执行一次", async (t) => {
  const id = "model3d_lost_response";
  const count = submissions.length;
  const cancelCount = cancellations.length;
  ready = false;
  const entered = deferred();
  const release = deferred();
  const originalPersist = gateway.tasks.persistNow;
  const mocked = t.mock.method(gateway.tasks, "persistNow", async () => {
    await originalPersist();
    entered.resolve();
    await release.promise;
  });
  const encoded = new Request(`${url}${endpoints[0]}`, { method: "POST", body: form(id) });
  const body = Buffer.from(await encoded.arrayBuffer());
  const request = http.request(`${url}${endpoints[0]}`, { method: "POST", headers: { "content-type": encoded.headers.get("content-type"), "content-length": body.length } });
  request.on("error", () => {});
  request.end(body);
  try {
    await entered.promise;
    assert.equal((await getTask(id)).data.status, "running");
    const persisted = JSON.parse(await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8"));
    assert.ok(persisted.tasks.some((task) => task.id === id));
    const closed = new Promise((resolve) => request.once("close", resolve));
    request.destroy();
    await closed;
  } finally {
    release.resolve();
    mocked.mock.restore();
  }
  const retried = await post(endpoints[0], form(id));
  assert.equal(retried.status, 202);
  assert.equal(retried.data.id, id);
  assert.equal(submissions.length, count + 1);
  assert.equal(submissions.at(-1).signal.aborted, false);
  ready = true;
  assert.equal((await terminal(id)).status, "completed");
  assert.equal(cancellations.length, cancelCount);
});

test("并发同ID提交只采样一次，202返回前持久化任务且终态重试不重排队", async () => {
  const id = "model3d_duplicate";
  const count = submissions.length;
  const uploadCount = uploads;
  ready = false;
  uploadGate = deferred();
  const pending = [post(endpoints[0], form(id)), post(endpoints[0], form(id))];
  let reused;
  void Promise.race(pending).then((reply) => { reused = reply; });
  try {
    await waitFor(() => reused);
    assert.equal(reused.status, 202);
    assert.equal(reused.data.status, "queued");
    assert.equal(uploads, uploadCount + 1);
    assert.equal(submissions.length, count);
    assert.equal(gateway.tasks.get(id)._run, undefined);
  } finally {
    uploadGate.resolve();
    uploadGate = null;
  }
  const replies = await Promise.all(pending);
  for (const reply of replies) {
    assert.equal(reply.status, 202, JSON.stringify(reply));
    assert.equal(reply.data.id, id);
    assert.ok(["queued", "running"].includes(reply.data.status));
  }
  assert.equal(submissions.length, count + 1);
  const disk = JSON.parse(await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8"));
  assert.equal(disk.tasks.filter((item) => item.id === id).length, 1);
  const collision = await post(endpoints[1], form(id));
  assert.equal(collision.status, 409);
  assert.equal(collision.data.error.code, "task_id_conflict");
  ready = true;
  const completed = await terminal(id);
  assert.equal(completed.status, "completed");
  const retried = await post(endpoints[0], form(id));
  assert.equal(retried.status, 202);
  assert.deepEqual(retried.data.result, completed.result);
  assert.equal(submissions.length, count + 1);
});

for (const [index, endpoint] of endpoints.entries()) {
  for (const uploadFails of [false, true]) {
    test(`${endpoint} 上传期间取消，上传${uploadFails ? "失败" : "完成"}后不入队也不提交`, async (t) => {
      const id = `model3d_upload_cancel_${index}_${uploadFails}`;
      const count = submissions.length;
      const uploadCount = uploads;
      const cancelCount = cancellations.length;
      const enqueue = t.mock.method(gateway.tasks, "enqueue");
      uploadGate = deferred();
      const pending = post(endpoint, form(id));
      try {
        await waitFor(() => uploads > uploadCount);
        const reserved = await getTask(id);
        assert.equal(reserved.status, 200);
        assert.equal(reserved.data.status, "queued");
        const cancelled = await post(`/v1/tasks/${id}/cancel`);
        assert.equal(cancelled.status, 200);
        assert.equal(cancelled.data.status, "cancelled");
        if (uploadFails) uploadGate.reject(new Error("取消后上传失败"));
      } finally {
        uploadGate.resolve();
        uploadGate = null;
      }
      const reply = await pending;
      assert.equal(reply.status, uploadFails ? 500 : 202);
      const task = (await getTask(id)).data;
      assert.equal(task.status, "cancelled");
      assert.equal(task.error, "任务已取消");
      assert.equal(task.promptId, null);
      assert.equal(submissions.length, count);
      assert.equal(cancellations.length, cancelCount);
      assert.equal(enqueue.mock.calls.length, 0);
      assert.equal(gateway.tasks.get(id)._run, undefined);
      const persisted = JSON.parse(await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8")).tasks.find((item) => item.id === id);
      assert.equal(persisted.status, "cancelled");
      assert.equal((await post(endpoint, form(id))).data.status, "cancelled");
      assert.equal(uploads, uploadCount + 1);
    });
  }

  test(`${endpoint} 上传失败持久化failed且可按原ID查询和复用`, async () => {
    const id = `model3d_upload_failed_${index}`;
    const count = submissions.length;
    const uploadCount = uploads;
    uploadGate = deferred();
    const pending = post(endpoint, form(id));
    try {
      await waitFor(() => uploads > uploadCount);
      assert.equal((await getTask(id)).data.status, "queued");
      uploadGate.reject(new Error("测试上传失败"));
    } finally {
      uploadGate.resolve();
      uploadGate = null;
    }
    const reply = await pending;
    assert.equal(reply.status, 500);
    const queried = await getTask(id);
    assert.equal(queried.status, 200);
    assert.equal(queried.data.status, "failed");
    assert.equal(queried.data.error, "测试上传失败");
    assert.ok(queried.data.completedAt);
    assert.equal(queried.data.promptId, null);
    assert.equal(gateway.tasks.get(id)._run, undefined);
    const persisted = JSON.parse(await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8")).tasks.find((item) => item.id === id);
    assert.equal(persisted.status, "failed");
    assert.equal(persisted.error, "测试上传失败");
    assert.equal((await post(endpoint, form(id))).data.status, "failed");
    assert.equal(uploads, uploadCount + 1);
    assert.equal(submissions.length, count);
  });
}

test("显式取消排队与运行3D任务，取消终态重提不会再次执行", async () => {
  ready = false;
  const count = submissions.length;
  const runningId = "model3d_cancel_running";
  const queuedId = "model3d_cancel_queued";
  assert.equal((await post(endpoints[0], form(runningId))).status, 202);
  assert.equal((await post(endpoints[1], form(queuedId))).status, 202);
  assert.equal(gateway.tasks.get(queuedId).status, "queued");
  assert.equal((await post(`/v1/tasks/${queuedId}/cancel`)).data.status, "cancelled");
  const response = await post(`/v1/tasks/${runningId}/cancel`);
  assert.equal(response.status, 200);
  assert.ok(["cancelling", "cancelled"].includes(response.data.status));
  const cancelled = await terminal(runningId);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.result, null);
  assert.equal(cancelled.url, null);
  assert.equal(submissions.at(-1).signal.aborted, true);
  assert.ok(cancellations.includes(cancelled.promptId));
  assert.equal(submissions.length, count + 1);
  assert.equal((await post(endpoints[0], form(runningId))).data.status, "cancelled");
  assert.equal((await post(endpoints[1], form(queuedId))).data.status, "cancelled");
  assert.equal(submissions.length, count + 1);
  assert.equal((await post("/v1/tasks/model3d_missing/cancel")).status, 404);
  ready = true;
});

for (const [index, endpoint] of endpoints.entries()) {
  test(`${endpoint} 未开启async时保留同步200响应`, async () => {
    ready = true;
    const response = await post(endpoint, form(null, false));
    assert.equal(response.status, 200, JSON.stringify(response));
    assert.equal(response.data.id, undefined);
    assert.ok(response.data.prompt_id);
    assert.match(response.data.model.url, /^http:\/\//);
    assert.ok(response.data.preview);
    assert.ok(response.data[index ? "depth" : "video"]);
    assert.equal(response.data[index ? "resolution" : "seed"], index ? 7 : 42);
  });
}

test("拒绝非法客户端任务ID，不提交工作流", async () => {
  const count = submissions.length;
  for (const id of ["../bad", "video_reuse", `model3d_${"a".repeat(101)}`]) {
    const response = await post(endpoints[0], form(id));
    assert.equal(response.status, 400);
    assert.equal(response.data.error.code, "invalid_task_id");
  }
  assert.equal(submissions.length, count);
});
