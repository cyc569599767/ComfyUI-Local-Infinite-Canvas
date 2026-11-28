import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildSongEntry, inspectSongCapabilities, normalizeSongRequest, validateSongCapabilities, runSongWorkflow, SONG_MODEL, SONG_WEIGHTS, SONG_DEFAULTS, SONG_LIMITS, SONG_NUMERIC_LIMITS } from "../src/song-studio.js";
import { createTaskStore } from "../src/tasks.js";
import { createMediaDeletion, createOutputRegistry } from "../src/media-deletion.js";

const body = (params = {}, extra = {}) => ({ task_id: "audio_song", title: "测试歌曲", caption: "温暖的钢琴与轻鼓", lyrics: "", params: { seed: 0, ...params }, ...extra });
function objectInfo() {
  const graph = buildSongEntry(normalizeSongRequest(body())).workflow;
  const info = Object.fromEntries(Object.values(graph).map((node) => [node.class_type, { input: { required: {} } }]));
  const required = (name) => info[name].input.required;
  Object.assign(required("UNETLoader"), { unet_name: [[SONG_WEIGHTS.unet]], weight_dtype: [["default"]] });
  Object.assign(required("CLIPLoader"), { clip_name: [[SONG_WEIGHTS.clip]], type: [["minimax"]], device: [["default"]] });
  required("VAELoader").vae_name = [[SONG_WEIGHTS.vae]];
  Object.assign(required("KSampler"), { sampler_name: [["euler", "heun"]], scheduler: [["simple", "normal"]] });
  required("SaveAudioAdvanced").format = ["COMFY_DYNAMICCOMBO_V3", { options: [
    { key: "flac", inputs: {} },
    { key: "mp3", inputs: { required: { quality: ["COMBO", { options: ["V0", "128k", "320k"] }] } } },
    { key: "opus", inputs: { required: { quality: [["64k", "96k", "128k", "192k", "320k"]] } } },
  ] }];
  for (const [key, node] of Object.entries({ seed: "SeedNode", max_duration: "MiniMaxMusic3TextEncode", cfg_scale: "MiniMaxMusic3TextEncode", top_k: "MiniMaxMusic3TextEncode", steps: "KSampler", cfg: "KSampler", denoise: "KSampler", tile_size: "VAEDecodeAudioTiled", overlap: "VAEDecodeAudioTiled" })) {
    const limit = SONG_NUMERIC_LIMITS[key];
    required(node)[key] = [limit.step >= 1 ? "INT" : "FLOAT", { ...limit, max: limit.nodeMax || limit.max }];
  }
  return info;
}
const inspect = (info) => inspectSongCapabilities({ comfyUrl: "http://127.0.0.1:8188", objectInfo: async () => info });

test("歌曲能力使用当前节点、固定权重及动态格式，不猜采样器", async () => {
  const info = objectInfo();
  const result = await inspect(info);
  assert.equal(result.available, true, JSON.stringify(result));
  assert.equal(result.supported, true);
  assert.deepEqual(result.defaults, SONG_DEFAULTS);
  assert.deepEqual(result.limits, SONG_LIMITS);
  assert.deepEqual(result.weights, SONG_WEIGHTS);
  assert.deepEqual(result.options, { samplers: ["euler", "heun"], schedulers: ["simple", "normal"], formats: { flac: [], mp3: ["V0", "128k", "320k"], opus: ["64k", "96k", "128k", "192k", "320k"] } });
  assert.equal(result.numericLimits.steps.max, 1000);
  assert.equal(result.numericLimits.steps.nodeMax, 10000);
  info.KSampler.input.required.sampler_name = ["COMBO", { options: ["custom_sampler"] }];
  const changed = await inspect(info);
  assert.deepEqual(changed.options.samplers, ["custom_sampler"]);
  assert.throws(() => validateSongCapabilities(normalizeSongRequest(body()), changed), /采样器/);
  validateSongCapabilities(normalizeSongRequest(body({ sampler_name: "custom_sampler" })), changed);
  info.KSampler.input.required.cfg[1].max = 2;
  assert.throws(() => validateSongCapabilities(normalizeSongRequest(body({ cfg: 3 })), { ...changed, numericLimits: { ...changed.numericLimits, cfg: { min: 0, max: 2 } } }));
});

