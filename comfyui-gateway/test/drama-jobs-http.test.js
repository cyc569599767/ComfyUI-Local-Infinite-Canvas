import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createGatewayApp, stopGateway } from "../src/server.js";
import { createDramaStore } from "../src/drama-projects.js";

// HTTP 与落盘使用真实网关；云端/ComfyUI 都是 fixture，不代表实际模型验收。
test("真实HTTP后台文本：断开响应后继续逐单元保存，GET恢复、幂等、并发保护及日志持久", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drama-bg-http-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const previous = process.env.DISABLE_NODE_BOOTSTRAP; process.env.DISABLE_NODE_BOOTSTRAP = "1";
  let release, entered; const submitted = new Promise((r) => { entered = r; }); const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const cloud = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw); calls++;
    if (calls === 1) { entered(); await gate; }
    const prompt = payload.messages?.[0]?.content || "";
    const content = /单章|chapter_outline|chapterOutline|下一章/.test(prompt) ? { title: "测试章", outline: "测试章纲" } : { title: "测试", synopsis: "测试设定" };
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
  });
  let gateway, server;
  try {
    await new Promise((r) => cloud.listen(0, "127.0.0.1", r));
    gateway = await createGatewayApp({ desktopDistribution: true, comfyUrl: "http://127.0.0.1:1", comfyDir: "", comfyFrontendDir: "", comfyWorkflowsDir: "", workflowDir: path.join(dir, "workflows"), launcherConfigPath: path.join(dir, "launcher.fixture.json"), dataDir: path.join(dir, "data"), outputDir: path.join(dir, "outputs"), scanOnStart: false, watchWorkflows: false, updateEnabled: false, resourcesIndexUrl: "", resourcesIndexUrlBackup: "" });
    server = http.createServer(gateway.app); await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const json = async (url, method = "GET", body) => { const r = await fetch(base + url, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json() }; };
    const project = (await json("/api/dramas", "POST", { name: "后台HTTP", idea: "测试" })).body.project;
    const endpoint = `/api/dramas/${project.id}/jobs`;
    const body = { id: "drjob_http", kind: "text", input: { step: "assets", engine: "cloud" }, cloud: { baseUrl: `http://127.0.0.1:${cloud.address().port}/v1`, apiKey: "secret-http", model: "test" } };
    // 单次素材响应即可隔离并验证断开连接后的后台执行。
    cloud.removeAllListeners("request");
    cloud.on("request", async (req, res) => { for await (const _ of req) {} calls++; entered(); await gate; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ choices: [{ message: { content: '{"kind":"characters","item":{"id":"a","name":"人物","prompt":"定妆"},"done":true}' } }] })); });
    const response = await fetch(base + endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 202); await response.body.cancel(); await submitted;
    assert.equal((await json(endpoint)).body.active.id, body.id);
    assert.equal((await json(endpoint, "POST", body)).status, 202);
    assert.equal((await json(endpoint, "POST", { ...body, id: "drjob_other" })).status, 409);
    assert.equal((await json(`/api/dramas/${project.id}`, "PUT", { name: "stale" })).status, 409);
    release();
    let value;
    for (let i = 0; i < 150; i++) { value = (await json(`${endpoint}/${body.id}`)).body; if (!["queued", "running"].includes(value.job.status)) break; await new Promise((r) => setTimeout(r, 20)); }
    assert.equal(value.job.status, "completed", value.job.error); assert.equal(calls, 1); assert.equal(value.project.assets.characters.length, 1);
    const disk = JSON.parse(await fs.readFile(path.join(dir, "data/drama-jobs.json"), "utf8"));
    assert.equal(disk.jobs[0].status, "completed"); assert.ok(!JSON.stringify(disk).includes("secret-http"));
    assert.equal((await json(endpoint)).body.jobs[0].logs.length, disk.jobs[0].logs.length);
  } finally {
    release?.(); if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); } if (gateway) await stopGateway(gateway);
    cloud.closeAllConnections(); await new Promise((r) => cloud.close(r));
    if (previous === undefined) delete process.env.DISABLE_NODE_BOOTSTRAP; else process.env.DISABLE_NODE_BOOTSTRAP = previous;
  }
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5l8AAAAASUVORK5CYII=", "base64");
async function until(check) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("等待后台 fixture 状态超时");
}

