import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { before, after, test } from "node:test";
import { createGatewayApp, stopGateway } from "../src/server.js";
import { HOME_VIDEO_WORKFLOW } from "../src/home-agent.js";
import { applyBindings, buildContext } from "../src/bindings.js";
import { applyModelAliases, runWorkflow } from "../src/runner.js";
import { createSetupManager } from "../src/setup.js";
import { discoverModelLoaderSpecs } from "../src/model-loaders.js";
import { createRegistry } from "../src/registry.js";
import { workflowModelCompatibilityProblems } from "../src/workflow-model-compatibility.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";
process.env.ASSISTANT_ENABLED = "0";
let root, gateway, server, url, entry, graph, info;
const submissions = [], uploads = [], logs = [];
let localOutput = JSON.stringify({ reply: "已整理提示词，尚未生成媒体。", generate: true, prompt: "一只猫坐在窗边，雨夜，暖色侧光。" });
let onHistory = null, onDelete = null;
const lockedModel = "minimax_h3_ref2va_hyperflow_flash_int8_convrot.safetensors";
const settings = { kind: "image", imageModel: "qwen21", videoMode: "text", frameMode: "first", ratio: "16:9", resolution: 768, seconds: 8 };

before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "home-agent-http-"));
  const workflows = path.join(root, "workflows");
  await fsp.mkdir(workflows);
  const registry = JSON.parse(await fsp.readFile(new URL("../workflows/registry.json", import.meta.url), "utf8"));
  entry = registry.workflows.find((item) => item.id === HOME_VIDEO_WORKFLOW);
  graph = JSON.parse(await fsp.readFile(new URL(`../workflows/${entry.file}`, import.meta.url), "utf8"));
  await fsp.copyFile(new URL(`../workflows/${entry.file}`, import.meta.url), path.join(workflows, entry.file));
  await fsp.writeFile(path.join(workflows, "registry.json"), JSON.stringify({ version: 1, workflows: [entry] }));
  info = {};
  for (const node of Object.values(graph)) {
    const required = (info[node.class_type] ??= { input: { required: {} } }).input.required;
    for (const [key, value] of Object.entries(node.inputs)) {
      if (typeof value === "string" && /\.(safetensors|engine)$/.test(value)) required[key] = [[value]];
    }
  }
  for (const type of ["LoadImage", "LoadVideo", "LoadAudio", "VHS_LoadVideoPath"]) info[type] = { input: { required: {} } };
  gateway = await createGatewayApp({
    comfyUrl: "http://127.0.0.1:1", comfyDir: "", comfyFrontendDir: "", comfyWorkflowsDir: "", workflowDir: workflows,
    desktopDistribution: true, scanOnStart: false, watchWorkflows: false, updateEnabled: false,
    resourcesIndexUrl: "", resourcesIndexUrlBackup: "", dataDir: path.join(root, "data"), outputDir: path.join(root, "outputs"),
    requestTimeoutMs: 1000, videoTimeoutMs: 1000, pollIntervalMs: 1,
  });
  for (const level of ["info", "warn", "error"]) gateway.logger[level] = (message) => logs.push(message);
  Object.assign(gateway.comfy, {
    systemStats: async () => ({}), objectInfo: async () => info, folderPaths: async () => ({}),
    uploadImage: async (_buffer, filename, mime) => {
      const value = { name: filename, subfolder: "mock-input", type: "input" };
      uploads.push({ ...value, mime });
      return value;
    },
    submit: async (workflow) => { submissions.push(workflow); return { promptId: `local-${submissions.length}` }; },
    request: async (route, options) => {
      if (route === "/queue") { onDelete?.(JSON.parse(options.body)); return {}; }
      if (route.startsWith("/history/")) {
        if (onHistory) return onHistory(options);
        return { [route.split("/").at(-1)]: { status: { completed: true }, outputs: { "4": { text: [localOutput] } } } };
      }
      assert.fail(`不应请求真实 ComfyUI：${route}`);
    },
  });
  gateway.setup.setRuntimeProblemProvider(() => []);
  await gateway.setup.scan();
  gateway.tasks.enqueue = () => {};
  server = gateway.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  onHistory = null;
  onDelete = null;
  if (gateway) await stopGateway({ ...gateway, server });
  if (root) await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function json(endpoint, data, method = "POST") {
  const response = await fetch(url + endpoint, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  return { status: response.status, data: await response.json() };
}
async function video(mode, media = [], params = {}) {
  const body = new FormData();
  body.set("model", HOME_VIDEO_WORKFLOW);
  if (mode !== undefined) body.set("mode", mode);
  body.set("prompt", "测试视频提示词");
  body.set("seconds", "8");
  body.set("size", "448x256");
  body.set("params", JSON.stringify(params));
  body.set("source_duration_seconds", "3");
  for (const [index, item] of media.entries()) {
    const kind = typeof item === "string" ? item : item.kind;
    const field = typeof item === "string" ? `${kind}[]` : item.field;
    const ext = { image: "png", video: "mp4", audio: "wav" }[kind];
    const mime = typeof item === "string" ? `${kind}/${ext}` : item.mime || `${kind}/${ext}`;
    body.append(field, new Blob([kind === "image" ? "首尾相同内容" : `素材${index}`], { type: mime }), `same.${ext}`);
  }
  const response = await fetch(url + "/v1/videos", { method: "POST", body });
  return { status: response.status, data: await response.json() };
}

test("POST /api/home/agent 契约及动态本地设置，响应不包含 settings 或模型", async () => {
  for (const model of ["home-chat-a.gguf", "folder/home-chat-b.gguf"]) {
    assert.equal((await json("/api/settings/local-llm", { model }, "PUT")).status, 200);
    const result = await json("/api/home/agent", { prompt: "雨夜窗边的猫", settings, history: [], attachments: [] });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.deepEqual(result.data, { ok: true, ...JSON.parse(localOutput) });
    assert.equal(submissions.at(-1)["1"].inputs.model, model);
    assert.equal(submissions.at(-1)["1"].inputs.mmproj, "None");
  }
});

test("Agent 错误采用标准 envelope，解析错误不泄露原文和密钥", async () => {
  const before = submissions.length;
  const invalid = await json("/api/home/agent", { prompt: "缺设置" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, "home_agent_invalid_request");
  assert.equal(submissions.length, before);
  const secret = "private-key-do-not-log";
  for (const route of ["/api/home/agent", "/api/home/agent/", "/API/HOME/AGENT"]) {
    const response = await fetch(url + route, { method: "POST", headers: { "content-type": "application/json" }, body: `{"apiKey":"${secret}" broken}` });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "invalid_json");
  }
  const oversized = await json("/api/home/agent", { prompt: secret + "x".repeat(16 * 1024 * 1024), settings });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.data.error.code, "request_too_large");
  assert.equal(logs.some((line) => line.includes(secret)), false);
  const saved = localOutput;
  localOutput = "不是JSON，不得回退";
  try {
    const result = await json("/api/home/agent", { prompt: "private-prompt-do-not-log", settings });
    assert.equal(result.status, 502);
    assert.equal(result.data.error.code, "home_agent_invalid_output");
    assert.equal(logs.some((line) => /private-prompt-do-not-log|不是JSON，不得回退/.test(line)), false);
  } finally { localOutput = saved; }
});

