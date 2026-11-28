import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { before, after, test } from "node:test";
import { createGatewayApp, stopGateway } from "../src/server.js";
import { createTaskStore } from "../src/tasks.js";
import h3ObjectInfo from "./fixtures/h3-prompt-object-info.json" with { type: "json" };

process.env.DISABLE_NODE_BOOTSTRAP = "1";
const mode = "文生视频(T2VA)";
const text = "integrated_multimodal_description:\n[Shot 1] 黄昏街道，镜头缓慢前移。\n\noverall_soundscape:\n街道环境声。\n\nnon_diegetic_music:\n无配乐。";
const history = () => ({ status: { completed: true }, outputs: { "4": { text: [text] } } });
let root, gateway, server, url;
const submissions = [], cancellations = [], uploads = [];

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

const blockedPorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

async function listen(server) {
  // 仅排除 Fetch 禁用端口，兼容本机低位动态端口范围。
  for (let attempt = 0; attempt < 20; attempt += 1) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address().port;
    if (!blockedPorts.has(port)) return `http://127.0.0.1:${port}`;
    await new Promise((resolve) => server.close(resolve));
  }
  throw new Error("没有可用测试端口");
}

before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "prompt-tasks-http-"));
  const workflowDir = path.join(root, "workflows");
  await fsp.mkdir(workflowDir);
  await fsp.writeFile(path.join(workflowDir, "registry.json"), JSON.stringify({ version: 1, workflows: [] }));
  gateway = await createGatewayApp({
    comfyUrl: "http://127.0.0.1:1", comfyDir: "", comfyFrontendDir: "", comfyWorkflowsDir: "", workflowDir,
    desktopDistribution: true, scanOnStart: false, watchWorkflows: false, updateEnabled: false,
    resourcesIndexUrl: "", resourcesIndexUrlBackup: "", dataDir: path.join(root, "data"), outputDir: path.join(root, "data", "outputs"),
    requestTimeoutMs: 5000, pollIntervalMs: 5,
  });
  Object.assign(gateway.comfy, {
    objectInfo: async () => structuredClone(h3ObjectInfo),
    submit: async (workflow, { signal }) => {
      const promptId = `prompt-${submissions.length + 1}`;
      submissions.push({ workflow, signal, promptId });
      return { promptId };
    },
    history: async () => history(),
    cancel: async (id) => { cancellations.push(id); },
    request: async (endpoint, options) => {
      assert.equal(endpoint, "/upload/image");
      uploads.push(options);
      return { name: options.body.get("image").name, subfolder: "", type: "input" };
    },
    uploadImage: async (_buffer, filename) => ({ name: filename, subfolder: "", type: "input" }),
  });
  server = http.createServer(gateway.app);
  url = await listen(server);
});