test("缺节点、缺精确权重、未知选项、服务不可达明确不可用且不寻找替代", async () => {
  for (const edit of [
    (info) => { delete info.VAEDecodeAudioTiled; },
    (info) => { info.UNETLoader.input.required.unet_name = [["other.safetensors"]]; },
    (info) => { info.CLIPLoader.input.required.clip_name = [["other.safetensors"]]; },
    (info) => { info.VAELoader.input.required.vae_name = [["other.safetensors"]]; },
    (info) => { info.CLIPLoader.input.required.type = [["sdxl"]]; },
    (info) => { info.KSampler.input.required.scheduler = ["COMBO", {}]; },
    (info) => { info.SaveAudioAdvanced.input.required.format = [["flac", "mp3", "opus"]]; },
    (info) => { delete info.MiniMaxMusic3TextEncode.input.required.top_k; },
  ]) {
    const info = objectInfo(); edit(info);
    const result = await inspect(info);
    assert.equal(result.available, false);
    assert.ok(result.problems.length);
    assert.throws(() => validateSongCapabilities(normalizeSongRequest(body()), result), { code: "song_unavailable", status: 503 });
  }
  const result = await inspectSongCapabilities({ comfyUrl: "http://127.0.0.1:1", objectInfo: async () => { throw new Error("无法连接"); } });
  assert.equal(result.available, false);
  assert.match(result.problems.join(" "), /不会.*下载/);
  let calls = 0;
  const remote = await inspectSongCapabilities({ comfyUrl: "https://remote.invalid", objectInfo: async () => { calls++; return objectInfo(); } });
  assert.equal(remote.available, false);
  assert.equal(calls, 0);
});

