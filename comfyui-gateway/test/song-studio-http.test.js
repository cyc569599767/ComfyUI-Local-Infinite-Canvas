import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { after, afterEach, before, test } from "node:test";
import { createGatewayApp, stopGateway } from "../src/server.js";
import { buildSongEntry, normalizeSongRequest, SONG_DEFAULTS, SONG_LIMITS, SONG_MODEL, SONG_NUMERIC_LIMITS, SONG_WEIGHTS } from "../src/song-studio.js";
import { createTaskStore } from "../src/tasks.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";
let root, gateway, server, base;
let ready = true, failure = "", cancelFailure = false, downloadFailure = false, outputKind = "valid", frees = 0;
let capabilitiesGate = null, releaseCapabilities = null, capabilityChecks = 0;
let submitReply = null, cancelReply = null;
const submissions = [], cancellations = [], provenance = [];
const capabilities = () => ({ supported: true, available: true, problems: [], weights: { ...SONG_WEIGHTS }, defaults: { ...SONG_DEFAULTS }, limits: { ...SONG_LIMITS }, numericLimits: structuredClone(SONG_NUMERIC_LIMITS), options: { samplers: ["euler", "heun"], schedulers: ["simple", "normal"], formats: { mp3: ["V0", "128k", "320k"], flac: [], opus: ["64k", "128k", "192k"] } } });
let availability = capabilities();
const body = (id, params = {}, extra = {}) => ({ task_id: id, title: "测试歌曲", caption: "温暖钢琴与轻鼓", lyrics: "", params: { seed: 0, ...params }, ...extra });
const jsonPost = (route, value) => fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
const post = (id, params = {}, extra = {}) => jsonPost("/v1/audio/music/tasks", body(id, params, extra));
const get = async (id) => {
  const response = await fetch(`${base}/v1/audio/music/tasks/${id}`);
  assert.equal(response.status, 200);
  return response.json();
};
const cancel = (id) => fetch(`${base}/v1/audio/music/tasks/${id}/cancel`, { method: "POST" });
async function until(fn) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("mock 歌曲任务等待超时");
}
const terminal = (id) => until(async () => {
  const task = await get(id);
  return ["completed", "cancelled", "failed"].includes(task.status) && !gateway.tasks.get(id)._run && task;
});
function holdCapabilities() {
  capabilitiesGate = new Promise((resolve) => { releaseCapabilities = resolve; });
}
function resumeCapabilities() {
  capabilitiesGate = null;
  releaseCapabilities?.();
  releaseCapabilities = null;
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "song-http-"));
  const workflowDir = path.join(root, "workflows");
  await fs.mkdir(workflowDir);
  await fs.writeFile(path.join(workflowDir, "registry.json"), '{"version":1,"workflows":[]}');
  const comfy = {
    baseUrl: () => "http://127.0.0.1:1",
    submit: async (graph, options) => {
      const snapshot = JSON.parse(await fs.readFile(path.join(root, "data", "tasks.json"), "utf8"));
      const persisted = snapshot.tasks.find((task) => task.id === options.requestId);
      assert.equal(persisted.kind, "song_studio");
      assert.deepEqual(graph, buildSongEntry(persisted.request).workflow);
      const promptId = `song-prompt-${submissions.length + 1}`;
      submissions.push({ graph: structuredClone(graph), options, promptId });
      if (submitReply) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(options.signal.reason);
          options.signal.addEventListener("abort", onAbort, { once: true });
          submitReply.promise.then(resolve, reject).finally(() => options.signal.removeEventListener("abort", onAbort));
          if (options.signal.aborted) onAbort();
        });
      }
      return { promptId };
    },
    history: async (promptId) => {
      const submitted = submissions.find((item) => item.promptId === promptId);
      assert.ok(submitted, "只能查询本测试提交的 promptId");
      if (!ready) return null;
      if (failure) return { status: { status_str: "error", messages: [["execution_error", { exception_message: failure }]] } };
      const format = submitted.graph["35"].inputs.format;
      const filename = `${submitted.options.requestId}.${outputKind === "wrong_format" ? "wav" : format}`;
      return { status: { completed: true }, outputs: { [outputKind === "wrong_node" ? "99" : "35"]: { audio: [{ filename, subfolder: "audio/song_studio", type: outputKind === "temp" ? "temp" : "output" }] } } };
    },
    view: async () => {
      if (downloadFailure) throw new Error("mock 音频取回失败");
      return { buffer: outputKind === "empty" ? Buffer.alloc(0) : Buffer.from("mock song audio"), contentType: "application/octet-stream" };
    },
    cancel: async (id) => {
      assert.ok(submissions.some((item) => item.promptId === id));
      cancellations.push(id);
      if (cancelReply) await cancelReply.promise;
      if (cancelFailure) throw new Error("mock 定向取消失败");
    },
    freeMemory: async () => { frees++; },
  };
  gateway = await createGatewayApp({
    comfyUrl: "http://127.0.0.1:1", comfyDir: "", comfyFrontendDir: "", comfyWorkflowsDir: "", workflowDir,
    desktopDistribution: true, scanOnStart: false, watchWorkflows: false, updateEnabled: false,
    resourcesIndexUrl: "", resourcesIndexUrlBackup: "", gatewayToken: "", host: "127.0.0.1",
    dataDir: path.join(root, "data"), outputDir: path.join(root, "data", "outputs"),
    launcherConfigPath: path.join(root, "no-launcher.json"), requestTimeoutMs: 5000, pollIntervalMs: 5,
    songStudio: { comfy, checkCapabilities: async () => { capabilityChecks++; if (capabilitiesGate) await capabilitiesGate; return availability; } },
  });
  const register = comfy.registerGeneratedOutput;
  comfy.registerGeneratedOutput = async (entry) => { provenance.push(entry); return register(entry); };
  // 删除规划共用网关客户端，同样注入 mock，禁止访问真实 ComfyUI。
  gateway.comfy.history = comfy.history;
  gateway.comfy.cancel = comfy.cancel;
  server = gateway.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
  gateway.config.publicBaseUrl = base;
});
afterEach(async () => {
  ready = true;
  failure = "";
  cancelFailure = false;
  downloadFailure = false;
  outputKind = "valid";
  availability = capabilities();
  resumeCapabilities();
  if (gateway) {
    await until(() => gateway.tasks.list().every((task) => !gateway.tasks.get(task.id)._run));
    await gateway.tasks.persistNow({ strict: true });
  }
});
after(async () => {
  resumeCapabilities();
  ready = true;
  if (gateway) await stopGateway(gateway);
  if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("HTTP 能力契约、三种格式结果落盘及固定节点图完整参数映射", async () => {
  const response = await fetch(`${base}/api/song-studio/capabilities`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), capabilities());
  for (const [format, quality, mimeType] of [["mp3", "320k", "audio/mpeg"], ["flac", "", "audio/flac"], ["opus", "192k", "audio/opus"]]) {
    const id = `audio_song_${format}`;
    const params = { seed: 0, max_duration: 90.04, cfg_scale: 2.5, top_k: 100, steps: 48, cfg: 4, sampler_name: "heun", scheduler: "normal", denoise: 0.8, tiled: false, tile_size: 2048, overlap: 128, format, quality };
    const extra = { title: "测试标题不会进入歌词", lyrics: "[Verse]\n测试歌词" };
    const before = submissions.length;
    const accepted = await post(id, params, extra);
    assert.equal(accepted.status, 202, await accepted.text());
    const task = await terminal(id);
    assert.equal(task.status, "completed", JSON.stringify(task));
    assert.equal(task.object, "audio");
    assert.equal(task.kind, "song_studio");
    assert.equal(task.model, SONG_MODEL);
    assert.equal(task.phase, "completed");
    assert.equal(task.mimeType, mimeType);
    assert.deepEqual(task.request, normalizeSongRequest(body(id, params, extra)));
    assert.deepEqual(task.result, params);
    assert.equal(task.steps, null, "没有真实采样事件时不得伪造步数");
    assert.equal(submissions.length, before + 1);
    assert.deepEqual(submissions.at(-1).graph, buildSongEntry(task.request).workflow);
    assert.equal(provenance.at(-1).requestId, id);
    assert.equal(provenance.at(-1).promptId, task.promptId);
    assert.equal(path.dirname(task.file), path.join(root, "data", "outputs"));
    assert.equal(await fs.readFile(task.file, "utf8"), "mock song audio");
    const audio = await fetch(task.url);
    assert.equal(audio.status, 200);
    assert.equal((await audio.arrayBuffer()).byteLength, task.bytes);
    assert.match(audio.headers.get("content-type"), /^audio\//);
  }
});

test("HTTP 拒绝非 JSON、未知字段、越界及不支持的选项，均不采样", async () => {
  const before = submissions.length;
  assert.equal((await fetch(`${base}/v1/audio/music/tasks`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 415);
  for (const extra of [{ model: "other" }, { workflow: "../../workflow.json" }, { caption: " " }, { params: {} }, { params: "{}" }, { task_id: "audio_../bad" }]) {
    assert.equal((await post("audio_schema_invalid", {}, extra)).status, 400, JSON.stringify(extra));
  }
  for (const [index, params] of [{ seed: "0" }, { seed: -1 }, { steps: 1001 }, { batch_size: 2 }, { format: "wav" }, { format: "flac", quality: "V0" }, { sampler_name: "unknown" }, { scheduler: "unknown" }, { quality: "unknown" }].entries()) {
    assert.equal((await post(`audio_bad_param_${index}`, params)).status, 400, JSON.stringify(params));
  }
  assert.equal(submissions.length, before);
});

test("同 ID 并发、运行中及完成后重试只采样一次，异输入返回 409", async () => {
  const id = "audio_song_idempotent", before = submissions.length;
  ready = false;
  try {
    const responses = await Promise.all([post(id), post(id)]);
    assert.ok(responses.every((response) => response.status === 202));
    await until(() => gateway.tasks.get(id).promptId);
    assert.equal(submissions.length, before + 1);
    assert.equal((await get(id)).status, "running");
    assert.equal((await post(id, { ...SONG_DEFAULTS })).status, 202);
    for (const [params, extra] of [[{ seed: 1 }, {}], [{ cfg_scale: 2 }, {}], [{ cfg: 2 }, {}], [{ tiled: false }, {}], [{ format: "flac" }, {}], [{}, { caption: "另一种曲风" }], [{}, { lyrics: "不同歌词" }], [{}, { title: "另一个标题" }]]) {
      const response = await post(id, params, extra);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error.code, "task_id_conflict");
    }
    assert.equal(submissions.length, before + 1);
  } finally { ready = true; }
  const finished = await terminal(id);
  const duplicate = await post(id);
  assert.equal(duplicate.status, 202);
  assert.deepEqual((await duplicate.json()).request, finished.request);
  assert.equal(submissions.length, before + 1);
});

test("提交回包前断连：已持久化任务继续执行，不触发取消", async () => {
  const id = "audio_song_disconnected", before = submissions.length, cancelled = cancellations.length, checked = capabilityChecks;
  holdCapabilities();
  const payload = JSON.stringify(body(id));
  const request = http.request(`${base}/v1/audio/music/tasks`, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } });
  request.on("error", () => {});
  request.end(payload);
  try {
    await until(() => capabilityChecks > checked && gateway.tasks.get(id));
    const snapshot = JSON.parse(await fs.readFile(path.join(root, "data", "tasks.json"), "utf8"));
    assert.ok(snapshot.tasks.some((task) => task.id === id));
    request.destroy();
    assert.equal(submissions.length, before);
  } finally { request.destroy(); resumeCapabilities(); }
  assert.equal((await terminal(id)).status, "completed");
  assert.equal(submissions.length, before + 1);
  assert.equal(cancellations.length, cancelled);
});

test("两道 strict 持久化屏障遇到 ENOSPC 写入故障均返回失败且零采样", async (t) => {
  const submitted = submissions.length;
  for (const failAt of [1, 2]) {
    const id = `audio_song_disk_failure_${failAt}`;
    const persist = gateway.tasks.persistNow, write = fs.writeFile;
    let strictCalls = 0, failWrite = false, writeFailures = 0;
    const mocked = t.mock.method(fs, "writeFile", async (file, ...args) => {
      if (failWrite && String(file).startsWith(path.join(root, "data", "tasks.json."))) {
        writeFailures++;
        throw Object.assign(new Error("mock 磁盘已满"), { code: "ENOSPC" });
      }
      return write(file, ...args);
    });
    gateway.tasks.persistNow = (options) => {
      assert.equal(options?.strict, true);
      strictCalls++;
      if (strictCalls >= failAt) failWrite = true;
      return persist(options);
    };
    try {
      const response = await post(id);
      assert.equal(response.status, 500, await response.text());
      assert.ok(writeFailures > 0);
      assert.ok(strictCalls >= failAt);
      assert.equal((await get(id)).status, "failed");
      assert.equal(submissions.length, submitted);
    } finally {
      mocked.mock.restore();
      gateway.tasks.persistNow = persist;
      await persist({ strict: true });
    }
    assert.equal((await post(id)).status, 202);
    assert.equal((await get(id)).status, "failed");
    assert.equal(submissions.length, submitted);
  }
});

test("运行、排队与准备阶段分别取消；只取消自身 prompt，终态不会复活", async () => {
  const before = submissions.length, cancelled = cancellations.length;
  ready = false;
  await post("audio_song_running");
  await until(() => gateway.tasks.get("audio_song_running").promptId);
  const prompt = gateway.tasks.get("audio_song_running").promptId;
  await post("audio_song_queued");
  assert.equal((await get("audio_song_queued")).status, "queued");
  assert.equal((await (await cancel("audio_song_queued")).json()).status, "cancelled");
  assert.equal(cancellations.length, cancelled);
  const stopping = await (await cancel("audio_song_running")).json();
  assert.ok(["cancelling", "cancelled"].includes(stopping.status));
  assert.equal((await terminal("audio_song_running")).status, "cancelled");
  assert.deepEqual(cancellations.slice(cancelled), [prompt]);
  assert.equal(submissions.length, before + 1);
  ready = true;
  holdCapabilities();
  const checked = capabilityChecks;
  const posting = post("audio_song_cancel_preparing");
  try {
    await until(() => capabilityChecks > checked && gateway.tasks.get("audio_song_cancel_preparing"));
    assert.equal((await (await cancel("audio_song_cancel_preparing")).json()).status, "cancelled");
  } finally { resumeCapabilities(); }
  assert.equal((await posting).status, 202);
  assert.equal((await get("audio_song_cancel_preparing")).status, "cancelled");
  for (const id of ["audio_song_queued", "audio_song_running", "audio_song_cancel_preparing"]) {
    assert.equal((await post(id)).status, 202);
    assert.equal((await get(id)).status, "cancelled");
  }
  assert.equal((await (await cancel("audio_song_mp3")).json()).status, "completed");
  assert.equal(submissions.length, before + 1);
  assert.deepEqual(cancellations.slice(cancelled), [prompt]);
});

test("上游受理尚未回包时停止须等待原 prompt 回执及取消确认，不能提前释放队列", async () => {
  const id = "audio_song_cancel_awaiting_receipt", nextId = "audio_song_after_receipt";
  const before = submissions.length, cancelled = cancellations.length;
  const receipt = Promise.withResolvers(), stopped = Promise.withResolvers();
  submitReply = receipt;
  cancelReply = stopped;
  try {
    assert.equal((await post(id)).status, 202);
    await until(() => submissions.length === before + 1);
    const original = submissions.at(-1);
    assert.equal((await get(id)).promptId, null);
    assert.equal((await post(nextId)).status, 202);
    const cancelling = await (await cancel(id)).json();
    assert.equal(cancelling.status, "cancelling");
    assert.equal(cancelling.completedAt, null);
    assert.equal(cancelling.promptId, null);
    assert.equal(original.options.signal.aborted, false, "用户取消不能中止取得上游回执");
    assert.equal((await get(id)).status, "cancelling");
    assert.equal((await get(nextId)).status, "queued");
    assert.equal(submissions.length, before + 1);
    assert.equal(cancellations.length, cancelled);
    submitReply = null;
    receipt.resolve();
    await until(() => cancellations.length === cancelled + 1);
    const confirming = await get(id);
    assert.equal(confirming.status, "cancelling");
    assert.equal(confirming.promptId, original.promptId, "定向取消前必须记录原 promptId");
    assert.equal(confirming.completedAt, null);
    assert.equal(confirming.url, null);
    assert.equal((await get(nextId)).status, "queued");
    await gateway.tasks.persistNow({ strict: true });
    const snapshot = JSON.parse(await fs.readFile(path.join(root, "data", "tasks.json"), "utf8"));
    assert.equal(snapshot.tasks.find((task) => task.id === id).promptId, original.promptId);
    cancelReply = null;
    stopped.resolve();
    const finished = await terminal(id);
    assert.equal(finished.status, "cancelled");
    assert.equal(finished.promptId, original.promptId);
    assert.equal(finished.file, null);
    assert.ok(finished.completedAt);
    assert.equal((await terminal(nextId)).status, "completed");
    assert.equal(submissions.length, before + 2);
    assert.deepEqual(cancellations.slice(cancelled), [original.promptId]);
    assert.equal((await post(id)).status, 202);
    assert.equal((await get(id)).status, "cancelled");
    assert.equal(submissions.length, before + 2);
  } finally {
    submitReply = null;
    cancelReply = null;
    receipt.resolve();
    stopped.resolve();
  }
});

test("停止后提交回执丢失应公开未知回执取消失败，不能报 cancelled 或重提", async () => {
  const id = "audio_song_unknown_receipt", before = submissions.length, cancelled = cancellations.length;
  const receipt = Promise.withResolvers();
  submitReply = receipt;
  try {
    assert.equal((await post(id)).status, 202);
    await until(() => submissions.length === before + 1);
    assert.equal((await (await cancel(id)).json()).status, "cancelling");
    submitReply = null;
    receipt.reject(new DOMException("mock 上游回执超时", "TimeoutError"));
    const failed = await terminal(id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.phase, "failed");
    assert.equal(failed.promptId, null);
    assert.equal(failed.url, null);
    assert.match(failed.error, /回执未知.*不能确认取消/);
    assert.match(failed.error, /ComfyUI 队列.*勿重复生成/);
    assert.equal(cancellations.length, cancelled);
    assert.equal((await post(id)).status, 202);
    assert.equal((await get(id)).status, "failed");
    assert.equal(submissions.length, before + 1);
    assert.equal((await (await cancel(id)).json()).status, "failed");
  } finally {
    submitReply = null;
    receipt.resolve();
  }
});

test("保存文件关联与完成快照的 strict 写入失败均不公开 completed", async (t) => {
  for (const stage of ["saving", "completed"]) {
    const id = `audio_song_final_persist_${stage}`, before = submissions.length;
    const write = fs.writeFile, persist = gateway.tasks.persistNow;
    const release = Promise.withResolvers();
    let blocked = 0, queried = false, pendingGet = null;
    const mockedWrite = t.mock.method(fs, "writeFile", async (file, data, ...args) => {
      if (String(file).startsWith(path.join(root, "data", "tasks.json."))) {
        const task = JSON.parse(data).tasks.find((item) => item.id === id);
        if (task?.file && (stage === "saving" ? task.status === "running" && task.phase === "saving" : task.status === "completed")) {
          blocked++;
          await release.promise;
          throw Object.assign(new Error(`mock ${stage} 快照磁盘已满`), { code: "ENOSPC" });
        }
      }
      return write(file, data, ...args);
    });
    try {
      assert.equal((await post(id)).status, 202);
      await until(() => blocked > 0);
      const task = gateway.tasks.get(id);
      assert.equal(await fs.readFile(task.file, "utf8"), "mock song audio");
      const snapshot = JSON.parse(await fs.readFile(path.join(root, "data", "tasks.json"), "utf8"));
      const saved = snapshot.tasks.find((item) => item.id === id);
      assert.notEqual(saved.status, "completed");
      if (stage === "saving") {
        const pending = await get(id);
        assert.equal(pending.status, "running");
        assert.equal(pending.phase, "saving");
      } else {
        assert.equal(saved.status, "running");
        assert.equal(saved.phase, "saving");
        assert.equal(saved.file, task.file);
        assert.deepEqual(saved.result, task.request.params);
        gateway.tasks.persistNow = (options) => {
          assert.equal(options?.strict, true, "GET 完成态必须通过严格持久化屏障");
          queried = true;
          return persist(options);
        };
        pendingGet = fetch(`${base}/v1/audio/music/tasks/${id}`);
        await until(() => queried);
      }
      release.resolve();
      if (pendingGet) {
        const response = await pendingGet;
        assert.equal(response.status, 500);
        assert.equal((await response.json()).error.code, "ENOSPC");
      }
      const failed = await terminal(id);
      assert.equal(failed.status, "failed");
      assert.equal(failed.phase, "failed");
      assert.match(failed.error, new RegExp(`mock ${stage} 快照磁盘已满`));
      assert.equal(submissions.length, before + 1);
    } finally {
      release.resolve();
      await pendingGet;
      gateway.tasks.persistNow = persist;
      mockedWrite.mock.restore();
      await persist({ strict: true });
    }
    const restored = createTaskStore({ dataDir: path.join(root, "data") });
    await restored.load();
    assert.equal(restored.get(id).status, "failed", "已写入的文件不能让失败任务重载复活");
    assert.equal((await post(id)).status, 202);
    assert.equal((await get(id)).status, "failed");
    assert.equal(submissions.length, before + 1);
  }
});

test("取消失败不能伪报 cancelled，普通生成失败可查询且相同 ID 不重采样", async () => {
  const before = submissions.length, cancelled = cancellations.length;
  ready = false;
  cancelFailure = true;
  await post("audio_song_cancel_failure");
  await until(() => gateway.tasks.get("audio_song_cancel_failure").promptId);
  await cancel("audio_song_cancel_failure");
  const failed = await terminal("audio_song_cancel_failure");
  assert.equal(failed.status, "failed");
  assert.equal(failed.phase, "failed");
  assert.match(failed.error, /取消.*失败/);
  assert.equal(failed.url, null);
  assert.deepEqual(cancellations.slice(cancelled), [failed.promptId]);
  assert.equal((await post(failed.id)).status, 202);
  assert.equal(submissions.length, before + 1);
  cancelFailure = false;
  ready = true;
  failure = "mock 生成失败";
  await post("audio_song_generate_failure");
  const generated = await terminal("audio_song_generate_failure");
  assert.equal(generated.status, "failed");
  assert.match(generated.error, /mock 生成失败/);
  assert.equal(generated.url, null);
});

test("缺固定权重零采样；排队后能力丢失须再次检查；失败 ID 不会重新执行", async () => {
  const before = submissions.length;
  availability = { ...capabilities(), available: false, problems: [`缺少固定本地权重：${SONG_WEIGHTS.unet}；不会下载或替换模型`] };
  const missing = await post("audio_song_missing");
  assert.equal(missing.status, 503);
  assert.equal((await missing.json()).error.code, "song_unavailable");
  assert.match((await get("audio_song_missing")).error, /不会下载或替换/);
  assert.equal(submissions.length, before);
  availability = capabilities();
  assert.equal((await post("audio_song_missing")).status, 202);
  assert.equal((await get("audio_song_missing")).status, "failed");
  ready = false;
  await post("audio_song_weight_blocker");
  await until(() => gateway.tasks.get("audio_song_weight_blocker").promptId);
  await post("audio_song_weight_removed");
  assert.equal((await get("audio_song_weight_removed")).status, "queued");
  availability = { ...capabilities(), available: false, problems: ["排队后固定权重被移走；不会下载"] };
  ready = true;
  assert.equal((await terminal("audio_song_weight_blocker")).status, "completed");
  const failed = await terminal("audio_song_weight_removed");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /排队后固定权重/);
  assert.equal(submissions.length, before + 1);
});

