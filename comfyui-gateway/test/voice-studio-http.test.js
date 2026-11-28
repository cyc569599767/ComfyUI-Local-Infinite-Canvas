import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { createGatewayApp, stopGateway } from "../src/server.js";
import { VOICE_LANGUAGES, VOICE_LIMITS, VOICE_MODELS } from "../src/voice-studio.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";
let root, gateway, server, base;
let ready = true, failure = false, cancelFailure = false, uploads = 0, referenceSeconds = 3;
let capabilitiesGate = null;
const submissions = [], cancellations = [], provenance = [];
const capabilities = () => ({ supported: true, localOnly: true, design: { available: true, model: VOICE_MODELS.design, problems: [] }, clone: { available: true, model: VOICE_MODELS.clone, problems: [] }, asr: { available: true, problems: [] }, languages: [...VOICE_LANGUAGES], limits: { ...VOICE_LIMITS } });
let availability = capabilities();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn) {
  for (let i = 0; i < 500; i++) { const result = await fn(); if (result) return result; await pause(10); }
  throw new Error("mock 任务等待超时");
}
const get = async (id) => (await fetch(`${base}/v1/audio/voice/tasks/${id}`)).json();
const terminal = (id) => until(async () => { const task = await get(id); return ["completed", "cancelled", "failed"].includes(task.status) && task; });
function form(id, extra = {}, audio = false) {
  const body = new FormData();
  const fields = audio ? { task_id: id, mode: "clone", input: "克隆新文案", consent: "true", ...extra } : { task_id: id, mode: "design", input: "测试朗读", voice_description: "温暖清晰", ...extra };
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  if (audio) body.set("audios", new Blob(["mock audio"], { type: "audio/wav" }), "voice.wav");
  return body;
}
const post = (id, extra = {}, audio = false) => fetch(`${base}/v1/audio/voice/tasks`, { method: "POST", body: form(id, extra, audio) });
const cancel = (id) => fetch(`${base}/v1/audio/voice/tasks/${id}/cancel`, { method: "POST" });

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-http-"));
  const workflowDir = path.join(root, "workflows");
  await fs.mkdir(workflowDir);
  await fs.writeFile(path.join(workflowDir, "registry.json"), '{"version":1,"workflows":[]}');
  const comfy = {
    baseUrl: () => "http://127.0.0.1:1",
    uploadImage: async () => {
      uploads++;
      const snapshot = JSON.parse(await fs.readFile(path.join(root, "data", "tasks.json"), "utf8"));
      assert.ok(snapshot.tasks.some((task) => task.kind === "voice_studio" && task.request?.consent));
      return { name: "uploaded.wav", type: "input" };
    },
    submit: async (graph, options) => {
      const snapshot = JSON.parse(await fs.readFile(path.join(root, "data", "tasks.json"), "utf8"));
      assert.ok(snapshot.tasks.some((task) => task.id === options.requestId));
      submissions.push({ graph, options });
      return { promptId: `voice-prompt-${submissions.length}` };
    },
    history: async () => !ready ? null : failure ? { status: { status_str: "error", messages: [["execution_error", { exception_message: "mock 生成失败" }]] } } : { status: { completed: true }, outputs: { "47": { audio: [{ filename: "result.flac", type: "output" }] } } },
    view: async () => ({ buffer: Buffer.from("fLaC mock"), contentType: "audio/flac" }),
    cancel: async (id) => { assert.ok(id.startsWith("voice-prompt-")); cancellations.push(id); if (cancelFailure) throw new Error("mock 定向取消失败"); },
    freeMemory: async () => {},
  };
  gateway = await createGatewayApp({ comfyUrl: "http://127.0.0.1:1", comfyDir: "", comfyFrontendDir: "", comfyWorkflowsDir: "", workflowDir, desktopDistribution: true, scanOnStart: false, watchWorkflows: false, updateEnabled: false, resourcesIndexUrl: "", resourcesIndexUrlBackup: "", dataDir: path.join(root, "data"), outputDir: path.join(root, "data", "outputs"), requestTimeoutMs: 5000, pollIntervalMs: 5, launcherConfigPath: path.join(root, "no-launcher.json"),
    voiceStudio: { comfy, checkCapabilities: async () => { if (capabilitiesGate) await capabilitiesGate; return availability; }, probe: async () => ({ streams: [{ codec_type: "audio", codec_name: "pcm_s16le", duration: referenceSeconds }], format: { duration: referenceSeconds, format_name: "wav" } }) },
  });
  const register = comfy.registerGeneratedOutput;
  comfy.registerGeneratedOutput = async (entry) => { provenance.push(entry); return register(entry); };
  server = gateway.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
  gateway.config.publicBaseUrl = base;
});
after(async () => {
  ready = true;
  if (gateway) await stopGateway(gateway);
  if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("HTTP 能力与 schema，音频结果落盘及可查询", async () => {
  const result = await (await fetch(`${base}/api/voice-studio/capabilities`)).json();
  assert.equal(result.supported, true);
  assert.deepEqual(result.limits, VOICE_LIMITS);
  const before = submissions.length;
  const response = await post("audio_design", { params: '{"seed":321}' });
  assert.equal(response.status, 202);
  const accepted = await response.json();
  assert.equal(accepted.object, "audio");
  assert.equal(accepted.kind, "voice_studio");
  assert.equal(accepted.model, VOICE_MODELS.design);
  const task = await terminal(accepted.id);
  assert.equal(task.status, "completed", JSON.stringify(task));
  assert.equal(task.phase, "completed");
  assert.equal(task.mimeType, "audio/flac");
  assert.equal(task.request.seed, 321);
  assert.equal(task.result.seed, 321);
  assert.match(task.url, /\.flac$/);
  assert.equal(submissions.length, before + 1);
  const file = await fetch(task.url);
  assert.equal(file.status, 200);
  assert.match(file.headers.get("content-type"), /audio\/(?:x-)?flac/);
  assert.equal((await file.arrayBuffer()).byteLength, task.bytes);
  assert.equal(submissions.at(-1).options.requestId, task.id);
  assert.equal(provenance.at(-1).requestId, task.id);
  assert.equal(provenance.at(-1).promptId, task.promptId);
  for (const extra of [{ workflow: "../../any.json" }, { params: '{"seed":-1}' }, { model: "untrusted" }]) assert.equal((await post("audio_invalid", extra)).status, 400);
  assert.equal((await fetch(`${base}/v1/audio/voice/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 415);
});

test("HTTP 克隆 auto/manual/x-vector 与 ASR 能力门禁", async () => {
  const before = uploads;
  for (const mode of ["auto", "manual", "x-vector"]) {
    const id = `audio_clone_${mode}`;
    const response = await post(id, { transcript_mode: mode, ...(mode === "manual" ? { ref_text: "参考音频的真正原文" } : {}) }, true);
    assert.equal(response.status, 202, await response.text());
    assert.equal((await terminal(id)).status, "completed");
    const graph = submissions.at(-1).graph;
    assert.equal(Boolean(graph["40"]), mode === "auto");
    assert.equal(graph["42"].inputs.x_vector_only, mode === "x-vector");
  }
  assert.equal(uploads, before + 3);
  availability = { ...capabilities(), asr: { available: false, problems: ["缺少 SenseVoiceSmall"] } };
  const uploadBefore = uploads;
  assert.equal((await post("audio_asr_missing", {}, true)).status, 503);
  assert.equal(uploads, uploadBefore);
  assert.equal((await post("audio_manual_no_asr", { transcript_mode: "manual", ref_text: "已有真实原文" }, true)).status, 202);
  assert.equal((await terminal("audio_manual_no_asr")).status, "completed");
  availability = capabilities();
});

test("媒体删除按音频 taskId 查到登记产物，失效后查询不恢复 URL", async () => {
  await post("audio_deletion");
  await terminal("audio_deletion");
  const task = gateway.tasks.get("audio_deletion");
  await until(() => !task._run);
  const response = await fetch(`${base}/api/media/delete-plan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: [{ taskId: task.id }] }) });
  assert.equal(response.status, 200);
  const plan = await response.json();
  assert.ok(plan.files.some((file) => file.path === task.file));
  await gateway.tasks.markArtifactsDeleted([task.file]);
  const deleted = await get(task.id);
  assert.equal(deleted.url, null);
  assert.equal(deleted.artifactDeleted, true);
  assert.equal(deleted.error, "artifact_deleted");
  const before = submissions.length;
  assert.equal((await post(task.id)).status, 202);
  assert.equal(submissions.length, before);
});

test("同 ID 并发 reserve 在上传之前生效，刷新查询/重试不重采样", async () => {
  ready = false;
  const before = submissions.length, uploaded = uploads;
  const replies = await Promise.all([post("audio_idempotent", {}, true), post("audio_idempotent", {}, true)]);
  assert.ok(replies.every((reply) => reply.status === 202));
  await until(() => submissions.length > before);
  assert.equal(uploads, uploaded + 1);
  assert.equal(submissions.length, before + 1);
  assert.equal((await get("audio_idempotent")).status, "running");
  assert.equal((await post("audio_idempotent", {}, true)).status, 202);
  assert.equal(submissions.length, before + 1);
  ready = true;
  const finished = await terminal("audio_idempotent");
  assert.equal(finished.status, "completed");
  const same = await (await post("audio_idempotent", {}, true)).json();
  assert.equal(same.request.seed, finished.request.seed);
  assert.equal(uploads, uploaded + 1);
  assert.equal(submissions.length, before + 1);
});

test("提交回包前断连不取消；持久化后后台继续执行", async () => {
  const before = submissions.length, cancelled = cancellations.length;
  let release;
  capabilitiesGate = new Promise((resolve) => { release = resolve; });
  const boundary = "voice-fixture-boundary";
  const fields = { task_id: "audio_disconnected", mode: "design", input: "断连仍继续", voice_description: "清晰" };
  const body = Object.entries(fields).map(([key, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`).join("") + `--${boundary}--\r\n`;
  const request = http.request(`${base}/v1/audio/voice/tasks`, { method: "POST", headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": Buffer.byteLength(body) } });
  request.on("error", () => {});
  request.end(body);
  try {
    await until(() => gateway.tasks.get("audio_disconnected"));
    await gateway.tasks.persistNow({ strict: true });
    request.destroy();
    assert.equal(submissions.length, before);
  } finally { capabilitiesGate = null; release(); }
  assert.equal((await terminal("audio_disconnected")).status, "completed");
  assert.equal(cancellations.length, cancelled);
  assert.equal(submissions.length, before + 1);
});

test("只取消自身任务，排队取消不上传，完成后取消返回真实状态", async () => {
  ready = false;
  const before = submissions.length, cancelled = cancellations.length, uploadBefore = uploads;
  await post("audio_running");
  await until(() => submissions.length > before);
  const prompt = gateway.tasks.get("audio_running").promptId;
  await post("audio_queued", {}, true);
  assert.equal((await (await cancel("audio_queued")).json()).status, "cancelled");
  assert.equal(uploads, uploadBefore);
  assert.equal(cancellations.length, cancelled);
  const response = await (await cancel("audio_running")).json();
  assert.ok(["cancelling", "cancelled"].includes(response.status));
  assert.equal((await terminal("audio_running")).status, "cancelled");
  assert.deepEqual(cancellations.slice(cancelled), [prompt]);
  ready = true;
  assert.equal((await (await cancel("audio_design")).json()).status, "completed");
  assert.equal(submissions.length, before + 1);
});

test("取消失败不伪报 cancelled，生成失败可查询", async () => {
  ready = false;
  cancelFailure = true;
  const before = submissions.length;
  await post("audio_cancel_failure");
  await until(() => submissions.length > before);
  await cancel("audio_cancel_failure");
  const failed = await terminal("audio_cancel_failure");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /取消.*失败/);
  cancelFailure = false;
  ready = true;
  failure = true;
  await post("audio_generate_failure");
  assert.equal((await terminal("audio_generate_failure")).status, "failed");
  failure = false;
});

test("任务种类隔离：不读取/取消其他任务，视频接口不接管音频", async () => {
  gateway.tasks.create({ id: "audio_other_kind", object: "image", kind: "image", model: "fixture" });
  assert.equal((await post("audio_other_kind")).status, 409);
  assert.equal((await fetch(`${base}/v1/audio/voice/tasks/audio_other_kind`)).status, 404);
  assert.equal((await cancel("audio_other_kind")).status, 404);
  assert.equal(gateway.tasks.get("audio_other_kind").status, "queued");
  for (const [suffix, method] of [["", "GET"], ["/content", "GET"], ["/recover", "POST"], ["/cancel", "POST"]]) assert.equal((await fetch(`${base}/v1/videos/audio_design${suffix}`, { method })).status, 404);
  await gateway.tasks.cancel("audio_other_kind");
});

test("上传限制、探针拒绝和持久化失败均不上传或执行", async () => {
  const submitted = submissions.length, uploaded = uploads;
  const duplicate = form("audio_duplicate_file", {}, true);
  duplicate.append("audios", new Blob(["第二份音频"]), "second.wav");
  assert.equal((await fetch(`${base}/v1/audio/voice/tasks`, { method: "POST", body: duplicate })).status, 400);
  const oversized = form("audio_oversized", {}, true);
  oversized.set("audios", new Blob([Buffer.alloc(33554433)]), "large.wav");
  assert.equal((await fetch(`${base}/v1/audio/voice/tasks`, { method: "POST", body: oversized })).status, 413);
  referenceSeconds = 30.01;
  try { assert.equal((await post("audio_duration_invalid", {}, true)).status, 422); }
  finally { referenceSeconds = 3; }
  const persist = gateway.tasks.persistNow;
  gateway.tasks.persistNow = async () => { throw new Error("mock 磁盘不可写"); };
  try { assert.equal((await post("audio_persist_failure")).status, 500); }
  finally { gateway.tasks.persistNow = persist; }
  await persist({ strict: true });
  assert.equal((await get("audio_persist_failure")).status, "failed");
  assert.equal(submissions.length, submitted);
  assert.equal(uploads, uploaded);
});

test("准备阶段取消不会复活或上传参考", async () => {
  const submitted = submissions.length, uploaded = uploads;
  let release;
  capabilitiesGate = new Promise((resolve) => { release = resolve; });
  const posting = post("audio_cancel_preparing", {}, true);
  try {
    await until(() => gateway.tasks.get("audio_cancel_preparing"));
    assert.equal((await (await cancel("audio_cancel_preparing")).json()).status, "cancelled");
  } finally { capabilitiesGate = null; release(); }
  assert.equal((await posting).status, 202);
  assert.equal((await get("audio_cancel_preparing")).status, "cancelled");
  assert.equal(submissions.length, submitted);
  assert.equal(uploads, uploaded);
});

test("缺模型不上传且失败 ID 不会重新执行", async () => {
  const before = submissions.length, uploaded = uploads;
  availability = { ...capabilities(), clone: { available: false, model: VOICE_MODELS.clone, problems: ["缺少本地 Base 权重；不会下载"] } };
  assert.equal((await post("audio_weights_missing", {}, true)).status, 503);
  const task = await get("audio_weights_missing");
  assert.equal(task.status, "failed");
  assert.match(task.error, /不会下载/);
  availability = capabilities();
  assert.equal((await post("audio_weights_missing", {}, true)).status, 202);
  assert.equal((await get("audio_weights_missing")).status, "failed");
  assert.equal(submissions.length, before);
  assert.equal(uploads, uploaded);
});