test("完整节点与连接保持原图，CFG 独立、seed 0、固定 batch 和模型设备", () => {
  const request = normalizeSongRequest(body({ cfg_scale: 2.5, cfg: 4, tiled: false, steps: 48, max_duration: 90.04, tile_size: 2048, overlap: 128, top_k: 100, sampler_name: "heun", scheduler: "normal", denoise: 0.8, quality: "320k" }, { lyrics: "[Verse]\n测试歌词" }));
  const entry = buildSongEntry(request), graph = entry.workflow;
  assert.equal(entry.id, SONG_MODEL);
  assert.equal(entry.strictModelNames, true);
  assert.deepEqual(Object.keys(graph).sort(), ["35", "37:6", "37:13", "37:3", "37:7", "37:10", "37:15", "37:9", "37:12", "37:38", "37:42", "37:43"].sort());
  assert.deepEqual(Object.fromEntries(Object.entries(graph).map(([id, node]) => [id, node.class_type])), {
    "35": "SaveAudioAdvanced", "37:6": "UNETLoader", "37:13": "MiniMaxMusic3TextEncode", "37:3": "CLIPLoader", "37:7": "VAELoader",
    "37:10": "ConditioningZeroOut", "37:15": "EmptyMiniMaxMusic3LatentAudio", "37:9": "KSampler", "37:12": "VAEDecodeAudio",
    "37:38": "SeedNode", "37:42": "VAEDecodeAudioTiled", "37:43": "ComfySwitchNode",
  });
  const links = Object.fromEntries(Object.entries(graph).map(([id, node]) => [id, Object.fromEntries(Object.entries(node.inputs).filter(([, value]) => Array.isArray(value)))]));
  assert.deepEqual(links, {
    "35": { audio: ["37:43", 0] }, "37:6": {}, "37:13": { seed: ["37:38", 0], clip: ["37:3", 0] }, "37:3": {}, "37:7": {},
    "37:10": { conditioning: ["37:13", 0] }, "37:15": { seconds: ["37:13", 1] },
    "37:9": { seed: ["37:38", 0], model: ["37:6", 0], positive: ["37:13", 0], negative: ["37:10", 0], latent_image: ["37:15", 0] },
    "37:12": { samples: ["37:9", 0], vae: ["37:7", 0] }, "37:38": {}, "37:42": { samples: ["37:9", 0], vae: ["37:7", 0] }, "37:43": { on_false: ["37:12", 0], on_true: ["37:42", 0] },
  });
  assert.deepEqual(graph["37:6"].inputs, { unet_name: SONG_WEIGHTS.unet, weight_dtype: "default" });
  assert.deepEqual(graph["37:3"].inputs, { clip_name: SONG_WEIGHTS.clip, type: "minimax", device: "default" });
  assert.deepEqual(graph["37:7"].inputs, { vae_name: SONG_WEIGHTS.vae });
  assert.equal(graph["37:15"].inputs.batch_size, 1);
  assert.equal(graph["37:38"].inputs.seed, 0);
  for (const key of ["caption", "lyrics"]) assert.equal(graph["37:13"].inputs[key], request[key]);
  for (const key of ["max_duration", "cfg_scale", "top_k"]) assert.equal(graph["37:13"].inputs[key], request.params[key]);
  for (const key of ["steps", "cfg", "sampler_name", "scheduler", "denoise"]) assert.equal(graph["37:9"].inputs[key], request.params[key]);
  assert.equal(graph["37:43"].inputs.switch, false);
  assert.equal(graph["37:42"].inputs.tile_size, 2048);
  assert.equal(graph["37:42"].inputs.overlap, 128);
  assert.deepEqual(graph["35"].inputs, { filename_prefix: "audio/song_studio/audio_song", format: "mp3", "format.quality": "320k", audio: ["37:43", 0] });
  const defaults = buildSongEntry(normalizeSongRequest(body())).workflow;
  assert.equal(defaults["37:13"].inputs.lyrics, "");
  assert.equal(defaults["37:43"].inputs.switch, true);
  assert.equal(defaults["37:42"].inputs.tile_size, SONG_DEFAULTS.tile_size);
  assert.equal(defaults["37:42"].inputs.overlap, SONG_DEFAULTS.overlap);
});

test("参数不强转、不静默截断；种子必传、文本上限和浮点步长", async () => {
  assert.equal(normalizeSongRequest(body({ seed: Number.MAX_SAFE_INTEGER })).seed, Number.MAX_SAFE_INTEGER);
  for (const extra of [null, [], { task_id: "audio_../bad" }, { caption: " " }, { caption: "字".repeat(20001) }, { caption: null }, { lyrics: ["歌词"] }, { title: false }, { lyrics: "\0" }, { model: "other" }, { workflow: "../workflow" }, { params: {} }, { params: null }]) {
    assert.throws(() => normalizeSongRequest(extra === null || Array.isArray(extra) ? extra : body({}, extra)));
  }
  for (const params of [{ seed: -1 }, { seed: 1.5 }, { seed: Number.MAX_SAFE_INTEGER + 1 }, { seed: "0" }, { seed: NaN }, { max_duration: 360.04 }, { max_duration: 1.01 }, { max_duration: 0 }, { cfg_scale: 101 }, { top_k: 0 }, { top_k: 16385 }, { steps: 1001 }, { steps: 1.5 }, { cfg: -1 }, { denoise: 1.01 }, { tile_size: 33 }, { tile_size: 8200 }, { overlap: 65 }, { overlap: 1032 }, { tile_size: 64, overlap: 64 }, { tiled: "false" }, { format: "wav" }, { format: "flac", quality: "V0" }, { quality: null }, { batch_size: 2 }, { constructor: 1 }]) assert.throws(() => normalizeSongRequest(body(params)), JSON.stringify(params));
  for (const max_duration of [0.04, 0.12, 60, 359.96, 360]) assert.equal(normalizeSongRequest(body({ max_duration })).params.max_duration, max_duration);
  assert.equal(normalizeSongRequest(body({}, { caption: "字".repeat(20000) })).caption.length, 20000);
  const caps = await inspect(objectInfo());
  for (const params of [{ sampler_name: "unknown" }, { scheduler: "unknown" }, { quality: "96k" }, { format: "opus", quality: "V0" }]) assert.throws(() => validateSongCapabilities(normalizeSongRequest(body(params)), caps));
  for (const format of ["mp3", "flac", "opus"]) {
    const request = normalizeSongRequest(body({ format }));
    validateSongCapabilities(request, caps);
    const save = buildSongEntry(request).workflow["35"].inputs;
    assert.equal(save.format, format);
    assert.equal(save["format.quality"], format === "flac" ? undefined : request.params.quality);
  }
});

