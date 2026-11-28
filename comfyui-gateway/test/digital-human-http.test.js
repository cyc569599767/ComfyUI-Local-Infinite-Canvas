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
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "dh-http-"));
  const workflows = path.join(root, "workflows"); await fs.mkdir(workflows);
  await fs.copyFile(new URL("./fixtures/mock-video.json", import.meta.url), path.join(workflows, "video.json"));
  await fs.writeFile(path.join(workflows, "registry.json"), JSON.stringify({ version: 1, workflows: [{ id: "video-hyperflow-ref2va-6p2", name: "video-hyperflow-ref2va-6p2", type: "video", file: "video.json", bindings: { prompt: { node: "6", input: "text" } } }] }));
  mock = createMockComfyServer({ port: 0, delayMs: 50, quiet: true }); await mock.start();
  gateway = await createGatewayApp({ comfyUrl: mock.url, workflowDir: workflows, dataDir: path.join(root, "data"), outputDir: path.join(root, "output"), scanOnStart: false, watchWorkflows: false, updateEnabled: false, resourcesIndexUrl: "", resourcesIndexUrlBackup: "", desktopDistribution: true, requestTimeoutMs: 10000, videoTimeoutMs: 10000, pollIntervalMs: 20 });
  gateway.setup.setRuntimeProblemProvider(() => []); await gateway.setup.scan();
  server = gateway.app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { if (gateway) await stopGateway({ ...gateway, server }); await mock?.stop(); if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
function form(id) {
  const value = new FormData(); value.set("job", JSON.stringify({ id, size: "480x864", ratio: "9:16", resolution: 480, segments: [0, 1].map((i) => ({ id: `s${i}`, seconds: 2, prompt: `镜头${i}人物说话` })) }));
  value.set("image", new Blob(["image"], { type: "image/png" }), "image.png"); value.set("audio", new Blob(["audio"], { type: "audio/wav" }), "audio.wav"); return value;
}
test("真实HTTP整批提交断开页面仍推进两镜，GET/重复ID不追加子任务", async () => {
  assert.deepEqual(await (await fetch(url + "/api/digital-human/capabilities")).json(), { backgroundBatch: 1 });
  const response = await fetch(url + "/api/digital-human/jobs", { method: "POST", body: form("dh_http") });
  assert.equal(response.status, 202); const created = await response.json(); assert.equal(created.id, "dh_http");
  const deadline = Date.now() + 15000;
  // 直接观察后端对象而不是请求页面接口；证明调度不靠页面继续GET。
  while (!["failed", "completed"].includes(gateway.digitalHumanJobs.get("dh_http").status)) { assert.ok(Date.now() < deadline); await new Promise((r) => setTimeout(r, 20)); }
  const job = await (await fetch(url + "/api/digital-human/jobs/dh_http")).json();
  assert.equal(job.status, "completed", JSON.stringify(job));
  assert.equal(gateway.tasks.list().length, 2);
  for (const s of job.segments) {
    const video = await (await fetch(`${url}/v1/videos/${s.taskId}`)).json(); assert.equal(video.status, "completed"); assert.ok(video.url);
    assert.equal(gateway.tasks.get(s.taskId).request.audios.length, 1); assert.equal(gateway.tasks.get(s.taskId).request.images.length, 1);
  }
  await fetch(url + "/api/digital-human/jobs", { method: "POST", body: form("dh_http") }); assert.equal(gateway.tasks.list().length, 2);
});