test("HTTP 断开只取消当前 Agent 等待及排队项", async () => {
  const controller = new AbortController();
  let entered, upstreamSignal;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const removed = new Promise((resolve) => { onDelete = resolve; });
  onHistory = (options) => { upstreamSignal = options.signal; entered(); return new Promise(() => {}); };
  try {
    const pending = fetch(url + "/api/home/agent", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "雨夜窗边的猫", settings }), signal: controller.signal });
    await waiting;
    const id = `local-${submissions.length}`;
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.deepEqual(await removed, { delete: [id] });
    assert.equal(upstreamSignal.aborted, true);
  } finally { onHistory = null; onDelete = null; }
});

test("HTTP chat 不需要生成参数，模型要求生成也不能生效", async () => {
  const result = await json("/api/home/agent", { prompt: "只讨论风格", settings: { kind: "chat" } });
  assert.equal(result.status, 200);
  assert.equal(result.data.generate, false);
  assert.match(result.data.reply, /未执行或提交/);
  assert.equal(result.data.prompt, JSON.parse(localOutput).prompt);
});

test("首页独立请求体允许视觉输入，实时读取 mmproj 和 handler，缺配置拒绝", async () => {
  const bytes = Buffer.alloc(128 * 1024);
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGfoAAAAASUVORK5CYII=", "base64").copy(bytes);
  const request = { prompt: "根据图片反推提示词", settings: { kind: "chat" }, attachments: [{ kind: "image", name: "参考.png", visual: [{ dataUrl: `data:image/png;base64,${bytes.toString("base64")}` }] }] };
  const before = uploads.length;
  await json("/api/settings/local-llm", { model: "vision-http.gguf", mmproj: "None", chatHandler: "None" }, "PUT");
  const absent = await json("/api/home/agent", request);
  assert.equal(absent.status, 400);
  assert.equal(absent.data.error.code, "local_llm_invalid_config");
  assert.equal(uploads.length, before);
  for (const [mmproj, chatHandler] of [["projector-a.gguf", "Vision-A"], ["projector-b.gguf", "Vision-B"]]) {
    await json("/api/settings/local-llm", { mmproj, chatHandler }, "PUT");
    const result = await json("/api/home/agent", request);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.generate, false);
    const graph = submissions.at(-1);
    assert.equal(graph["1"].inputs.mmproj, mmproj);
    assert.equal(graph["1"].inputs.chat_handler, chatHandler);
    assert.deepEqual(graph["3"].inputs.images, ["9200", 0]);
    assert.equal(graph["9101"].class_type, "LoadImage");
  }
  assert.equal(uploads.length, before + 2);
});