test("歌曲执行层保留输入，不自动更换模型；OOM 只提交一次且不释放模型", async () => {
  let submissions = 0, frees = 0;
  const request = normalizeSongRequest(body());
  const result = await runSongWorkflow({ entry: buildSongEntry(request), context: { params: {} }, comfy: {
    submit: async (graph) => { submissions++; assert.deepEqual(graph, buildSongEntry(request).workflow); return { promptId: "mock-success" }; },
    history: async () => ({ status: { completed: true }, outputs: { "35": { audio: [{ filename: "song.mp3", type: "output" }] } } }),
    view: async () => { throw new Error("本地读取后不应下载"); },
    registerGeneratedOutput: async ({ requestId, promptId }) => { assert.equal(requestId, request.id); assert.equal(promptId, "mock-success"); },
  }, requestId: request.id, readLocalOutput: async () => ({ buffer: Buffer.from("ID3 mock"), contentType: "audio/mpeg" }) });
  assert.equal(result.files[0].nodeId, "35");
  const before = submissions;
  await assert.rejects(runSongWorkflow({ entry: buildSongEntry(request), context: { params: {} }, comfy: {
    submit: async () => { submissions++; return { promptId: "mock-oom" }; },
    history: async () => ({ status: { status_str: "error", messages: [["execution_error", { exception_message: "CUDA out of memory" }]] } }),
    freeMemory: async () => { frees++; },
  } }), { code: "song_out_of_memory", status: 507 });
  assert.equal(submissions, before + 1);
  assert.equal(frees, 0);
});

test("终态重载、步骤持久化、取消失败与部分产物均不伪装成功", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "song-store-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = createTaskStore({ dataDir: root });
  for (const [name, status] of [["completed", "completed"], ["cancelled", "cancelled"], ["failed", "failed"], ["partial", "failed"], ["interrupted", "running"]]) {
    const request = normalizeSongRequest(body({}, { task_id: `audio_${name}` }));
    const task = store.create({ id: request.id, object: "audio", kind: "song_studio", model: SONG_MODEL, request });
    const saved = await store.saveResult(task.id, { buffer: Buffer.from("ID3 mock"), ext: "mp3", mimeType: "audio/mpeg", result: { ...request.params } });
    Object.assign(task, saved, { status, progress: status === "completed" ? 1 : 0.5, steps: { step: 2, total: 30 } });
    if (name === "partial") task.partialOutput = { promptId: "saved-prompt", filename: "song.mp3", subfolder: "audio", type: "output" };
  }
  await store.persistNow({ strict: true });
  const restored = createTaskStore({ dataDir: root });
  await restored.load();
  for (const [name, status] of [["completed", "completed"], ["cancelled", "cancelled"], ["failed", "failed"], ["partial", "failed"], ["interrupted", "failed"]]) assert.equal(restored.get(`audio_${name}`).status, status);
  const saved = restored.publicTask(restored.get("audio_completed"));
  assert.equal(saved.phase, "completed");
  assert.equal(saved.result.seed, 0);
  assert.deepEqual(saved.steps, { step: 2, total: 30 });
  assert.match(saved.url, /\.mp3$/);
  assert.equal(restored.get("audio_partial").partialOutput.promptId, "saved-prompt");
  assert.match(restored.get("audio_interrupted").error, /重启/);
  await restored.markArtifactsDeleted([saved.file]);
  assert.equal(restored.publicTask(restored.get(saved.id)).url, null);
  assert.equal(restored.contentPath(saved.id), null);
  await restored.persistNow({ strict: true });
});