async function imageGatewayFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drama-image-http-"));
  const previous = process.env.DISABLE_NODE_BOOTSTRAP;
  process.env.DISABLE_NODE_BOOTSTRAP = "1";
  let gateway, server;
  const state = { ready: true, submissions: [], uploads: [], cancels: [], views: 0 };
  t.after(async () => {
    state.ready = true;
    try {
      if (gateway) await stopGateway(gateway);
      if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    } finally {
      if (previous === undefined) delete process.env.DISABLE_NODE_BOOTSTRAP; else process.env.DISABLE_NODE_BOOTSTRAP = previous;
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  const workflowDir = path.join(dir, "workflows");
  await fs.mkdir(workflowDir);
  const bindings = {
    prompt: { node: "1", input: "prompt", from: "prompt" },
    negative: { node: "1", input: "negative", from: "negative" },
    image: { node: "1", input: "image", from: "image", imageIndex: 0 },
    width: { node: "1", input: "width", from: "size.width" },
    height: { node: "1", input: "height", from: "size.height" },
  };
  await fs.writeFile(path.join(workflowDir, "registry.json"), JSON.stringify({ version: 1, workflows: [{ id: "fixture-image", name: "非实际模型验收", type: "image", file: "image.json", bindings }] }));
  await fs.writeFile(path.join(workflowDir, "image.json"), JSON.stringify({ "1": { class_type: "FixtureImage", inputs: { prompt: "", negative: "", image: "", width: 0, height: 0 } } }));
  let base;
  const start = async () => {
  gateway = await createGatewayApp({ comfyUrl: "http://127.0.0.1:1", comfyDir: "", comfyFrontendDir: "", comfyWorkflowsDir: "", workflowDir, launcherConfigPath: path.join(dir, "launcher.fixture.json"), desktopDistribution: true, scanOnStart: false, watchWorkflows: false, updateEnabled: false, resourcesIndexUrl: "", resourcesIndexUrlBackup: "", dataDir: path.join(dir, "data"), outputDir: path.join(dir, "outputs"), requestTimeoutMs: 10000, pollIntervalMs: 5 });
  Object.assign(gateway.comfy, {
    // 本fixture直接替换Comfy方法，没有监听端口；恢复仍校验baseUrl但不得构造真实HTTP客户端。
    configuredBaseUrl: undefined,
    systemStats: async () => ({}),
    objectInfo: async () => ({ FixtureImage: { input: { required: {} } } }),
    folderPaths: async () => ({}),
    uploadImage: async (buffer, name, mimeType) => { state.uploads.push({ buffer, name, mimeType }); return { name, type: "input" }; },
    submit: async (workflow, options) => { const promptId = `fixture-${state.submissions.length + 1}`; state.submissions.push({ workflow, options, promptId }); return { promptId }; },
    history: async () => !state.ready ? null : { status: { completed: true, status_str: "success" }, outputs: { "1": { images: [{ filename: "fixture.png", type: "output" }] } } },
    queue: async () => ({ queue_running: state.missing ? [] : state.submissions.map((s) => [1, s.promptId]), queue_pending: [] }),
    view: async () => { state.views++; return { buffer: png, contentType: "image/png" }; },
    cancel: async (promptId) => { state.cancels.push(promptId); },
  });
  await gateway.setup.scan();
  server = http.createServer(gateway.app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  };
  await start();
  const restart = async () => {
    const old = gateway;
    await stopGateway(old);
    for (const j of old.dramaJobs.list(projectPath.split("/").at(-1))) await old.dramaJobs.wait(j.id);
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    await start();
  };
  const json = async (url, method = "GET", body) => {
    const response = await fetch(base + url, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const created = await json("/api/dramas", "POST", { name: "后台图片fixture", settings: { imageModel: "fixture-image", resolution: "720p", aspectRatio: "16:9" } });
  assert.equal(created.status, 201);
  const projectPath = `/api/dramas/${created.body.project.id}`;
  const updated = await json(projectPath, "PUT", {
    chapters: [{ id: "c", seq: 1, title: "测试章" }],
    shots: [{ id: "s", chapterId: "c", seq: 1, positive: "人物隔桌相对", negative: "换脸", duration: 5, refs: { characters: [], scene: "", props: [] } }],
    assets: { characters: [{ id: "a", name: "人物", prompt: "米色西装定妆" }] },
  });
  assert.equal(updated.status, 200);
  const waitJob = async (id) => {
    await gateway.dramaJobs.wait(id);
    const response = await json(`${projectPath}/jobs/${id}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.job.status, "completed", JSON.stringify(response.body.job));
    return response.body;
  };
  const checkFile = async (url) => {
    assert.match(url, /^\/files\/[^/]+\.png$/);
    const response = await fetch(base + url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^image\/png/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    const file = path.join(dir, "outputs", decodeURIComponent(url.slice("/files/".length)));
    assert.deepEqual(await fs.readFile(file), png);
    assert.ok((await fs.stat(file)).isFile());
  };
  return { dir, get gateway() { return gateway; }, get base() { return base; }, restart, state, json, projectPath, project: updated.body.project, waitJob, checkFile };
}

test("fixture HTTP 网关重载后只接回原采样，丢失原history不重新提交", async (t) => {
  for (const missing of [false, true]) await t.test(missing ? "原history未知" : "原采样仍在运行", async (t) => {
    const f = await imageGatewayFixture(t); f.state.ready = false;
    const body = { id: missing ? "drjob_restart_missing" : "drjob_restart_existing", kind: "asset-media", input: { kind: "characters", assetIds: ["a"] } };
    assert.equal((await f.json(`${f.projectPath}/jobs`, "POST", body)).status, 202);
    await until(() => f.gateway.dramaJobs.get(f.project.id, body.id)?.checkpoint.media?.details?.promptId);
    const before = f.gateway.dramaJobs.get(f.project.id, body.id);
    assert.equal(before.checkpoint.media.details.recoveryVersion, 1);
    const promptId = before.checkpoint.media.details.promptId;
    await f.restart();
    assert.deepEqual(f.state.cancels, [], "网关关停不是用户停止，不取消原Comfy任务");
    assert.equal((await f.json(`${f.projectPath}/jobs/${body.id}`)).body.job.status, "interrupted");
    f.state.missing = missing;
    const resume = await f.json(`${f.projectPath}/jobs/${body.id}/resume`, "POST", {});
    assert.equal(resume.status, 200);
    if (!missing) {
      assert.equal((await f.json(`${f.projectPath}/jobs/${body.id}/resume`, "POST", {})).status, 200);
      await until(() => f.gateway.dramaJobs.get(f.project.id, body.id)?.phase === "recovering");
      f.state.ready = true;
      const completed = await f.waitJob(body.id);
      assert.equal(completed.job.outputs[0].promptId, promptId);
      await f.checkFile(completed.project.assets.characters[0].url);
      assert.equal((await f.json(`${f.projectPath}/jobs/${body.id}/resume`, "POST", {})).body.job.status, "completed");
    } else {
      await f.gateway.dramaJobs.wait(body.id);
      const failed = (await f.json(`${f.projectPath}/jobs/${body.id}`)).body.job;
      assert.equal(failed.status, "failed");
      assert.equal(failed.checkpoint.media.details.promptId, promptId);
    }
    assert.equal(f.state.submissions.length, 1, "恢复只续查原prompt，不重采样");
    assert.deepEqual(f.state.cancels, []);
  });
});

test("fixture HTTP 后台素材图片完成后落网关，分镜复用素材并持久化结果（非实际模型验收）", async (t) => {
  const f = await imageGatewayFixture(t);
  assert.deepEqual((await f.json("/api/drama-jobs/capabilities")).body, { version: 1, background: true, mediaPersistence: true, mediaRecovery: "comfy-prompt-v1", automaticPipeline: true });
  const assetBody = { id: "drjob_asset_http", kind: "asset-media", input: { kind: "characters", assetIds: ["a"] } };
  assert.equal((await f.json(`${f.projectPath}/jobs`, "POST", assetBody)).status, 202);
  const assetDone = await f.waitJob(assetBody.id);
  const asset = assetDone.project.assets.characters[0];
  assert.equal(asset.status, "done");
  assert.equal(asset.storageKey, "");
  assert.deepEqual(assetDone.job.checkpoint.done, ["assets:characters:a"]);
  assert.equal(assetDone.job.outputs[0].url, asset.url);
  assert.equal(assetDone.job.outputs[0].promptId, "fixture-1");
  await f.checkFile(asset.url);
  assert.equal(f.state.uploads.length, 0);
  assert.equal(f.state.submissions.length, 1);
  assert.match(f.state.submissions[0].workflow["1"].inputs.prompt, /米色西装定妆/);

  const shots = assetDone.project.shots.map((shot) => ({ ...shot, refs: { characters: ["a"], scene: "", props: [] } }));
  assert.equal((await f.json(f.projectPath, "PUT", { shots })).status, 200);
  const shotBody = { id: "drjob_shot_http", kind: "shot-media", input: { shotIds: ["s", "s"], mode: { image: true } } };
  assert.equal((await f.json(`${f.projectPath}/jobs`, "POST", shotBody)).status, 202);
  const shotDone = await f.waitJob(shotBody.id);
  const shot = shotDone.project.shots[0];
  assert.equal(shot.status, "done");
  assert.equal(shot.imageStorageKey, "");
  assert.deepEqual(shotDone.job.checkpoint.done, ["shots:s:image"]);
  assert.equal(shotDone.job.outputs[0].url, shot.imageUrl);
  assert.equal(shotDone.job.outputs[0].promptId, "fixture-2");
  await f.checkFile(shot.imageUrl);
  assert.equal(f.state.submissions.length, 2);
  assert.equal(f.state.uploads.length, 1);
  assert.deepEqual(f.state.uploads[0].buffer, png);
  const input = f.state.submissions[1].workflow["1"].inputs;
  assert.equal(input.image, f.state.uploads[0].name);
  assert.equal(input.negative, "换脸");
  assert.equal(input.width, 1280);
  assert.equal(input.height, 720);
  assert.match(input.prompt, /人物隔桌相对/);
  assert.match(input.prompt, /图1=人物\(a\)/);
  assert.equal(f.state.views, 2);
  assert.equal(f.state.cancels.length, 0);
  assert.equal((await f.json(`${f.projectPath}/jobs`, "POST", shotBody)).status, 202);
  await f.gateway.dramaJobs.wait(shotBody.id);
  assert.equal(f.state.submissions.length, 2);

  const jobs = JSON.parse(await fs.readFile(path.join(f.dir, "data", "drama-jobs.json"), "utf8")).jobs;
  assert.ok(jobs.every((job) => job.status === "completed" && job.checkpoint.media === null));
  assert.deepEqual(jobs.find((job) => job.id === shotBody.id).outputs, shotDone.job.outputs);
  const reloaded = createDramaStore({ dataDir: path.join(f.dir, "data") });
  await reloaded.load();
  assert.equal(reloaded.get(f.project.id).assets.characters[0].url, asset.url);
  assert.equal(reloaded.get(f.project.id).shots[0].imageUrl, shot.imageUrl);
});

test("fixture 图片任务回包前断开HTTP，GET重查、同ID重提与完成后恢复均不再次提交（非实际模型验收）", async (t) => {
  const f = await imageGatewayFixture(t);
  f.state.ready = false;
  const body = { id: "drjob_disconnect_image", kind: "shot-media", input: { shotIds: ["s"], mode: { image: true } } };
  const endpoint = `${f.projectPath}/jobs`;
  const submit = f.gateway.dramaJobs.submit;
  let release, saved;
  const gate = new Promise((resolve) => { release = resolve; });
  f.gateway.dramaJobs.submit = async (...args) => { const job = await submit(...args); saved = job; await gate; return job; };
  let responded = false;
  const raw = JSON.stringify(body);
  const req = http.request(f.base + endpoint, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(raw) } }, (response) => { responded = true; response.resume(); });
  req.on("error", () => {});
  const closed = new Promise((resolve) => req.once("close", resolve));
  req.end(raw);
  try {
    await until(() => saved && f.state.submissions.length === 1);
    assert.equal(responded, false);
    req.destroy();
    await closed;
  } finally {
    req.destroy();
    f.gateway.dramaJobs.submit = submit;
    release();
  }
  assert.equal(f.state.submissions[0].options.signal.aborted, false);
  for (let i = 0; i < 3; i++) {
    const listed = await f.json(endpoint);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.active.id, body.id);
    const queried = await f.json(`${endpoint}/${body.id}`);
    assert.equal(queried.body.job.status, "running");
    assert.equal(queried.body.project.shots[0].imageUrl, "");
  }
  assert.equal((await f.json(endpoint, "POST", body)).status, 202);
  assert.equal((await f.json(endpoint, "POST", { ...body, input: { ...body.input, force: true } })).status, 409);
  assert.equal(f.state.submissions.length, 1);
  assert.equal(f.state.cancels.length, 0);
  await until(() => f.gateway.dramaJobs.get(f.project.id, body.id).checkpoint.media?.details?.promptId === "fixture-1");
  const pending = JSON.parse(await fs.readFile(path.join(f.dir, "data", "drama-jobs.json"), "utf8")).jobs.find((job) => job.id === body.id);
  assert.equal(pending.checkpoint.media.started, true);
  assert.equal(pending.checkpoint.media.details.promptId, "fixture-1");
  f.state.ready = true;
  const completed = await f.waitJob(body.id);
  await f.checkFile(completed.project.shots[0].imageUrl);
  assert.equal(completed.job.outputs.length, 1);
  assert.equal(completed.job.outputs[0].promptId, "fixture-1");
  const before = JSON.stringify(completed);
  assert.equal((await f.json(endpoint, "POST", body)).status, 202);
  assert.equal((await f.json(`${endpoint}/${body.id}/resume`, "POST", {})).status, 200);
  const refreshed = await f.waitJob(body.id);
  assert.equal(JSON.stringify(refreshed), before);
  assert.equal(f.state.submissions.length, 1);
  assert.equal(f.state.views, 1);
  assert.equal(f.state.cancels.length, 0);
});

test("fixture HTTP 迁移浏览器素材至网关后可后台复用，错误类型或过期引用不落盘（非实际模型验收）", async (t) => {
  const f = await imageGatewayFixture(t);
  const updated = await f.json(f.projectPath, "PUT", {
    assets: { characters: [{ ...f.project.assets.characters[0], storageKey: "browser-reference", url: "blob:http://localhost/reference" }] },
    shots: f.project.shots.map((shot) => ({ ...shot, refs: { characters: ["a"], scene: "", props: [] } })),
  });
  assert.equal(updated.status, 200);
  const migrate = async ({ expectedStorageKey = "browser-reference", buffer = png, name = "reference.png" } = {}) => {
    const form = new FormData();
    form.set("kind", "asset"); form.set("assetKind", "characters"); form.set("id", "a");
    form.set("expectedStorageKey", expectedStorageKey);
    form.set("file", new Blob([buffer], { type: "image/png" }), name);
    const response = await fetch(f.base + f.projectPath + "/media", { method: "POST", body: form });
    return { status: response.status, body: await response.json() };
  };
  const initialFiles = await fs.readdir(path.join(f.dir, "outputs"));
  assert.equal((await migrate({ expectedStorageKey: "stale-reference" })).status, 409);
  assert.equal((await migrate({ buffer: Buffer.from("不是PNG文件") })).status, 400);
  assert.deepEqual(await fs.readdir(path.join(f.dir, "outputs")), initialFiles);
  const migrated = await migrate();
  assert.equal(migrated.status, 200);
  assert.equal(migrated.body.project.assets.characters[0].url, migrated.body.url);
  assert.equal(migrated.body.project.assets.characters[0].storageKey, "browser-reference");
  await f.checkFile(migrated.body.url);
  assert.equal(f.state.submissions.length, 0);
  const body = { id: "drjob_migrated_ref", kind: "shot-media", input: { shotIds: ["s"], mode: { image: true } } };
  f.state.ready = false;
  assert.equal((await f.json(f.projectPath + "/jobs", "POST", body)).status, 202);
  await until(() => f.state.submissions.length === 1);
  const filesBeforeBusyImport = await fs.readdir(path.join(f.dir, "outputs"));
  assert.equal((await migrate()).status, 409);
  assert.deepEqual(await fs.readdir(path.join(f.dir, "outputs")), filesBeforeBusyImport);
  f.state.ready = true;
  const done = await f.waitJob(body.id);
  assert.equal(f.state.submissions.length, 1);
  assert.equal(f.state.uploads.length, 1);
  assert.deepEqual(f.state.uploads[0].buffer, png);
  assert.equal(done.project.assets.characters[0].url, migrated.body.url);
  await f.checkFile(done.project.shots[0].imageUrl);
  const reloaded = createDramaStore({ dataDir: path.join(f.dir, "data") });
  await reloaded.load();
  assert.equal(reloaded.get(f.project.id).assets.characters[0].url, migrated.body.url);
});