test("OOM 仅采样一次、不自动释放模型，失败查询和重试均保留原 seed", async () => {
  const before = submissions.length, freeBefore = frees;
  failure = "CUDA out of memory";
  assert.equal((await post("audio_song_oom", { seed: 12345 })).status, 202);
  const failed = await terminal("audio_song_oom");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /显存不足/);
  assert.match(failed.error, /未自动释放模型或重新采样/);
  assert.equal(failed.request.seed, 12345);
  assert.equal(failed.url, null);
  failure = "";
  assert.equal((await post(failed.id, { seed: 12345 })).status, 202);
  assert.equal((await get(failed.id)).status, "failed");
  assert.equal(submissions.length, before + 1);
  assert.equal(frees, freeBefore);
});

test("仅接收原保存节点、所选格式及非临时非空产物；下载失败保留可取回线索", async () => {
  for (const kind of ["wrong_node", "wrong_format", "temp", "empty"]) {
    outputKind = kind;
    const id = `audio_song_output_${kind}`, before = submissions.length;
    assert.equal((await post(id)).status, 202);
    const failed = await terminal(id);
    assert.equal(failed.status, "failed", JSON.stringify(failed));
    assert.equal(failed.url, null);
    assert.equal(failed.file, null);
    assert.equal(submissions.length, before + 1);
  }
  outputKind = "valid";
  downloadFailure = true;
  const before = submissions.length;
  await post("audio_song_download_failure");
  const failed = await terminal("audio_song_download_failure");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /取回文件失败/);
  assert.deepEqual(failed.partialOutput, { promptId: failed.promptId, filename: `${failed.id}.mp3`, subfolder: "audio/song_studio", type: "output" });
  assert.equal(failed.url, null);
  downloadFailure = false;
  assert.equal((await post(failed.id)).status, 202);
  assert.equal(submissions.length, before + 1);
});