test("提交阶段 OOM 不重提，预取消零提交且不改动原图", async () => {
  const request = normalizeSongRequest(body({ seed: 7654321, tiled: false }));
  const entry = buildSongEntry(request), expected = structuredClone(entry.workflow);
  let submitted = 0, freed = 0, cancelled = 0;
  const comfy = {
    submit: async (graph) => {
      submitted++;
      assert.deepEqual(graph, expected);
      throw Object.assign(new Error("CUDA out of memory"), { code: "comfy_execution_failed" });
    },
    freeMemory: async () => { freed++; },
    cancel: async () => { cancelled++; },
  };
  await assert.rejects(runSongWorkflow({ entry, context: { params: {} }, comfy }), { code: "song_out_of_memory", status: 507 });
  assert.equal(submitted, 1);
  assert.equal(freed, 0);
  assert.equal(cancelled, 0);
  assert.deepEqual(entry.workflow, expected);
  await assert.rejects(runSongWorkflow({ entry, context: { params: {} }, comfy, signal: AbortSignal.abort() }), { code: "cancelled" });
  assert.equal(submitted, 1);
});

test("提交独立等待 120 秒回执；用户停止后回执超时必须明确取消失败", async (t) => {
  const request = normalizeSongRequest(body());
  const user = new AbortController(), deadline = new AbortController();
  let submitted = 0, cancelled = 0, settled = false;
  const events = [];
  const timeout = t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    assert.equal(milliseconds, 120000);
    return deadline.signal;
  });
  const running = runSongWorkflow({
    entry: buildSongEntry(request), context: { params: {} }, signal: user.signal, requestId: request.id,
    onProgress: (event) => events.push(event),
    comfy: {
      submit: async (_graph, options) => {
        submitted++;
        assert.equal(options.requestId, request.id);
        assert.equal(options.signal, deadline.signal);
        assert.notEqual(options.signal, user.signal);
        await new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
      },
      cancel: async () => { cancelled++; },
    },
  });
  const rejected = assert.rejects(running, (error) => {
    assert.equal(error.code, "generation_cancel_failed");
    assert.equal(error.status, 502);
    assert.match(error.message, /回执未知.*不能确认取消/);
    assert.match(error.message, /ComfyUI 队列.*勿重复生成/);
    return true;
  });
  void running.then(() => { settled = true; }, () => { settled = true; });
  user.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "用户停止不能让尚无回执的提交提前结束");
  assert.equal(deadline.signal.aborted, false);
  assert.equal(cancelled, 0);
  deadline.abort(new DOMException("mock 提交回执超时", "TimeoutError"));
  await rejected;
  assert.equal(submitted, 1);
  assert.equal(cancelled, 0, "未知 promptId 时不能假装定向取消成功");
  assert.deepEqual(events, []);
  assert.equal(timeout.mock.callCount(), 1);
});

