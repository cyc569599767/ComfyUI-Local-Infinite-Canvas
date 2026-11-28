import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { before, after, test } from "node:test";
import { createGatewayApp, stopGateway } from "../src/server.js";
import { LIP_SYNC_ID } from "../src/lip-sync.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";
process.env.ASSISTANT_ENABLED = "0";
let root, gateway, server, url, png, video, mp4Audio;
const uploads = [], enqueued = [];
function wav(seconds = 1) {
  const bytes = Math.round(seconds * 8000) * 2, buffer = Buffer.alloc(44 + bytes);
  buffer.write("RIFF"); buffer.writeUInt32LE(36 + bytes, 4); buffer.write("WAVEfmt ", 8); buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(8000, 24); buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write("data", 36); buffer.writeUInt32LE(bytes, 40); return buffer;
}
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "lip-sync-http-"));
  const workflows = path.join(root, "workflows"); await fs.mkdir(workflows);
  const registry = JSON.parse(await fs.readFile(new URL("../workflows/registry.json", import.meta.url), "utf8"));
  const entry = registry.workflows.find((item) => item.id === LIP_SYNC_ID);
  const graph = JSON.parse(await fs.readFile(new URL(`../workflows/${entry.file}`, import.meta.url), "utf8"));
  await fs.copyFile(new URL(`../workflows/${entry.file}`, import.meta.url), path.join(workflows, entry.file));
  await fs.writeFile(path.join(workflows, "registry.json"), JSON.stringify({ version: 1, workflows: [entry] }));
  const info = {};
  for (const node of Object.values(graph)) {
    const required = (info[node.class_type] ??= { input: { required: {} } }).input.required;
    for (const [key, value] of Object.entries(node.inputs)) if (typeof value === "string" && /\.safetensors$/.test(value)) {
      (required[key] ??= [[]])[0].push(value);
    }
  }
  for (const name of ["VHS_LoadVideo", "TrimAudioDuration", "ImageFromBatch", "CreateVideo", "SaveVideo"]) info[name] = { input: { required: {} } };
  gateway = await createGatewayApp({
    comfyUrl: "http://127.0.0.1:1", comfyDir: "", comfyFrontendDir: "", comfyWorkflowsDir: "", workflowDir: workflows,
    desktopDistribution: true, scanOnStart: false, watchWorkflows: false, updateEnabled: false,
    resourcesIndexUrl: "", resourcesIndexUrlBackup: "", dataDir: path.join(root, "data"), outputDir: path.join(root, "outputs"),
    requestTimeoutMs: 1000, videoTimeoutMs: 1000, pollIntervalMs: 1,
  });
  for (const level of ["info", "warn", "error"]) gateway.logger[level] = () => {};
  Object.assign(gateway.comfy, {
    systemStats: async () => ({}), objectInfo: async () => info, folderPaths: async () => ({}),
    uploadImage: async (_buffer, filename, mime) => { uploads.push({ filename, mime }); return { name: filename, subfolder: "", type: "input" }; },
    submit: async () => assert.fail("HTTP 测试不得提交采样"),
  });
  gateway.setup.setRuntimeProblemProvider(() => []); await gateway.setup.scan();
  gateway.tasks.enqueue = (task, run) => { if (task.status === "queued" && !task._run) { task._run = run; enqueued.push(task.id); } };
  server = gateway.app.listen(0, "127.0.0.1"); await once(server, "listening"); url = `http://127.0.0.1:${server.address().port}`;
  png = await fs.readFile(new URL("../mock/assets/mock.png", import.meta.url));
  // 仅CPU生成测试色块和静音容器，不触及用户素材、模型或采样服务。
  const videoPath = path.join(root, "reference.mp4"), audioPath = path.join(root, "audio.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=30:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", videoPath], { windowsHide: true, timeout: 20000 });
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "1", "-c:a", "aac", audioPath], { windowsHide: true, timeout: 20000 });
  video = await fs.readFile(videoPath); mp4Audio = await fs.readFile(audioPath);
});
after(async () => {
  for (const item of gateway?.tasks.list() || []) { const task = gateway.tasks.get(item.id); delete task._run; if (task.status === "queued") task.status = "cancelled"; }
  if (gateway) await stopGateway({ ...gateway, server });
  if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
async function send(id, options = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries({ task_id: id, model: LIP_SYNC_ID, mode: "reference", size: "1280x736", seconds: "1", prompt: "按输入音频自然说话", ...options.fields })) if (value !== undefined) form.set(key, value);
  form.set("params", options.rawParams ?? JSON.stringify(options.params || {}));
  const media = options.media ?? [["images", png, "person.png", "image/png"], ["audios", wav(options.audioSeconds || 1), "speech.wav", "audio/wav"]];
  for (const [field, bytes, filename, mime] of media) form.append(field, new Blob([bytes], { type: mime }), filename);
  const response = await fetch(url + "/v1/videos", { method: "POST", body: form });
  return { status: response.status, data: await response.json() };
}

test("图片加真实音频通过；相同ID并发只上传一次、入队一次并在响应前持久化", async () => {
  const models = await (await fetch(url + "/v1/models")).json();
  const metadata = models.data.find((item) => item.id === LIP_SYNC_ID).metadata;
  assert.equal(metadata.imageInputs, 1); assert.equal(metadata.lipSync.videoInput, true); assert.equal(metadata.lipSync.audioRequired, true);
  assert.equal(metadata.lipSync.fps, 24); assert.equal(metadata.lipSync.negative, false);
  const start = uploads.length;
  const result = await Promise.all([send("video_lip_same", { audioSeconds: 2 }), send("video_lip_same", { audioSeconds: 2 })]);
  for (const item of result) { assert.ok([200, 202].includes(item.status), JSON.stringify(item)); assert.equal(item.data.id, "video_lip_same"); }
  assert.equal(uploads.length - start, 2); assert.equal(enqueued.filter((id) => id === "video_lip_same").length, 1);
  const saved = JSON.parse(await fs.readFile(path.join(root, "data", "tasks.json"), "utf8"));
  const task = saved.tasks.find((item) => item.id === "video_lip_same");
  assert.equal(task.request.meta.effectiveDuration, 2); assert.equal(task.request.seconds, "1"); assert.equal(task.request.params.steps, 8);
  const before = enqueued.length;
  for (let i = 0; i < 2; i++) { const data = await (await fetch(url + "/v1/videos/video_lip_same")).json(); assert.equal(data.status, "queued"); assert.equal(data.meta.effectiveDuration, 2); }
  assert.equal(enqueued.length, before);
});

test("视频上传保留视频身份，30fps参考不改变目标时长；MP4音轨允许作为驱动", async () => {
  const result = await send("video_lip_video", { media: [["videos", video, "ref.mp4", "video/mp4"], ["audios", mp4Audio, "audio.mp4", "video/mp4"]] });
  assert.equal(result.status, 200, JSON.stringify(result));
  const task = gateway.tasks.get(result.data.id);
  assert.equal(task.request.images.length, 0); assert.equal(task.request.videos.length, 1); assert.equal(task.request.meta.videoDuration, 2); assert.equal(task.request.meta.fps, 24);
  assert.equal(task.request.meta.effectiveDuration, 1);
});

test("资产音频补正确后缀后通过真实探针；缺后缀、空内容及伪装音频分别拒绝", async () => {
  const originalAudio = wav(1);
  const accepted = await send("video_lip_asset_audio", { media: [["images", png, "person.png", "image/png"], ["audios", originalAudio, "voice-asset.wav", "audio/wav"]] });
  assert.equal(accepted.status, 200, JSON.stringify(accepted));
  assert.equal(accepted.data.meta.audioDuration, 1);
  const start = uploads.length;
  const noExtension = await send("video_lip_asset_no_extension", { media: [["images", png, "person.png", "image/png"], ["audios", originalAudio, "voice-asset", "audio/wav"]] });
  assert.equal(noExtension.status, 400); assert.match(noExtension.data.error.message, /后缀/); assert.match(noExtension.data.error.message, /audio\/wav/);
  const empty = await send("video_lip_asset_empty", { media: [["images", png, "person.png", "image/png"], ["audios", Buffer.alloc(0), "empty.wav", "audio/wav"]] });
  assert.equal(empty.status, 400); assert.match(empty.data.error.message, /内容为空/);
  const fake = await send("video_lip_asset_fake", { media: [["images", png, "person.png", "image/png"], ["audios", Buffer.from("not audio"), "fake.wav", "audio/wav"]] });
  assert.equal(fake.status, 422); assert.match(fake.data.error.message, /无法解析/);
  assert.equal(uploads.length, start);
});

test("超过15秒返回警告；过长整段拒绝，显式裁剪允许", async () => {
  const warning = await send("video_lip_warning", { audioSeconds: 16 }); assert.equal(warning.status, 200, JSON.stringify(warning)); assert.equal(warning.data.warnings.length, 1);
  const start = uploads.length;
  const rejected = await send("video_lip_long", { audioSeconds: 150 }); assert.equal(rejected.status, 422, JSON.stringify(rejected)); assert.equal(uploads.length, start);
  const cropped = await send("video_lip_crop", { audioSeconds: 150, params: { firstSeconds: 0.2 } }); assert.equal(cropped.status, 200, JSON.stringify(cropped));
  assert.equal(cropped.data.meta.effectiveDuration, 0.2); assert.equal(cropped.data.meta.audioDuration, 150);
});

test("参数与文件错误在上传和入队前拒绝，失败ID可查询且重发不重试", async () => {
  const cases = [
    { params: { steps: null } }, { params: { steps: true } }, { params: { seed: "" } }, { params: { firstSeconds: 0.1 } },
    { params: { loraStrength: 2 } }, { params: { attention: "sage" } }, { params: { interpolation: "2x" } },
    { rawParams: "" }, { rawParams: "[]" }, { fields: { size: "1280x720" } }, { fields: { mode: "text" } },
    { media: [["images", png, "person.png", "image/png"]] },
    { media: [["images", png, "person.png", "image/png"], ["videos", video, "ref.mp4", "video/mp4"], ["audios", wav(), "speech.wav", "audio/wav"]] },
    { media: [["images", png, "person.png", "image/png"], ["images", png, "person.png", "image/png"], ["audios", wav(), "speech.wav", "audio/wav"]] },
    { media: [["images", png, "person.exe", "image/png"], ["audios", wav(), "speech.wav", "audio/wav"]] },
    { media: [["images", png, "person.png", "image/png"], ["audios", Buffer.from("not-audio"), "speech.wav", "audio/wav"]] },
    { media: [["images", video, "person.png", "image/png"], ["audios", wav(), "speech.wav", "audio/wav"]] },
  ];
  const start = uploads.length;
  for (let i = 0; i < cases.length; i++) {
    const id = `video_lip_invalid_${i}`, result = await send(id, cases[i]); assert.ok(result.status >= 400, JSON.stringify({ i, result }));
    assert.equal(gateway.tasks.get(id).status, "failed"); assert.equal(enqueued.includes(id), false);
  }
  assert.equal(uploads.length, start);
  const repeat = await send("video_lip_invalid_0"); assert.equal(repeat.data.status, "failed"); assert.equal(uploads.length, start);
});

test("准备期取消不入队，重复提交返回cancelled，GET不恢复采样", async () => {
  const id = "video_lip_cancel", original = gateway.tasks.persistNow;
  let enter, release;
  const entered = new Promise((resolve) => { enter = resolve; }); const gate = new Promise((resolve) => { release = resolve; });
  let intercepted = false;
  gateway.tasks.persistNow = async (...args) => { if (args[0]?.strict && gateway.tasks.get(id) && !intercepted) { intercepted = true; enter(); await gate; } return original(...args); };
  try {
    const submission = send(id); await entered;
    const cancelled = await (await fetch(`${url}/v1/videos/${id}/cancel`, { method: "POST" })).json(); assert.equal(cancelled.status, "cancelled");
    release(); assert.equal((await submission).data.status, "cancelled");
    assert.equal((await send(id)).data.status, "cancelled");
    assert.equal((await (await fetch(`${url}/v1/videos/${id}`)).json()).status, "cancelled"); assert.equal(enqueued.includes(id), false);
  } finally { release(); gateway.tasks.persistNow = original; }
});