after(async () => {
  if (gateway) await stopGateway(gateway);
  if (server) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  if (gateway) await gateway.tasks.persistNow();
  if (root) await fsp.rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function body(id, values = {}) {
  return { async: true, task_id: id, prompt: "黄昏街道", mode, duration: 6, ...values };
}

function form(id, values = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries(body(id, values))) if (value !== undefined) data.set(key, String(value));
  data.set("image", new Blob(["图片私密标记"], { type: "image/png" }), "input.png");
  return data;
}

async function post(endpoint, data) {
  const response = await fetch(`${url}${endpoint}`, {
    method: "POST", body: data instanceof FormData ? data : data === undefined ? undefined : JSON.stringify(data),
    headers: data instanceof FormData || data === undefined ? {} : { "content-type": "application/json" },
  });
  return { status: response.status, data: await response.json() };
}

const optimize = (data) => post("/v1/prompts/optimize", data);
const cancel = (id) => post(`/v1/tasks/${id}/cancel`);
const get = async (id) => (await fetch(`${url}/v1/tasks/${id}`)).json();
async function terminal(id) {
  const result = await waitFor(async () => {
    const task = await get(id);
    return ["completed", "failed", "cancelled"].includes(task.status) && task;
  });
  await gateway.tasks.persistNow();
  return result;
}

function rawRequest(data) {
  const encoded = Buffer.from(JSON.stringify(data));
  const request = http.request(`${url}/v1/prompts/optimize`, { method: "POST", headers: {
    "content-type": "application/json", "content-length": encoded.length,
  } });
  request.on("error", () => {});
  request.end(encoded);
  return request;
}

async function disconnect(request) {
  const closed = new Promise((resolve) => request.once("close", resolve));
  request.destroy();
  await closed;
}

test("202返回后断开连接，任务继续执行，原ID查询获得文本结果", async (t) => {
  const id = "optimize_disconnect_after_202";
  const release = deferred();
  t.mock.method(gateway.comfy, "history", async (_id, { signal }) => {
    await release.promise;
    assert.equal(signal.aborted, false);
    return history();
  });
  t.after(() => release.resolve());
  const request = rawRequest(body(id));
  const [response] = await once(request, "response");
  assert.equal(response.statusCode, 202);
  let received = "";
  for await (const chunk of response) received += chunk;
  const accepted = JSON.parse(received);
  assert.equal(accepted.id, id);
  assert.equal(accepted.object, "prompt_optimization");
  assert.equal(accepted.kind, "prompt_optimization");
  assert.equal(accepted.status, "running");
  assert.ok(accepted.progress > 0 && accepted.progress < 1);
  request.destroy();
  release.resolve();
  const completed = await terminal(id);
  assert.equal(completed.status, "completed");
  assert.equal(completed.progress, 1);
  assert.deepEqual(completed.result, { prompt: text, mode, duration: 6 });
  assert.equal(completed.file, null);
  assert.equal(completed.url, null);
  assert.deepEqual(completed.outputFiles, []);
});

test("202回包丢失后同ID重提幂等，首个await前已能查询和取消", async (t) => {
  const id = "optimize_disconnect_before_202";
  const count = submissions.length;
  const entered = deferred(), release = deferred(), done = deferred();
  const original = gateway.tasks.persistNow;
  const persistence = t.mock.method(gateway.tasks, "persistNow", async () => {
    await original();
    entered.resolve();
    await release.promise;
  });
  t.mock.method(gateway.comfy, "history", async () => { await done.promise; return history(); });
  t.after(() => { release.resolve(); done.resolve(); });
  const request = rawRequest(body(id));
  await entered.promise;
  assert.equal((await get(id)).status, "running");
  assert.ok(JSON.parse(await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8")).tasks.some((item) => item.id === id));
  await disconnect(request);
  release.resolve();
  persistence.mock.restore();
  const repeated = await optimize(body(id, { prompt: "不应覆盖初次输入" }));
  assert.equal(repeated.status, 202);
  assert.equal(repeated.data.id, id);
  assert.equal(submissions.length, count + 1);
  assert.equal(submissions.at(-1).signal.aborted, false);
  done.resolve();
  const completed = await terminal(id);
  assert.equal(completed.status, "completed");
  assert.deepEqual((await optimize(body(id))).data.result, completed.result);
  assert.equal(submissions.length, count + 1);
});

test("并发同ID提交只上传和优化一次，mode等原参数不变", async (t) => {
  const id = "optimize_duplicate";
  const count = submissions.length, uploadCount = uploads.length;
  const gate = deferred();
  const original = gateway.comfy.request;
  t.mock.method(gateway.comfy, "request", async (...args) => { await gate.promise; return original(...args); });
  t.after(() => gate.resolve());
  const values = { mode: "全参考模式(Reference to Video)", seconds: 9, duration: undefined, reference_note: "保留窗边光线", language: "en" };
  const replies = await Promise.all([optimize(form(id, values)), optimize(form(id, values))]);
  for (const reply of replies) {
    assert.equal(reply.status, 202);
    assert.equal(reply.data.id, id);
  }
  assert.equal(submissions.length, count);
  gate.resolve();
  const completed = await terminal(id);
  assert.equal(completed.status, "completed");
  assert.equal(uploads.length, uploadCount + 1);
  assert.equal(submissions.length, count + 1);
  const workflow = submissions.at(-1).workflow;
  assert.equal(workflow["2"].inputs["任务类型"], values.mode);
  assert.equal(workflow["2"].inputs["视频时长"], 9);
  assert.equal(workflow["2"].inputs["参考素材说明"], values.reference_note);
  assert.match(workflow["3"].inputs.system_prompt, /English/);
  assert.equal(uploads.at(-1).signal, submissions.at(-1).signal);
});

test("排队任务取消后不准备图片、不提交，运行任务取消真调用后端", async (t) => {
  const running = "optimize_cancel_running", queued = "optimize_cancel_queued";
  const count = submissions.length, uploadCount = uploads.length, cancelCount = cancellations.length;
  t.mock.method(gateway.comfy, "history", (_id, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  assert.equal((await optimize(body(running))).status, 202);
  await waitFor(() => gateway.tasks.get(running).promptId);
  const reply = await optimize(form(queued));
  assert.equal(reply.data.status, "queued");
  assert.equal((await cancel(queued)).data.status, "cancelled");
  await cancel(running);
  assert.equal((await terminal(running)).status, "cancelled");
  assert.equal(submissions.at(-1).signal.aborted, true);
  assert.deepEqual(cancellations.slice(cancelCount), [submissions.at(-1).promptId]);
  assert.equal(submissions.length, count + 1);
  assert.equal(uploads.length, uploadCount);
  for (const id of [running, queued]) {
    const retried = await optimize(body(id));
    assert.equal(retried.data.status, "cancelled");
    assert.equal(retried.data.result, null);
  }
  assert.equal(submissions.length, count + 1);
});

for (const stage of ["upload", "objectInfo", "submit", "history"]) {
  test(`${stage}期间取消：迟到完成不能提交或覆盖cancelled`, async (t) => {
    const id = `optimize_cancel_${stage}`;
    const count = submissions.length, cancelCount = cancellations.length;
    const entered = deferred(), release = deferred();
    let captured;
    const method = stage === "upload" ? "request" : stage;
    const original = gateway.comfy[method];
    t.mock.method(gateway.comfy, method, async (...args) => {
      captured = args.at(-1)?.signal || args[0]?.signal;
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    t.after(() => release.resolve());
    assert.equal((await optimize(stage === "upload" ? form(id) : body(id))).status, 202);
    await entered.promise;
    const response = await cancel(id);
    assert.equal(response.status, 200);
    assert.equal(captured.aborted, true);
    release.resolve();
    const cancelled = await terminal(id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.result, null);
    assert.equal(cancelled.error, "任务已取消");
    assert.equal(submissions.length, count + (["submit", "history"].includes(stage) ? 1 : 0));
    assert.equal(cancellations.length, cancelCount + (["submit", "history"].includes(stage) ? 1 : 0));
    assert.equal(gateway.tasks.get(id)._run, undefined);
  });
}

test("输入准备的HTTP传输收到任务signal，取消关闭真实上传连接", async (t) => {
  const entered = deferred(), closed = deferred();
  const uploadServer = http.createServer((req, res) => {
    req.resume();
    res.once("close", () => closed.resolve());
    entered.resolve();
  });
  const upstream = await listen(uploadServer);
  t.after(() => new Promise((resolve) => { uploadServer.close(resolve); uploadServer.closeAllConnections(); }));
  t.mock.method(gateway.comfy, "request", async (endpoint, options) => (await fetch(`${upstream}${endpoint}`, options)).json());
  const id = "optimize_abort_upload_socket", count = submissions.length;
  assert.equal((await optimize(form(id))).status, 202);
  await entered.promise;
  await cancel(id);
  assert.equal((await terminal(id)).status, "cancelled");
  await closed.promise;
  assert.equal(submissions.length, count);
});

for (const stage of ["history", "submit"]) {
  test(`${stage}底层取消reject后保持可查非终态，再次停止成功且不重复优化`, async (t) => {
    const id = `optimize_cancel_failed_${stage}`;
    const count = submissions.length;
    const entered = deferred(), releaseSubmit = deferred();
    if (stage === "submit") {
      const submit = gateway.comfy.submit;
      t.mock.method(gateway.comfy, "submit", async (...args) => {
        entered.resolve();
        await releaseSubmit.promise;
        return submit(...args);
      });
      t.after(() => releaseSubmit.resolve());
    }
    t.mock.method(gateway.comfy, "history", (_id, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const calls = [];
    let rejectCancel = true;
    t.mock.method(gateway.comfy, "cancel", async (promptId) => {
      calls.push(promptId);
      if (rejectCancel) throw new Error("秘密凭据 sk-private-cancel");
    });
    await optimize(body(id));
    if (stage === "submit") await entered.promise;
    else await waitFor(() => gateway.tasks.get(id).promptId);
    await cancel(id);
    releaseSubmit.resolve();
    await waitFor(() => gateway.tasks.get(id).cancelFailed && !gateway.tasks.get(id)._controller);
    await gateway.tasks.persistNow();
    const failed = await get(id);
    assert.equal(failed.status, "cancelling");
    assert.equal(failed.cancelFailed, true);
    assert.equal(failed.completedAt, null);
    assert.equal(failed.promptId, submissions.at(-1).promptId);
    assert.match(failed.error, /取消失败/);
    assert.doesNotMatch(JSON.stringify(failed), /sk-private-cancel/);
    const persisted = JSON.parse(await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8"));
    const snapshot = persisted.tasks.find((item) => item.id === id);
    assert.equal(snapshot.status, "cancelling");
    assert.equal(snapshot.cancelFailed, true);
    assert.equal(snapshot.completedAt, null);
    assert.equal((await optimize(body(id))).data.cancelFailed, true);
    assert.equal(submissions.length, count + 1);
    const retryFailed = await cancel(id);
    assert.equal(retryFailed.status, 200);
    assert.equal(retryFailed.data.status, "cancelling");
    assert.equal(retryFailed.data.cancelFailed, true);
    assert.doesNotMatch(JSON.stringify(retryFailed.data), /sk-private-cancel/);
    rejectCancel = false;
    const retry = await cancel(id);
    assert.equal(retry.status, 200);
    assert.equal(retry.data.status, "cancelled");
    assert.equal(retry.data.cancelFailed, false);
    assert.ok(retry.data.completedAt);
    assert.equal((await get(id)).status, "cancelled");
    assert.deepEqual(calls, Array(3).fill(failed.promptId));
    assert.equal(submissions.length, count + 1);
  });
}

test("提交响应因取消丢失时明确未知promptId，不虚报cancelled或中断其他任务", async (t) => {
  const id = "optimize_cancel_unknown_prompt";
  const entered = deferred();
  t.mock.method(gateway.comfy, "submit", (_workflow, { signal }) => new Promise((_resolve, reject) => {
    entered.resolve();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  t.mock.method(gateway.comfy, "cancel", () => assert.fail("未知ID不可取消其他任务"));
  t.mock.method(gateway.comfy, "interrupt", () => assert.fail("未知ID不可全局中断"));
  await optimize(body(id));
  await entered.promise;
  await cancel(id);
  await waitFor(() => gateway.tasks.get(id).cancelFailed && !gateway.tasks.get(id)._controller);
  const unknown = await get(id);
  assert.equal(unknown.status, "cancelling");
  assert.equal(unknown.cancelFailed, true);
  assert.equal(unknown.promptId, null);
  assert.equal(unknown.completedAt, null);
  assert.match(unknown.error, /未知 promptId/);
  const retried = await cancel(id);
  assert.equal(retried.data.status, "cancelling");
  assert.equal(retried.data.cancelFailed, true);
  assert.match(retried.data.error, /未知 promptId/);
});

for (const stage of ["upload", "history"]) {
  test(`${stage}失败可查询与持久化，原始输入和异常正文不泄露`, async (t) => {
    const id = `optimize_failed_${stage}`;
    t.mock.method(gateway.comfy, stage === "upload" ? "request" : "history", async () => { throw new Error("sk-private-error data:image/png;base64,cHJpdmF0ZQ=="); });
    const reply = await optimize(form(id, { cloudApiKey: "sk-private-error", prompt: "输入私密标记" }));
    assert.equal(reply.status, 202);
    const failed = await terminal(id);
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /提示词优化失败/);
    assert.deepEqual(failed.request, {});
    const disk = await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8");
    assert.doesNotMatch(disk, /sk-private-error|base64|输入私密标记/);
    assert.equal((await optimize(body(id))).data.status, "failed");
  });
}

for (const apiFormat of ["openai", "responses", "anthropic", "gemini"]) {
  test(`云端${apiFormat}取消会中止真实上游HTTP连接`, async (t) => {
    const entered = deferred(), closed = deferred();
    const cloudServer = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => entered.resolve());
      res.once("close", () => closed.resolve());
    });
    const upstream = await listen(cloudServer);
    t.after(() => new Promise((resolve) => { cloudServer.close(resolve); cloudServer.closeAllConnections(); }));
    const id = `optimize_cloud_cancel_${apiFormat}`;
    const accepted = await optimize(body(id, { engine: "cloud", cloudBaseUrl: `${upstream}/v1`, cloudApiKey: "sk-private-cloud", cloudModel: "test-model", cloudApiFormat: apiFormat }));
    assert.equal(accepted.status, 202);
    await entered.promise;
    await cancel(id);
    assert.equal((await terminal(id)).status, "cancelled");
    await closed.promise;
    assert.doesNotMatch(await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8"), /sk-private-cloud/);
  });
}

test("云端202与完成结果不存参数、密钥或base64，tasks.json可独立load", async (t) => {
  const requests = [];
  const cloudServer = http.createServer((req, res) => {
    let input = "";
    req.on("data", (chunk) => { input += chunk; });
    req.on("end", () => {
      requests.push({ input: JSON.parse(input), authorization: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
    });
  });
  const upstream = await listen(cloudServer);
  t.after(() => new Promise((resolve) => { cloudServer.close(resolve); cloudServer.closeAllConnections(); }));
  const id = "optimize_cloud_persist";
  assert.equal((await optimize(form(id, { engine: "cloud", cloudBaseUrl: `${upstream}/v1`, cloudApiKey: "sk-private-persist", cloudModel: "private-model", prompt: "输入私密标记" }))).status, 202);
  const completed = await terminal(id);
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.result, { prompt: text, mode, duration: 6 });
  assert.equal(requests[0].authorization, "Bearer sk-private-persist");
  assert.match(requests[0].input.messages[1].content[1].image_url.url, /^data:image\/png;base64,/);
  const persisted = await fsp.readFile(path.join(root, "data", "tasks.json"), "utf8");
  assert.doesNotMatch(persisted, /sk-private-persist|private-model|base64|输入私密标记|图片私密标记/);
  const recovered = createTaskStore({ dataDir: gateway.config.dataDir });
  await recovered.load();
  const loaded = recovered.publicTask(recovered.get(id));
  assert.equal(loaded.status, "completed");
  assert.deepEqual(loaded.result, completed.result);
  assert.equal(loaded.file, null);
  assert.equal(recovered.contentPath(id), null);
  assert.equal(recovered.get("optimize_failed_upload").status, "failed");
  assert.equal(recovered.get("optimize_cancel_running").status, "cancelled");
  assert.deepEqual(await fsp.readdir(path.join(root, "data", "outputs")), []);
});

test("非async继续同步200与原字段；lyrics即使async=true也不进入任务队列", async (t) => {
  const beforeCount = gateway.tasks.list().length;
  const sync = await optimize(body("ignored", { async: false }));
  assert.equal(sync.status, 200);
  assert.equal(sync.data.ok, true);
  assert.equal(sync.data.prompt, text);
  assert.equal(sync.data.mode, mode);
  assert.equal(sync.data.duration, 6);
  assert.equal(sync.data.provider, "local");
  assert.ok(sync.data.promptId);
  assert.equal(sync.data.id, undefined);
  const readFile = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (filename, ...args) => String(filename).replaceAll("\\", "/").endsWith("/assistant/agent-provider.json")
    ? JSON.stringify({ baseUrl: "https://lyrics.invalid/v1", apiKey: "fixture-only-key", model: "fixture" }) : readFile(filename, ...args));
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (target, init) => String(target).startsWith("https://lyrics.invalid/")
    ? Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lyrics: "[Verse]\n窗边晚风慢慢吹来\n[Chorus]\n沿着灯光走向远方" }) } }] }))) : realFetch(target, init));
  const lyrics = await optimize(body("optimize_lyrics_ignored", { task: "lyrics" }));
  assert.equal(lyrics.status, 200);
  assert.equal(lyrics.data.ok, true);
  assert.match(lyrics.data.lyrics, /\[Verse\]/);
  assert.equal(lyrics.data.id, undefined);
  assert.equal(gateway.tasks.list().length, beforeCount);
});