test("仅歌曲 running+saving 的完整文件可重载完成，取消失败及缺失文件均不复活", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "song-saving-reload-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = createTaskStore({ dataDir: root });
  const buffer = Buffer.from("ID3 完整保存的歌曲产物");
  const cases = [
    { name: "saving", kind: "song_studio", status: "running", phase: "saving", expected: "completed" },
    { name: "cancelled", kind: "song_studio", status: "cancelled", phase: "saving", expected: "cancelled" },
    { name: "failed", kind: "song_studio", status: "failed", phase: "saving", expected: "failed" },
    { name: "cancelling", kind: "song_studio", status: "cancelling", phase: "saving", expected: "failed" },
    { name: "queued", kind: "song_studio", status: "queued", phase: "saving", expected: "failed" },
    { name: "running", kind: "song_studio", status: "running", phase: "running", expected: "failed" },
    { name: "missing", kind: "song_studio", status: "running", phase: "saving", expected: "failed" },
    { name: "deleted", kind: "song_studio", status: "running", phase: "saving", expected: "failed" },
    { name: "voice", kind: "voice_studio", status: "running", phase: "saving", expected: "failed" },
  ];
  for (const item of cases) {
    const request = normalizeSongRequest(body({ seed: 12345 }, { task_id: `audio_reload_${item.name}` }));
    const task = store.create({ id: request.id, object: "audio", kind: item.kind, model: SONG_MODEL, request });
    const saved = await store.saveResult(task.id, { buffer, ext: "mp3", mimeType: "audio/mpeg", result: { ...request.params } });
    Object.assign(task, saved, { status: item.status, phase: item.phase, progress: 0.95, promptId: `prompt-${item.name}`, steps: { step: 30, total: 30 } });
    if (["cancelled", "failed"].includes(item.name)) task.error = `原始${item.name}错误`;
    if (item.name === "missing") await fs.unlink(saved.file);
    if (item.name === "deleted") task.artifactDeleted = true;
  }
  await store.persistNow({ strict: true });
  const snapshotPath = path.join(root, "tasks.json");
  const snapshot = JSON.parse(await fs.readFile(snapshotPath, "utf8"));
  // 模拟进程退出时遗留的 saving 阶段，终态本身仍必须优先于阶段恢复。
  for (const task of snapshot.tasks) task.phase = cases.find((item) => task.id === `audio_reload_${item.name}`).phase;
  await fs.writeFile(snapshotPath, JSON.stringify(snapshot));
  const restored = createTaskStore({ dataDir: root });
  await restored.load();
  for (const item of cases) {
    const task = restored.get(`audio_reload_${item.name}`);
    assert.equal(task.status, item.expected, item.name);
    if (["cancelled", "failed"].includes(item.name)) assert.equal(task.error, `原始${item.name}错误`);
    if (["cancelling", "queued", "running", "missing", "voice"].includes(item.name)) assert.match(task.error, /重启/);
  }
  const recovered = restored.publicTask(restored.get("audio_reload_saving"));
  assert.equal(recovered.phase, "completed");
  assert.equal(recovered.progress, 1);
  assert.equal(recovered.error, null);
  assert.ok(recovered.completedAt);
  assert.equal(recovered.promptId, "prompt-saving");
  assert.equal(recovered.result.seed, 12345);
  assert.deepEqual(recovered.result, recovered.request.params);
  assert.deepEqual(recovered.steps, { step: 30, total: 30 });
  assert.equal(recovered.bytes, buffer.length);
  assert.equal(recovered.mimeType, "audio/mpeg");
  assert.equal(recovered.url, `/files/${path.basename(recovered.file)}`);
  assert.deepEqual(recovered.outputFiles, [recovered.file]);
  assert.deepEqual(await fs.readFile(restored.contentPath(recovered.id)), buffer);
  assert.equal(restored.get("audio_reload_deleted").error, "artifact_deleted");
  assert.equal(restored.contentPath("audio_reload_deleted"), null);
  const persisted = JSON.parse(await fs.readFile(snapshotPath, "utf8"));
  assert.deepEqual(persisted.tasks.find((task) => task.id === recovered.id), recovered);
});