async function streamRequest(data, options = {}) {
  return fetch(url + "/api/home/agent", { method: "POST", headers: { "content-type": "application/json", accept: "application/x-ndjson" }, body: JSON.stringify(data), ...options });
}
const readEvents = async (response) => (await response.text()).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("NDJSON 首批步骤立即送达，模型完成后发送结束步骤和唯一 result", async () => {
  let complete, entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  onHistory = () => { entered(); return new Promise((resolve) => { complete = resolve; }); };
  const saved = localOutput;
  localOutput = JSON.stringify({ reply: "这是解释", generate: false, prompt: "反推提示词" });
  try {
    const response = await streamRequest({ prompt: "反推提示词", settings: { kind: "chat" } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/x-ndjson/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    let text = decoder.decode(first.value, { stream: true });
    assert.equal(first.done, false);
    assert.equal(JSON.parse(text.split("\n")[0]).step.id, "validate");
    assert.doesNotMatch(text, /"type":"result"/);
    await waiting;
    complete({ [`local-${submissions.length}`]: { status: { completed: true }, outputs: { "4": { text: [localOutput] } } } });
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    const events = text.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.at(-1), { type: "result", ok: true, ...JSON.parse(localOutput) });
    assert.equal(events.filter((event) => event.type === "result").length, 1);
    assert.deepEqual(events.filter((event) => event.type === "step" && event.step.id === "model").map((event) => event.step.status), ["running", "completed"]);
    assert.equal(events.at(-2).step.status, "completed");
    assert.ok(events.at(-2).step.finishedAt);
  } finally { onHistory = null; localOutput = saved; }
});

test("NDJSON 结构失败和上游失败都有终止步骤及脱敏 error，不悬挂响应", async () => {
  const saved = localOutput;
  try {
    localOutput = "private-key-do-not-log 非 JSON 思考原文";
    let events = await readEvents(await streamRequest({ prompt: "private-prompt-do-not-log", settings: { kind: "chat" } }));
    assert.equal(events.at(-2).step.status, "failed");
    assert.equal(events.at(-2).step.id, "validate-output");
    assert.equal(events.at(-1).type, "error");
    assert.equal(events.at(-1).error.code, "home_agent_invalid_output");
    assert.equal(events.some((event) => event.type === "result"), false);
    assert.doesNotMatch(JSON.stringify(events), /private-key-do-not-log|private-prompt-do-not-log|思考原文/);
    onHistory = async () => { throw new Error("private-key-do-not-log 上游异常"); };
    events = await readEvents(await streamRequest({ prompt: "你好", settings: { kind: "chat" } }));
    assert.equal(events.at(-2).step.id, "model");
    assert.equal(events.at(-2).step.status, "failed");
    assert.equal(events.at(-1).error.code, "home_agent_failed");
    assert.doesNotMatch(JSON.stringify(events), /private-key-do-not-log|上游异常/);
  } finally { localOutput = saved; onHistory = null; }
});

test("NDJSON 校验失败立即结束；JSON 解析器错误也使用流式 error", async () => {
  const before = submissions.length;
  const events = await readEvents(await streamRequest({ prompt: "缺设置" }));
  assert.deepEqual(events.map((event) => event.type), ["step", "step", "error"]);
  assert.equal(events[0].step.status, "running");
  assert.equal(events[1].step.status, "failed");
  assert.equal(events[2].error.code, "home_agent_invalid_request");
  const invalid = await streamRequest({}, { body: '{"apiKey":"private-key-do-not-log" broken}' });
  assert.equal(invalid.status, 400);
  assert.match(invalid.headers.get("content-type"), /application\/x-ndjson/);
  const errors = await readEvents(invalid);
  assert.equal(errors[0].error.code, "invalid_json");
  assert.doesNotMatch(JSON.stringify(errors), /private-key-do-not-log/);
  assert.equal(submissions.length, before);
});

test("NDJSON 主动取消送出 cancelled 步骤和错误，仅删除当前排队项", async () => {
  let entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const removed = new Promise((resolve) => { onDelete = resolve; });
  onHistory = () => { entered(); return new Promise(() => {}); };
  try {
    const response = await streamRequest({ prompt: "你好", settings: { kind: "chat" } });
    await waiting;
    const id = `local-${submissions.length}`;
    gateway.abortActiveRequests();
    const events = await readEvents(response);
    assert.equal(events.at(-2).step.status, "cancelled");
    assert.equal(events.at(-2).step.id, "model");
    assert.equal(events.at(-1).error.code, "cancelled");
    assert.equal(events.some((event) => event.type === "result"), false);
    assert.deepEqual(await removed, { delete: [id] });
  } finally { onHistory = null; onDelete = null; }
});

test("NDJSON 客户端读取时断开会取消模型，不影响其他任务", async () => {
  const controller = new AbortController();
  let entered, upstreamSignal;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const removed = new Promise((resolve) => { onDelete = resolve; });
  onHistory = (options) => { upstreamSignal = options.signal; entered(); return new Promise(() => {}); };
  try {
    const response = await streamRequest({ prompt: "你好", settings: { kind: "chat" } }, { signal: controller.signal });
    await waiting;
    const id = `local-${submissions.length}`;
    const body = response.text();
    controller.abort();
    await assert.rejects(body, { name: "AbortError" });
    assert.deepEqual(await removed, { delete: [id] });
    assert.equal(upstreamSignal.aborted, true);
  } finally { onHistory = null; onDelete = null; }
});

test("Hyperflow 文生不接受任何参考，非法模式和素材超限在上传前报错", async () => {
  const count = uploads.length;
  for (const [mode, media, params, code] of [
    ["unknown", [], {}, "invalid_video_mode"],
    ["text", ["image"], {}, "unsupported_video_media"],
    ["text", ["audio"], {}, "unsupported_video_media"],
    ["text", ["video"], {}, "unsupported_video_media"],
    ["frames", ["video"], {}, "unsupported_video_media"],
    ["frames", ["audio"], {}, "unsupported_video_media"],
    ["frames", [], { frameMode: "both" }, "missing_reference_image"],
    ["frames", ["image"], { frameMode: "both" }, "missing_reference_image"],
    ["frames", ["image", "image"], { frameMode: "first" }, "too_many_reference_media"],
    ["frames", ["image", "image"], { frameMode: "last" }, "too_many_reference_media"],
    ["frames", ["image", "image", "image"], { frameMode: "both" }, "too_many_reference_media"],
    ["frames", ["image"], { frameMode: "other" }, "invalid_frame_mode"],
    ["reference", [], {}, "missing_reference_media"],
    ["reference", Array(7).fill("image"), {}, "too_many_reference_media"],
    ["reference", Array(2).fill("video"), {}, "too_many_reference_media"],
    ["reference", Array(3).fill("audio"), {}, "too_many_reference_media"],
    ["reference", [{ kind: "image", field: "unknown" }], {}, "unsupported_video_media"],
    ["frames", [{ kind: "video", field: "image[]" }], {}, "unsupported_video_media"],
  ]) {
    const result = await video(mode, media, params);
    assert.equal(result.status, 400, JSON.stringify(result));
    assert.equal(result.data.error.code, code);
  }
  assert.equal(uploads.length, count);
});

test("Hyperflow 三模式合法输入保留所有素材，相同内容双帧不得去重", async () => {
  for (const [mode, media, params] of [
    ["text", [], {}], [undefined, [], {}],
    ["frames", ["image"], { frameMode: "first" }],
    ["frames", ["image"], { frameMode: "last" }],
    ["frames", ["image", "image"], { frameMode: "both" }],
    ["frames", [{ kind: "image", field: "first_frame" }, { kind: "image", field: "last_frame" }], { frameMode: "both" }],
    ["reference", ["audio"], {}], ["reference", ["video"], {}],
    ["reference", [...Array(6).fill("image"), "video", "audio", "audio"], {}],
  ]) {
    const result = await video(mode, media, params);
    assert.equal(result.status, 200, JSON.stringify(result));
    const task = gateway.tasks.get(result.data.id);
    assert.equal(task.model, HOME_VIDEO_WORKFLOW);
    assert.equal(task.request.mode, mode ?? "text");
    assert.equal(task.request.images.length + task.request.videos.length + task.request.audios.length, media.length);
  }
});

test("旧桌面注册表无需改写也会锁定 Hyperflow，用户改动其他字段保留", async () => {
  const dir = path.join(root, "legacy-desktop");
  await fsp.mkdir(dir);
  await fsp.copyFile(new URL(`../workflows/${entry.file}`, import.meta.url), path.join(dir, entry.file));
  const raw = { ...entry, strictModelNames: false, label: "用户自定义名称" };
  const serialized = JSON.stringify({ version: 1, workflows: [raw] });
  await fsp.writeFile(path.join(dir, "registry.json"), serialized);
  const registry = createRegistry({ dir });
  await registry.load();
  const loaded = registry.resolve(HOME_VIDEO_WORKFLOW);
  assert.equal(loaded.strictModelNames, true);
  assert.equal(loaded.label, raw.label);
  assert.equal(await fsp.readFile(path.join(dir, "registry.json"), "utf8"), serialized);
  const altered = structuredClone(graph);
  altered["4"].inputs.unet_name = "other.safetensors";
  assert.equal(workflowModelCompatibilityProblems(loaded, altered).length, 1);
  altered["4"].inputs.unet_name = `H3\\${lockedModel}`;
  assert.equal(workflowModelCompatibilityProblems(loaded, altered).length, 0);
});

test("Hyperflow 工作流绑定选择三模式和首尾，不改变固定权重", () => {
  assert.equal(entry.strictModelNames, true);
  const uploadedImages = [{ name: "first.png" }, { name: "same.png" }];
  for (const [mode, frameMode, taskType, count] of [["text", "first", "auto", 0], ["frames", "first", "I2VA", 1], ["frames", "last", "L2VA", 1], ["frames", "both", "FL2VA", 2], ["reference", "first", "Ref2VA", 2]]) {
    const bound = applyBindings(graph, entry, buildContext({ prompt: "完整提示词", mode, uploadedImages: uploadedImages.slice(0, count), params: { frameMode }, seconds: 8 }));
    assert.equal(bound["4"].inputs.unet_name, lockedModel);
    assert.equal(bound["76"].inputs.task_type, taskType);
    if (mode === "frames") {
      assert.equal(Boolean(bound["76"].inputs.first_frame), frameMode !== "last");
      assert.equal(Boolean(bound["76"].inputs.last_frame), frameMode !== "first");
    }
  }
});

test("Hyperflow setup 拒绝模糊和手选别名，允许唯一同名目录；其他工作流继续允许别名", async () => {
  const fixtureDir = path.join(root, "strict-setup");
  const regular = { ...entry, id: "regular-video", name: "regular-video", strictModelNames: false, workflow: graph };
  const locked = { ...entry, workflow: graph };
  const objectInfo = structuredClone(info);
  const alternative = "minimax_h3_ref2va_other_int8.safetensors";
  objectInfo.HyperFlowINT8Loader.input.required.unet_name = [[alternative]];
  const manager = createSetupManager({
    config: { dataDir: fixtureDir, comfyDir: "", comfyWorkflowsDir: "", maxWorkflowBytes: 5 * 1024 * 1024 },
    registry: { list: () => [locked, regular], resolve: (id) => id === locked.id ? locked : regular, scan: async () => ({}) },
    comfy: { systemStats: async () => ({}), objectInfo: async () => objectInfo },
    mainModelFile: () => alternative,
  });
  await manager.scan();
  assert.equal(manager.isAvailable(locked.id), false);
  await manager.setModelAlias({ classType: "HyperFlowINT8Loader", input: "unet_name", from: lockedModel, to: alternative });
  assert.equal(manager.modelAliasFor("HyperFlowINT8Loader", "unet_name", lockedModel, null, locked), "");
  assert.equal(manager.modelAliasFor("HyperFlowINT8Loader", "unet_name", lockedModel), alternative);
  const specs = discoverModelLoaderSpecs(objectInfo);
  assert.throws(() => applyModelAliases(graph, (type, _field, value) => type === "HyperFlowINT8Loader" ? alternative : value, specs, locked), { code: "strict_model_mismatch" });
  assert.equal(applyModelAliases(graph, manager.modelAliasFor, specs, regular)["4"].inputs.unet_name, alternative);
  objectInfo.HyperFlowINT8Loader.input.required.unet_name = [[`models/${lockedModel}`]];
  await manager.scan();
  assert.equal(manager.isAvailable(locked.id), true);
  assert.equal(applyModelAliases(graph, manager.modelAliasFor, specs, locked)["4"].inputs.unet_name, `models/${lockedModel}`);
  objectInfo.HyperFlowINT8Loader.input.required.unet_name[0].push(`other/${lockedModel}`);
  await manager.scan();
  assert.equal(manager.isAvailable(locked.id), false);
});

test("Hyperflow runner 忽略全局底模替换，提交原始固定权重而不执行 GPU", async () => {
  let submitted;
  await runWorkflow({
    entry: { ...entry, workflow: graph, mainModelFile: "other.safetensors" },
    context: buildContext({ prompt: "提示词", mode: "text", seconds: 8 }),
    loaderSpecs: discoverModelLoaderSpecs(info),
    comfy: {
      submit: async (value) => { submitted = value; return { promptId: "mock-video" }; },
      history: async () => ({ status: { completed: true }, outputs: { "80": { videos: [{ filename: "mock.mp4", type: "output" }] } } }),
      view: async () => ({ buffer: Buffer.from("纯 mock"), mimeType: "video/mp4" }),
    },
  });
  assert.equal(submitted["4"].inputs.unet_name, lockedModel);
});