test("旧同步断线仍取消本地优化，不建立持久任务", async (t) => {
  const entered = deferred();
  t.mock.method(gateway.comfy, "history", (_id, { signal }) => new Promise((_resolve, reject) => {
    entered.resolve();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const count = cancellations.length, taskCount = gateway.tasks.list().length;
  const request = rawRequest(body("ignored", { async: false }));
  await entered.promise;
  await disconnect(request);
  await waitFor(() => cancellations.length === count + 1);
  assert.equal(submissions.at(-1).signal.aborted, true);
  assert.equal(gateway.tasks.list().length, taskCount);
});

test("服务端生成optimize_ ID；非法ID和跨类型冲突拒绝且不执行", async () => {
  const generated = await optimize(body(undefined));
  assert.equal(generated.status, 202);
  assert.match(generated.data.id, /^optimize_[a-zA-Z0-9_-]+$/);
  assert.equal((await terminal(generated.data.id)).status, "completed");
  const count = submissions.length;
  for (const id of ["", "../bad", "video_reuse", `optimize_${"a".repeat(101)}`]) {
    const response = await optimize(body(id));
    assert.equal(response.status, 400);
    assert.equal(response.data.error.code, "invalid_task_id");
  }
  gateway.tasks.create({ id: "optimize_wrong_kind", object: "model3d", kind: "model3d" });
  const collision = await optimize(body("optimize_wrong_kind"));
  assert.equal(collision.status, 409);
  assert.equal(collision.data.error.code, "task_id_conflict");
  await gateway.tasks.cancel("optimize_wrong_kind");
  assert.equal(submissions.length, count);
  assert.equal((await cancel("optimize_missing")).status, 404);
});