test("歌曲产物加入删除规划；回收标记、快照重载及同 ID 重试不恢复失效 URL", async () => {
  const id = "audio_song_deleted";
  await post(id);
  const completed = await terminal(id);
  const response = await jsonPost("/api/media/delete-plan", { items: [{ taskId: id }] });
  assert.equal(response.status, 200);
  const plan = await response.json();
  assert.ok(plan.files.some((file) => file.path === completed.file && file.bytes === completed.bytes));
  assert.ok(plan.files.every((file) => file.path.startsWith(root + path.sep)));
  assert.ok(plan.backupPath.startsWith(root + path.sep));
  // 只模拟回收后的通知，不调用操作系统回收站或个人存储。
  await gateway.tasks.markArtifactsDeleted([completed.file]);
  const deleted = await get(id);
  assert.equal(deleted.url, null);
  assert.equal(deleted.result, null);
  assert.equal(deleted.artifactDeleted, true);
  assert.equal(deleted.error, "artifact_deleted");
  assert.equal(gateway.tasks.contentPath(id), null);
  const restored = createTaskStore({ dataDir: path.join(root, "data") });
  await restored.load();
  assert.equal(restored.publicTask(restored.get(id)).url, null);
  assert.equal(restored.contentPath(id), null);
  const before = submissions.length;
  assert.equal((await post(id)).status, 202);
  assert.equal((await get(id)).artifactDeleted, true);
  assert.equal(submissions.length, before);
});