test("歌曲回收备份仅作用于登记原文件和副本，重载不复活且不调用系统回收站", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "song-recycle-"));
  const dataDir = path.join(root, "data"), comfyDir = path.join(root, "comfy");
  for (const directory of [dataDir, path.join(comfyDir, "input"), path.join(comfyDir, "output"), path.join(comfyDir, "temp")]) await fs.mkdir(directory, { recursive: true });
  const config = { dataDir, outputDir: path.join(dataDir, "outputs"), comfyDir, comfyUrl: "http://127.0.0.1:1", publicBaseUrl: "http://127.0.0.1:1", launcherConfigPath: path.join(root, "no-launcher.json") };
  const registry = createOutputRegistry({ config });
  await registry.load();
  const tasks = createTaskStore({ dataDir, outputRegistry: registry });
  t.after(async () => { await tasks.persistNow(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const request = normalizeSongRequest(body({}, { task_id: "audio_recycle" }));
  const task = tasks.create({ id: request.id, object: "audio", kind: "song_studio", model: SONG_MODEL, request });
  const buffer = Buffer.from("歌曲回收测试专用产物");
  const original = path.join(comfyDir, "output", "song.mp3");
  const reference = path.join(comfyDir, "input", "reference.mp3");
  const unrelated = path.join(comfyDir, "output", "unregistered.mp3");
  for (const file of [original, reference, unrelated]) await fs.writeFile(file, buffer);
  const descriptor = { filename: "song.mp3", type: "output" };
  const record = await registry.registerComfy({ file: descriptor, buffer, promptId: "song-recycle-prompt", requestId: task.id });
  assert.equal(record.requestId, task.id);
  const saved = await tasks.saveResult(task.id, { buffer, ext: "mp3", mimeType: "audio/mpeg", result: request.params });
  Object.assign(task, saved, { status: "completed", progress: 1, promptId: "song-recycle-prompt" });
  await tasks.persistNow({ strict: true });
  const recycled = [];
  const service = createMediaDeletion({ config, tasks, registry, comfy: {
    history: async (id) => { assert.equal(id, task.promptId); return { status: { completed: true }, outputs: { "35": { audio: [descriptor] } } }; },
  }, trash: async (file) => {
    assert.ok(file.path.startsWith(root + path.sep));
    recycled.push(file.path);
    await fs.rename(file.path, path.join(root, `recycled-${recycled.length}.mp3`));
  } });
  const plan = await service.plan({ items: [{ taskId: task.id }], owner: "song-test" });
  assert.deepEqual(new Set(plan.files.map((file) => file.path)), new Set([original, saved.file]));
  const removed = await service.commit({ token: plan.token, owner: "song-test", confirmed: true });
  assert.equal(removed.ok, true);
  assert.deepEqual(new Set(removed.deleted), new Set([original, saved.file]));
  assert.deepEqual(new Set(recycled), new Set([original, saved.file]));
  assert.deepEqual(await fs.readFile(reference), buffer);
  assert.deepEqual(await fs.readFile(unrelated), buffer);
  const manifest = JSON.parse(await fs.readFile(path.join(plan.backupPath, "manifest.json"), "utf8"));
  assert.equal(manifest.files.length, 2);
  for (const file of manifest.files) assert.deepEqual(await fs.readFile(file.backup), buffer);
  assert.equal(registry.isPromptDeleted(task.promptId), true);
  assert.equal(tasks.publicTask(task).url, null);
  assert.equal(tasks.publicTask(task).result, null);
  assert.equal(tasks.contentPath(task.id), null);
  const gatewayBackup = manifest.files.find((file) => file.path === saved.file).backup;
  await fs.copyFile(gatewayBackup, saved.file);
  const restored = createTaskStore({ dataDir });
  await restored.load();
  assert.equal(restored.get(task.id).status, "failed");
  assert.equal(restored.get(task.id).error, "artifact_deleted");
  assert.equal(restored.publicTask(restored.get(task.id)).url, null);
  assert.equal(restored.contentPath(task.id), null);
  await assert.rejects(service.commit({ token: plan.token, owner: "song-test", confirmed: true }), { code: "media_delete_token_invalid" });
});
