import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { before, after, test } from "node:test";
import { createMockComfyServer } from "../mock/comfyui-mock.mjs";
import { createGatewayApp, stopGateway } from "../src/server.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";
process.env.ASSISTANT_ENABLED = "0";
let root, mock, gateway, server, url;
const enqueued = [];
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "video-idempotency-"));
  const workflows = path.join(root, "workflows"); await fs.mkdir(workflows);
  await fs.copyFile(new URL("./fixtures/mock-video.json", import.meta.url), path.join(workflows, "mock-video.json"));
  await fs.writeFile(path.join(workflows, "registry.json"), JSON.stringify({ version: 1, workflows: [{ id: "video-h3-t2v", name: "video-h3-t2v", type: "video", file: "mock-video.json", bindings: { prompt: { node: "6", input: "text" } } }] }));
  mock = createMockComfyServer({ port: 0, delayMs: 20, quiet: true }); await mock.start();
  gateway = await createGatewayApp({ comfyUrl: mock.url, workflowDir: workflows, dataDir: path.join(root, "data"), outputDir: path.join(root, "output"), scanOnStart: false, watchWorkflows: false, updateEnabled: false, resourcesIndexUrl: "", resourcesIndexUrlBackup: "", desktopDistribution: true, requestTimeoutMs: 10000, videoTimeoutMs: 10000, pollIntervalMs: 20 });
  gateway.setup.setRuntimeProblemProvider(() => []); await gateway.setup.scan();
  gateway.tasks.enqueue = (task, run) => { if (task.status === "queued" && !task._run) { task._run = run; enqueued.push(task.id); } };
  server = gateway.app.listen(0, "127.0.0.1"); await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  for (const item of gateway?.tasks.list() || []) { const task = gateway.tasks.get(item.id); delete task._run; if (task.status === "queued") task.status = "cancelled"; }
  if (gateway) await stopGateway({ ...gateway, server });
  await mock?.stop();
  if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
async function send(id, options = {}) {
  const body = new FormData(); body.set("task_id", id); body.set("model", options.model || "video-h3-t2v"); body.set("prompt", "窗边翻书"); body.set("seconds", "12"); body.set("size", "1280x720"); body.set("mode", "text");
  const response = await fetch(url + "/v1/videos", { method: "POST", body, signal: options.signal });
  return { status: response.status, data: await response.json() };
}

test("视频声明客户端 ID 能力，并发相同 ID 仅入队一次且快照已落盘", async () => {
  assert.deepEqual(await (await fetch(url + "/v1/videos/capabilities")).json(), { clientTaskId: true, lipSync: 1 });
  const id = "video_same";
  const responses = await Promise.all([send(id), send(id)]);
  for (const result of responses) { assert.ok([200, 202].includes(result.status), JSON.stringify(result)); assert.equal(result.data.id, id); }
  assert.equal(enqueued.filter((value) => value === id).length, 1);
  const task = gateway.tasks.get(id); assert.equal(task.request.seconds, "12"); assert.equal(task.model, "video-h3-t2v");
  const saved = JSON.parse(await fs.readFile(path.join(root, "data", "tasks.json"), "utf8"));
  assert.equal(saved.tasks.find((item) => item.id === id).request.seconds, "12");
  const read = await (await fetch(`${url}/v1/videos/${id}`)).json(); assert.equal(read.id, id); assert.equal(read.status, "queued");
  assert.equal(enqueued.filter((value) => value === id).length, 1);
});

test("错误 ID 和跨类型冲突不生成；预留后校验失败可通过 GET 查失败", async () => {
  assert.equal((await send("../bad")).status, 400);
  gateway.tasks.create({ id: "video_conflict", object: "image", kind: "image_generation" });
  assert.equal((await send("video_conflict")).status, 409);
  const failed = await send("video_bad_model", { model: "missing-video" }); assert.ok(failed.status >= 400);
  const read = await (await fetch(url + "/v1/videos/video_bad_model")).json(); assert.equal(read.status, "failed");
  assert.equal((await send("video_bad_model")).data.status, "failed");
  assert.equal(enqueued.includes("video_bad_model"), false);
});

test("准备期明确取消阻止入队，重发同 ID 仍返回 cancelled", async () => {
  const id = "video_cancel_preparing";
  const persist = gateway.tasks.persistNow;
  let entered, release;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  let intercepted = false;
  gateway.tasks.persistNow = async (...args) => { if (args[0]?.strict && gateway.tasks.get(id) && !intercepted) { intercepted = true; entered(); await gate; } return persist(...args); };
  try {
    const submission = send(id); await waiting;
    const response = await fetch(`${url}/v1/videos/${id}/cancel`, { method: "POST" });
    assert.equal((await response.json()).status, "cancelled");
    release(); const created = await submission; assert.equal(created.data.status, "cancelled");
    assert.equal(enqueued.includes(id), false);
    assert.equal((await send(id)).data.status, "cancelled");
  } finally { release(); gateway.tasks.persistNow = persist; }
});

test("提交响应断开不取消后台任务，后续只 GET 仍找到同 ID", async () => {
  const id = "video_disconnected";
  const persist = gateway.tasks.persistNow;
  let entered, release;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  let intercepted = false;
  gateway.tasks.persistNow = async (...args) => { if (args[0]?.strict && gateway.tasks.get(id) && !intercepted) { intercepted = true; entered(); await gate; } return persist(...args); };
  const controller = new AbortController();
  const enqueue = gateway.tasks.enqueue;
  let finished;
  const completion = new Promise((resolve) => { finished = resolve; });
  gateway.tasks.enqueue = (task, run) => { const result = enqueue(task, run); if (task.id === id) finished(); return result; };
  try {
    const submission = send(id, { signal: controller.signal }).catch((cause) => cause); await waiting;
    controller.abort(); await submission; release();
    const read = await (await fetch(`${url}/v1/videos/${id}`)).json();
    assert.equal(read.id, id); assert.equal(read.status, "queued");
    assert.notEqual(gateway.tasks.get(id).status, "cancelled");
    await completion;
    assert.equal(enqueued.filter((value) => value === id).length, 1);
  } finally { release(); gateway.tasks.persistNow = persist; gateway.tasks.enqueue = enqueue; }
});