test("歌曲与音色、图片、视频任务类型隔离，错误类型不可查询、取消或覆盖", async () => {
  const before = submissions.length, cancelled = cancellations.length;
  for (const [suffix, object, kind] of [["voice", "audio", "voice_studio"], ["image", "image", "image"], ["video", "video", "video"], ["wrong_object", "image", "song_studio"]]) {
    const id = `audio_song_foreign_${suffix}`;
    const task = gateway.tasks.create({ id, object, kind, model: "fixture" });
    try {
      assert.equal((await post(id)).status, 409);
      assert.equal((await fetch(`${base}/v1/audio/music/tasks/${id}`)).status, 404);
      assert.equal((await cancel(id)).status, 404);
      assert.equal(task.status, "queued");
      assert.equal(task.object, object);
      assert.equal(task.kind, kind);
    } finally { await gateway.tasks.cancel(id); }
  }
  const id = "audio_song_isolated";
  await post(id);
  await terminal(id);
  for (const [route, method] of [[`/v1/audio/voice/tasks/${id}`, "GET"], [`/v1/audio/voice/tasks/${id}/cancel`, "POST"], [`/v1/images/tasks/${id}`, "GET"], [`/v1/images/tasks/${id}/cancel`, "POST"], ...["", "/content", "/recover", "/cancel"].map((suffix) => [`/v1/videos/${id}${suffix}`, ["/recover", "/cancel"].includes(suffix) ? "POST" : "GET"])]) {
    assert.equal((await fetch(`${base}${route}`, { method })).status, 404, route);
  }
  assert.equal((await get(id)).status, "completed");
  assert.equal(submissions.length, before + 1);
  assert.equal(cancellations.length, cancelled);
});
