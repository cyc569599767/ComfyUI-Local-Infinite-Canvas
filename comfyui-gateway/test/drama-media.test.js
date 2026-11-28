import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import { createComfyClient } from "../src/comfy-client.js";
import { createVideoMerger } from "../src/video-merge.js";
import { buildContext } from "../src/bindings.js";
import { createDramaMediaExecutor, readDramaMedia, dramaImageSize } from "../src/drama-media.js";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5l8AAAAASUVORK5CYII=", "base64");
// runner 返回固定字节，仅验证后台适配与持久化，不代表实际模型验收。
async function fixture(t, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drama-media-"));
  t?.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await fs.writeFile(path.join(dir, "ref.png"), png);
  const calls = [], saved = [];
  const run = async (args) => { args.signal.throwIfAborted(); calls.push(args); args.onProgress?.({ promptId: "p1", phase: "sampling" }); return { promptId: "p1", files: [{ buffer: png, mimeType: "image/png", filename: "out.png" }] }; };
  const deps = { config: { outputDir: dir }, comfy: {}, registry: { resolveForMode: (entry) => entry }, setup: {}, tasks: { saveOutput: async (id, bytes, ext) => { saved.push({ id, bytes, ext }); await fs.writeFile(path.join(dir, `${id}.${ext}`), bytes); return { url: `/files/${id}.${ext}` }; } }, videoMerger: {}, reloadRegistryAndSnapshot: async () => {}, requireModel: (_r, _s, model, capability) => ({ id: model, name: model, capability, variants: { t2i: {}, edit: {}, reference: {} } }), requireWorkflowMode: () => {}, buildContext, uploadImages: async (_c, files) => files.map((f) => ({ name: f.originalname })), runners: { runImage: run, runVideo: run, runAudio: run }, ...overrides };
  const execute = createDramaMediaExecutor(deps);
  const asset = { id: "a", name: "女主", kind: "characters", prompt: "米色西装", description: "", url: "/files/ref.png" };
  const shot = { id: "s", seq: 1, chapterId: "c", positive: "隔桌相对", negative: "换脸", duration: 5, refs: { characters: ["a"], scene: "", props: [] } };
  const project = { id: "p", settings: { imageModel: "image-qwen21", videoModel: "video-hyperflow-ref2va-6p2", resolution: "720p", aspectRatio: "16:9" }, shots: [shot], chapters: [{ id: "c", seq: 1 }], films: [], assets: { characters: [asset], scenes: [], props: [] } };
  return { dir, execute, calls, saved, project, deps };
}
test("媒体路径只读受管普通文件，不fetch外网、不接受路径穿越或blob", async (t) => {
  const { dir } = await fixture(t);
  const valid = await readDramaMedia({ outputDir: dir }, "/files/ref.png", "image"); assert.equal(valid.buffer.length, png.length);
  for (const url of ["https://external.invalid/files/ref.png", "blob:http://localhost/a", "/files/..%2Fsecret", "/other/ref.png"]) await assert.rejects(readDramaMedia({ outputDir: dir }, url));
  await assert.rejects(readDramaMedia({ outputDir: dir }, "/files/ref.png", "video"));
});
test("后台首帧保持参考、负向与尺寸；产物落盘且patch不提前改项目", async (t) => {
  const f = await fixture(t); const checkpoints = [];
  const result = await f.execute({ job: { id: "drjob_t" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: new AbortController().signal, checkpoint: async (v) => checkpoints.push(v) });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].context.negative, "换脸"); assert.equal(f.calls[0].context.uploadedImages.length, 1);
  assert.match(f.calls[0].context.prompt, /女主/); assert.equal(f.project.shots[0].imageUrl, undefined);
  const patch = result.patch(f.project); assert.match(patch.shots[0].imageUrl, /^\/files\//); assert.ok(checkpoints.some((x) => x.promptId === "p1"));
  assert.throws(() => result.patch({ ...f.project, shots: [{ ...f.project.shots[0], positive: "changed" }] }), /已更改/);
});
test("后台视频使用真实镜头时长与既有首帧，缺迁移不可降级", async (t) => {
  const f = await fixture(t); f.project.shots[0].imageUrl = "/files/ref.png";
  await f.execute({ job: { id: "drjob_v" }, project: f.project, operation: { kind: "shot-video", shotId: "s" }, signal: new AbortController().signal, checkpoint: async () => {} });
  assert.equal(f.calls[0].context.seconds, 5); assert.equal(f.calls[0].context.mode, "reference");
  f.project.shots[0].imageUrl = "blob:missing";
  await assert.rejects(f.execute({ job: { id: "drjob_v2" }, project: f.project, operation: { kind: "shot-video", shotId: "s" }, signal: new AbortController().signal, checkpoint: async () => {} }));
  assert.equal(f.calls.length, 1);
});
test("取消的媒体不执行模型、不保存产物", async (t) => {
  const f = await fixture(t); const c = new AbortController(); c.abort();
  await assert.rejects(f.execute({ job: { id: "drjob_abort" }, project: f.project, operation: { kind: "asset-image", assetId: "a", assetKind: "characters" }, signal: c.signal, checkpoint: async () => {} }));
  assert.equal(f.calls.length, 0); assert.equal(f.saved.length, 0);
});
test("低档首帧抬到最小像素且保留横竖比例", () => {
  for (const aspectRatio of ["16:9", "9:16"]) {
    const [w, h] = dramaImageSize({ resolution: "540p", aspectRatio }).split("x").map(Number);
    assert.ok(w * h >= 655360); assert.equal(w % 16, 0); assert.equal(h % 16, 0);
    assert.equal(w > h, aspectRatio === "16:9");
  }
});

test("fixture 后台素材图片成功后落网关，清理浏览器键且不覆盖无关素材（非实际模型验收）", async (t) => {
  const f = await fixture(t);
  const original = structuredClone(f.project);
  f.project.assets.characters[0].storageKey = "browser-costume";
  f.project.assets.characters.push({ id: "other", name: "其他人物", url: "/files/ref.png", status: "done" });
  const result = await f.execute({ job: { id: "drjob_asset" }, project: f.project, operation: { kind: "asset-image", assetId: "a", assetKind: "characters" }, signal: new AbortController().signal, checkpoint: async () => {} });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].context.mode, "t2i");
  assert.equal(f.calls[0].context.prompt, "米色西装\n女主");
  assert.equal(f.calls[0].context.images.length, 0);
  assert.equal(f.project.assets.characters[0].url, original.assets.characters[0].url);
  assert.equal(f.saved.length, 1);
  const patch = result.patch(f.project);
  const asset = patch.assets.characters[0];
  assert.equal(asset.url, result.result.url);
  assert.equal(asset.storageKey, "");
  assert.equal(asset.status, "done");
  assert.deepEqual(patch.assets.characters[1], f.project.assets.characters[1]);
  assert.deepEqual((await readDramaMedia({ outputDir: f.dir }, asset.url, "image")).buffer, png);
  assert.equal(f.saved[0].ext, "png");
  assert.throws(() => result.patch({ ...f.project, assets: { ...f.project.assets, characters: [{ ...f.project.assets.characters[0], prompt: "新的定妆" }] } }), /已更改/);
});

test("fixture 无参考分镜走文生图并保留尺寸、连续性和负向（非实际模型验收）", async (t) => {
  const f = await fixture(t);
  const shot = f.project.shots[0];
  shot.refs = { characters: [], scene: "", props: [] };
  shot.continuity = { openingState: "人物仍在门外", screenDirection: "面朝画面左侧" };
  shot.positionLock = "桌子居中";
  const result = await f.execute({ job: { id: "drjob_no_refs" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: new AbortController().signal, checkpoint: async () => {} });
  const { context } = f.calls[0];
  assert.equal(context.mode, "t2i");
  assert.equal(context.count, 1);
  assert.equal(context.size.raw, dramaImageSize(f.project.settings));
  assert.equal(context.negative, shot.negative);
  assert.equal(context.uploadedImages.length, 0);
  assert.match(context.prompt, /起始状态：人物仍在门外/);
  assert.match(context.prompt, /屏幕方向：面朝画面左侧/);
  assert.match(context.prompt, /空间锚点：桌子居中/);
  const saved = result.patch(f.project).shots[0];
  assert.equal(saved.status, "done");
  assert.equal(saved.imageStorageKey, "");
  assert.deepEqual((await readDramaMedia({ outputDir: f.dir }, saved.imageUrl, "image")).buffer, png);
});

test("fixture Qwen 多参考重排时文件、上传序号和提示词一致（非实际模型验收）", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.dir, "scene.png"), png);
  await fs.writeFile(path.join(f.dir, "prop.png"), png);
  f.project.assets.scenes.push({ id: "scene", name: "办公室", url: "/files/scene.png" });
  f.project.assets.props.push({ id: "prop", name: "合同", url: "/files/prop.png" });
  f.project.shots[0].refs = { characters: ["a", "a"], scene: "scene", props: ["prop"] };
  await f.execute({ job: { id: "drjob_qwen_refs" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: new AbortController().signal, checkpoint: async () => {} });
  const { context } = f.calls[0];
  assert.equal(context.mode, "edit");
  assert.deepEqual(context.images.map((file) => file.originalname), ["scene.png", "prop.png", "ref.png"]);
  assert.deepEqual(context.uploadedImages.map((file) => file.name), ["scene.png", "prop.png", "ref.png"]);
  assert.match(context.prompt, /图片3=女主\(a\)/);
  assert.match(context.prompt, /图片1=办公室\(scene\)/);
  assert.match(context.prompt, /图片2=合同\(prop\)/);
});

const completedHistory = (files = [{ filename: "out.png", type: "output" }]) => ({ status: { completed: true, status_str: "success", messages: [] }, outputs: { node: { images: files } } });
async function recoveryFixture(t, operation = { kind: "shot-image", shotId: "s" }, baseUrl = "http://127.0.0.1:8188") {
  const submitted = [], registered = [], events = [], queried = [];
  const comfy = {
    baseUrl: () => baseUrl,
    configuredBaseUrl: () => baseUrl,
    submit: async () => { submitted.push("original-prompt"); return { promptId: "original-prompt" }; },
    history: async (id) => { queried.push(id); return completedHistory(); },
    queue: async () => ({ queue_running: [], queue_pending: [] }),
    view: async () => ({ buffer: png, contentType: "image/png" }),
    registerGeneratedOutput: async (value) => registered.push(value),
  };
  const pause = Object.assign(new Error("模拟提交后网关退出"), { code: "fixture_shutdown" });
  const submitAndPause = async ({ comfy, signal }) => { await comfy.submit({}, { signal }); throw pause; };
  const f = await fixture(t, { comfy, runners: { runImage: submitAndPause, runVideo: submitAndPause, runAudio: submitAndPause } });
  f.deps.config.pollIntervalMs = 1;
  f.deps.config.requestTimeoutMs = 1000;
  f.deps.config.videoTimeoutMs = 1000;
  f.project.shots[0].imageUrl = "/files/ref.png";
  f.project.assets.audios = [{ id: "voice", name: "人物音色", prompt: "你好", voice: "清晰普通话", url: "" }];
  f.project.assets.musics = [{ id: "music", name: "背景音乐", prompt: "轻柔钢琴", url: "" }];
  const job = { id: "drjob_recovery" };
  let recovery = {};
  await assert.rejects(f.execute({ job, project: f.project, operation, signal: new AbortController().signal, checkpoint: async (value) => { events.push(value); recovery = { ...recovery, ...value }; } }), (error) => error === pause);
  assert.equal(submitted.length, 1);
  const forbidden = () => assert.fail("恢复不能调用预检、上传、上下文或 runner");
  const recovered = createDramaMediaExecutor({ ...f.deps, reloadRegistryAndSnapshot: forbidden, requireModel: forbidden, requireWorkflowMode: forbidden, uploadImages: forbidden, buildContext: forbidden, setup: new Proxy({}, { get: forbidden }), registry: new Proxy({}, { get: forbidden }), runners: { runImage: forbidden, runVideo: forbidden, runAudio: forbidden } });
  comfy.submit = forbidden;
  comfy.uploadImage = forbidden;
  return { ...f, comfy, job, operation, recovery, submitted, registered, events, queried, resume: (extra = {}) => recovered({ job, project: f.project, operation, recovery, signal: new AbortController().signal, checkpoint: async (value) => events.push(value), ...extra }) };
}

test("恢复协议在提交前保存版本、来源与摘要，提交前后均有检查点且无明文输入或凭据（fixture）", async (t) => {
  const f = await recoveryFixture(t);
  assert.deepEqual(f.events.map((event) => event.phase), ["ready", "submitting", "submitted"]);
  const ready = f.events[0];
  assert.equal(ready.recoveryVersion, 1);
  assert.equal(ready.model, "image-qwen21");
  assert.equal(ready.mode, "edit");
  assert.deepEqual(ready.target, { projectId: "p", kind: "shot-image", shotId: "s" });
  assert.match(ready.inputDigest, /^[a-f0-9]{64}$/);
  assert.match(ready.comfySource.baseUrlHash, /^[a-f0-9]{64}$/);
  assert.match(ready.comfySource.configuredBaseUrlHash, /^[a-f0-9]{64}$/);
  assert.equal(f.recovery.promptId, "original-prompt");
  assert.doesNotMatch(JSON.stringify(ready), /米色西装|隔桌相对|http:/);
});

test("已完成原 prompt 直接恢复输出并注册，不读取已删除的输入文件或重新依赖模型（fixture）", async (t) => {
  const f = await recoveryFixture(t);
  await fs.unlink(path.join(f.dir, "ref.png"));
  const result = await f.resume();
  assert.deepEqual(f.queried, ["original-prompt"]);
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].id, f.recovery.operationId);
  assert.equal(result.result.promptId, "original-prompt");
  assert.equal(result.patch(f.project).shots[0].imageUrl, result.result.url);
  assert.equal(f.project.shots[0].imageUrl, "/files/ref.png");
  assert.equal(f.registered.length, 1);
  assert.equal(f.registered[0].requestId, f.recovery.operationId);
  assert.equal(f.registered[0].promptId, "original-prompt");
  const repeated = await f.resume();
  assert.equal(repeated.result.url, result.result.url);
  assert.equal(f.saved.length, 1, "重复恢复复用同 operationId 的已有相同文件");
});

test("新生成保留工作流assetName，恢复复用已命名文件不另存副本", async (t) => {
  let receivedName; const events = [];
  const f = await fixture(t, { runners: { runImage: async () => ({ promptId: "named-prompt", files: [{ buffer: png, mimeType: "image/png", filename: "out.png", assetName: "角色定妆" }] }) }, tasks: { saveOutput: async (id, bytes, ext, name) => { receivedName = name; return { url: `/files/${name}_${id}.${ext}` }; } } });
  await f.execute({ job: { id: "drjob_named" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: new AbortController().signal, checkpoint: async (value) => events.push(value) });
  assert.equal(receivedName, "角色定妆");
  assert.equal(events.at(-1).assetName, "角色定妆");
  const r = await recoveryFixture(t);
  const name = `角色定妆_${r.recovery.operationId}.png`;
  await fs.writeFile(path.join(r.dir, name), png);
  const output = await r.resume({ recovery: { ...r.recovery, assetName: "角色定妆" } });
  assert.equal(decodeURIComponent(output.result.url), `/files/${name}`);
  assert.equal(r.saved.length, 0);
});

test("同 operationId 的本地输出已更改时不覆盖（fixture）", async (t) => {
  const f = await recoveryFixture(t);
  const target = path.join(f.dir, `${f.recovery.operationId}.png`);
  await fs.writeFile(target, "用户的新文件");
  await assert.rejects(f.resume(), { code: "drama_media_conflict" });
  assert.equal(await fs.readFile(target, "utf8"), "用户的新文件");
  assert.equal(f.saved.length, 0);
});

test("排队和运行中的原 prompt 继续等待，完成后取回且从不重提（fixture）", async (t) => {
  for (const queueKey of ["queue_pending", "queue_running"]) await t.test(queueKey, async (t) => {
    const f = await recoveryFixture(t);
    let polls = 0, queueReads = 0;
    f.comfy.history = async (id) => { assert.equal(id, f.recovery.promptId); return ++polls < 3 ? null : completedHistory(); };
    f.comfy.queue = async () => { queueReads++; return { [queueKey]: [[0, f.recovery.promptId, {}, {}, []]] }; };
    await f.resume();
    assert.equal(polls, 3);
    assert.equal(queueReads, 2);
    assert.equal(f.submitted.length, 1);
    assert.equal(f.saved.length, 1);
  });
});

test("queue 转 history 的竞态补读一次，其他 prompt 不能冒充原排队项（fixture）", async (t) => {
  const f = await recoveryFixture(t);
  let polls = 0;
  f.comfy.history = async () => ++polls === 1 ? null : completedHistory();
  f.comfy.queue = async () => ({ queue_pending: [[0, "another-prompt"]] });
  await f.resume();
  assert.equal(polls, 2);
  assert.equal(f.saved.length, 1);
});

test("失败、中断、未知或部分 history 不读取或保存任何产物（fixture）", async (t) => {
  const cases = [
    ["失败但已有输出", { ...completedHistory(), status: { completed: true, status_str: "error" } }, "comfy_execution_failed"],
    ["中断事件", { ...completedHistory(), status: { completed: true, status_str: "success", messages: [["execution_interrupted", {}]] } }, "comfy_execution_failed"],
    ["失败事件", { ...completedHistory(), status: { completed: true, status_str: "success", messages: [["execution_error", {}]] } }, "comfy_execution_failed"],
    ["未知", null, "drama_media_uncertain"],
    ["只有输出", { outputs: completedHistory().outputs }, "drama_media_uncertain"],
    ["未完成", { ...completedHistory(), status: { completed: false, status_str: "success" } }, "drama_media_uncertain"],
    ["其他历史", { ...completedHistory(), prompt: [0, "wrong-prompt"] }, "drama_media_uncertain"],
  ];
  for (const [name, history, code] of cases) await t.test(name, async (t) => {
    const f = await recoveryFixture(t);
    f.comfy.history = async () => history;
    f.comfy.queue = async () => ({ queue_pending: [[0, "another-prompt", { nested: f.recovery.promptId }]] });
    f.comfy.view = () => assert.fail("禁止下载不完整产物");
    await assert.rejects(f.resume(), { code });
    assert.equal(f.saved.length, 0);
    assert.equal(f.registered.length, 0);
  });
});

test("恢复缺失版本、promptId、快照或操作不一致时绝不走新生成（fixture）", async (t) => {
  const f = await recoveryFixture(t);
  for (const changes of [{ recoveryVersion: 0 }, { promptId: "" }, { operationId: "other" }, { target: null }, { inputDigest: "" }, { comfySource: null }, { model: undefined }, { mode: undefined }]) await assert.rejects(f.resume({ recovery: { ...f.recovery, ...changes } }), { code: "drama_media_uncertain" });
  await assert.rejects(f.resume({ operation: { ...f.operation, force: true } }), { code: "drama_media_uncertain" });
  await assert.rejects(f.resume({ operation: { kind: "merge", chapterIds: ["c"] } }), { code: "drama_media_uncertain" });
  assert.equal(f.queried.length, 0);
  assert.equal(f.saved.length, 0);
});

test("活动或配置来源变更立即拒绝，轮询途中切换也不得读取产物（fixture）", async (t) => {
  for (const method of ["baseUrl", "configuredBaseUrl"]) await t.test(method, async (t) => {
    const f = await recoveryFixture(t);
    f.comfy[method] = () => "http://127.0.0.1:8189";
    await assert.rejects(f.resume(), { code: "drama_media_source_changed" });
    assert.equal(f.queried.length, 0);
  });
  const f = await recoveryFixture(t);
  f.comfy.history = async () => { f.comfy.baseUrl = () => "http://127.0.0.1:8189"; return completedHistory(); };
  f.comfy.view = () => assert.fail("不能读取另一个服务器的输出");
  await assert.rejects(f.resume(), { code: "drama_media_source_changed" });
  assert.equal(f.saved.length, 0);
});

test("恢复入口与回写均校验 prompt、时长、refs、媒体及配置，不覆盖编辑（fixture）", async (t) => {
  const f = await recoveryFixture(t);
  const edits = [
    (p) => { p.shots[0].positive = "新提示词"; },
    (p) => { p.shots[0].negative = "新负向"; },
    (p) => { p.shots[0].duration = 7; },
    (p) => { p.shots[0].refs.characters = []; },
    (p) => { p.shots[0].imageUrl = "/files/new.png"; },
    (p) => { p.shots[0].imageStorageKey = "new"; },
    (p) => { p.shots[0].videoUrl = "/files/new.mp4"; },
    (p) => { p.shots[0].videoTask = { promptId: "new-prompt" }; },
    (p) => { p.shots[0].actionProgression = "新动作"; },
    (p) => { p.shots[0].dialogue = "新台词"; },
    (p) => { p.shots[0].h3Prompt = { summary: "新视频提示词" }; },
    (p) => { p.shots[0].continuity = { openingState: "新状态" }; },
    (p) => { p.assets.characters[0].url = "/files/new-ref.png"; },
    (p) => { p.assets.characters[0].name = "新人物名"; },
    (p) => { p.settings.resolution = "1080p"; },
    (p) => { p.settings.imageModel = "different"; },
  ];
  for (const edit of edits) {
    const project = structuredClone(f.project); edit(project);
    await assert.rejects(f.resume({ project }), { code: "drama_media_conflict" });
  }
  assert.equal(f.queried.length, 0);
  const result = await f.resume();
  for (const edit of edits) {
    const project = structuredClone(f.project); edit(project);
    assert.throws(() => result.patch(project), { code: "drama_media_conflict" });
  }
  const unrelated = structuredClone(f.project);
  unrelated.name = "新项目标题";
  unrelated.shots[0].status = "running";
  unrelated.assets.props.push({ id: "unrelated", prompt: "无关素材编辑" });
  assert.ok(result.patch(unrelated).shots[0].imageUrl);
});

test("素材恢复保护名称、提示词、音色和手工关联媒体（fixture）", async (t) => {
  const f = await recoveryFixture(t, { kind: "asset-image", assetKind: "characters", assetId: "a" });
  const result = await f.resume();
  assert.equal(result.patch(f.project).assets.characters[0].url, result.result.url);
  for (const key of ["name", "prompt", "description", "voice", "url", "storageKey"]) {
    const project = structuredClone(f.project);
    project.assets.characters[0][key] = "新的编辑";
    await assert.rejects(f.resume({ project }), { code: "drama_media_conflict" });
    assert.throws(() => result.patch(project), { code: "drama_media_conflict" });
  }
});

test("恢复按预期类型选择视频或音频，略过图片和 temp 预览（fixture）", async (t) => {
  for (const [operation, filename, contentType, bytes] of [
    [{ kind: "shot-video", shotId: "s" }, "result.mp4", "video/mp4", Buffer.from("fixture-video-bytes")],
    [{ kind: "asset-audio", assetKind: "audios", assetId: "voice" }, "result.wav", "audio/wav", Buffer.from("fixture-audio-bytes")],
    [{ kind: "asset-audio", assetKind: "musics", assetId: "music" }, "result.flac", "audio/flac", Buffer.from("fixture-music-bytes")],
  ]) await t.test(operation.kind + filename, async (t) => {
    const f = await recoveryFixture(t, operation);
    const viewed = [];
    f.comfy.history = async () => completedHistory([{ filename: "preview.png", type: "output" }, { filename: `preview-${filename}`, type: "temp" }, { filename, type: "output" }]);
    f.comfy.view = async (file) => { viewed.push(file.filename); return { buffer: bytes, contentType }; };
    const result = await f.resume();
    assert.deepEqual(viewed, [filename]);
    assert.deepEqual(f.saved[0].bytes, bytes);
    assert.equal(f.saved[0].ext, filename.split(".").at(-1));
    if (operation.shotId) assert.equal(result.patch(f.project).shots[0].videoUrl, result.result.url);
    else assert.equal(result.patch(f.project).assets[operation.assetKind][0].url, result.result.url);
  });
});

test("错误扩展名、HTTP 类型、伪视频图片及空输出均不得恢复（fixture）", async (t) => {
  for (const [filename, contentType, buffer] of [["preview.png", "image/png", png], ["fake.mp4", "image/png", png], ["fake.mp4", "video/mp4", png], ["empty.mp4", "video/mp4", Buffer.alloc(0)]]) await t.test(filename + contentType, async (t) => {
    const f = await recoveryFixture(t, { kind: "shot-video", shotId: "s" });
    f.comfy.history = async () => completedHistory([{ filename, type: "output" }]);
    f.comfy.view = async () => ({ buffer, contentType });
    await assert.rejects(f.resume(), { code: "no_output_files" });
    assert.equal(f.saved.length, 0);
    assert.equal(f.registered.length, 0);
  });
});

test("恢复优先读取原本地输出，octet-stream 使用扩展名确认类型（fixture）", async (t) => {
  const f = await recoveryFixture(t);
  const local = [];
  f.deps.readLocalOutput = async (file) => { local.push(file.filename); return { buffer: png, contentType: "application/octet-stream" }; };
  f.comfy.view = () => assert.fail("已有本地产物不应调用 view");
  const execute = createDramaMediaExecutor(f.deps);
  await execute({ job: f.job, project: f.project, operation: f.operation, recovery: f.recovery, signal: new AbortController().signal, checkpoint: async () => {} });
  assert.deepEqual(local, ["out.png"]);
  assert.equal(f.saved[0].ext, "png");
});

test("删除标记在查询前、下载后及保存前均生效，不复活已删产物（fixture）", async (t) => {
  for (const deletedAt of ["before", "view", "register"]) await t.test(deletedAt, async (t) => {
    const f = await recoveryFixture(t);
    let deleted = deletedAt === "before";
    f.deps.isPromptDeleted = (id) => { assert.equal(id, f.recovery.promptId); return deleted; };
    f.comfy.view = async () => { if (deletedAt === "view") deleted = true; return { buffer: png, contentType: "image/png" }; };
    f.comfy.registerGeneratedOutput = async () => { if (deletedAt === "register") deleted = true; };
    const execute = createDramaMediaExecutor(f.deps);
    await assert.rejects(execute({ job: f.job, project: f.project, operation: f.operation, recovery: f.recovery, signal: new AbortController().signal, checkpoint: async () => {} }), { code: "drama_media_deleted" });
    assert.equal(f.saved.length, 0);
    if (deletedAt === "before") assert.equal(f.queried.length, 0);
  });
});

test("恢复等待有总超时，即使 history 不响应也退出且不取消或重提（fixture）", async (t) => {
  const f = await recoveryFixture(t);
  f.deps.config.requestTimeoutMs = 20;
  f.comfy.history = async () => new Promise(() => {});
  f.comfy.cancel = () => assert.fail("等待超时不应取消原采样");
  await assert.rejects(f.resume(), { code: "drama_media_recovery_timeout" });
  assert.equal(f.saved.length, 0);
});

test("恢复显式停止定向取消原 prompt 并等待取消完成，取消失败不能伪成功（fixture）", async (t) => {
  for (const fails of [false, true]) await t.test(fails ? "取消失败" : "等待取消完成", async (t) => {
    const f = await recoveryFixture(t);
    const controller = new AbortController();
    let release, cancelStarted;
    const started = new Promise((resolve) => { cancelStarted = resolve; });
    const pending = new Promise((resolve) => { release = resolve; });
    f.comfy.history = async () => { controller.abort("user-stop"); return null; };
    f.comfy.cancel = async (id, { signal }) => { assert.equal(id, f.recovery.promptId); assert.equal(signal.aborted, false); cancelStarted(); await pending; if (fails) throw new Error("取消连接失败"); };
    let settled = false;
    const work = f.resume({ signal: controller.signal });
    const checked = assert.rejects(work, fails ? { code: "generation_cancel_failed" } : (error) => error === "user-stop");
    void work.then(() => { settled = true; }, () => { settled = true; });
    await started;
    assert.equal(settled, false);
    release();
    await checked;
    assert.equal(f.saved.length, 0);
  });
});

test("恢复关闭或持久化失败只停止等待；预先 user-stop 仍定向取消（fixture）", async (t) => {
  for (const reason of ["gateway-shutdown", "persist-failed", "user-stop"]) await t.test(reason, async (t) => {
    const f = await recoveryFixture(t);
    const controller = new AbortController();
    const cancels = [];
    f.comfy.cancel = async (id) => cancels.push(id);
    if (reason === "user-stop") controller.abort(reason);
    else f.comfy.history = async () => { controller.abort(reason); return new Promise(() => {}); };
    await assert.rejects(f.resume({ signal: controller.signal }), (error) => error === reason);
    assert.deepEqual(cancels, reason === "user-stop" ? [f.recovery.promptId] : []);
    assert.equal(f.saved.length, 0);
  });
});

test("新生成 durableComfy 的 cancel/interrupt 区分关闭与用户停止并传播错误（fixture）", async (t) => {
  for (const method of ["cancel", "interrupt"]) for (const reason of ["gateway-shutdown", "persist-failed", "user-stop"]) await t.test(`${method}-${reason}`, async (t) => {
    const controller = new AbortController();
    let cancels = 0;
    const failure = new Error("fixture 取消失败");
    const run = async ({ comfy }) => {
      await comfy.submit({});
      controller.abort(reason);
      await comfy[method]("p-original");
      throw controller.signal.reason;
    };
    const f = await fixture(t, { comfy: { baseUrl: () => "http://127.0.0.1:8188", submit: async () => ({ promptId: "p-original" }), [method]: async (id) => { assert.equal(id, "p-original"); cancels++; throw failure; } }, runners: { runImage: run } });
    await assert.rejects(f.execute({ job: { id: "drjob_cancel" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: controller.signal, checkpoint: async () => {} }), (error) => reason === "user-stop" ? error.code === "generation_cancel_failed" : error === reason);
    assert.equal(cancels, reason === "user-stop" ? 1 : 0);
    assert.equal(f.saved.length, 0);
  });
});

async function httpFixture(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test("正式 Comfy 客户端恢复固定端点，只查询 history/queue/view，禁止复用自动发现方法（HTTP fixture）", async (t) => {
  const requests = [];
  let polls = 0;
  const baseUrl = await httpFixture(t, (req, res) => {
    requests.push(`${req.method} ${req.url.split("?")[0]}`);
    if (req.url.startsWith("/history/")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(++polls === 1 ? {} : { "original-prompt": completedHistory() })); }
    else if (req.url === "/queue") res.end(JSON.stringify({ queue_pending: [[0, "original-prompt"]] }));
    else if (req.url.startsWith("/view?")) { res.setHeader("content-type", "image/png"); res.end(png); }
    else { res.statusCode = 500; res.end("不允许的端点"); }
  });
  const f = await recoveryFixture(t, undefined, baseUrl);
  const comfy = createComfyClient({ baseUrl });
  for (const key of ["history", "queue", "view", "submit", "uploadImage"]) comfy[key] = () => assert.fail("不能调用可能自动发现的原客户端");
  comfy.registerGeneratedOutput = async (value) => f.registered.push(value);
  const execute = createDramaMediaExecutor({ ...f.deps, comfy });
  await execute({ job: f.job, project: f.project, operation: f.operation, recovery: f.recovery, signal: new AbortController().signal, checkpoint: async () => {} });
  assert.deepEqual(requests, ["GET /history/original-prompt", "GET /queue", "GET /history/original-prompt", "GET /view"]);
  assert.equal(f.saved.length, 1);
  assert.equal(f.registered.length, 1);
});

test("正式客户端恢复取消时队列删除失败也必须报失败，不能仅凭 interrupt 成功（HTTP fixture）", async (t) => {
  const controller = new AbortController();
  const requests = [];
  const baseUrl = await httpFixture(t, (req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null });
      if (req.url.startsWith("/history/")) { controller.abort("user-stop"); res.end("{}"); }
      else if (req.url === "/queue") { res.statusCode = 500; res.end("删除排队项失败"); }
      else res.end("{}");
    });
  });
  const f = await recoveryFixture(t, undefined, baseUrl);
  const execute = createDramaMediaExecutor({ ...f.deps, comfy: createComfyClient({ baseUrl }) });
  await assert.rejects(execute({ job: f.job, project: f.project, operation: f.operation, recovery: f.recovery, signal: controller.signal, checkpoint: async () => {} }), { code: "generation_cancel_failed" });
  assert.deepEqual(requests.filter((item) => item.method === "POST").sort((a, b) => a.path.localeCompare(b.path)), [
    { method: "POST", path: "/interrupt", body: { prompt_id: "original-prompt" } },
    { method: "POST", path: "/queue", body: { delete: ["original-prompt"] } },
  ]);
  assert.equal(f.saved.length, 0);
});

test("实际 runner 经 durableComfy 处理 user-stop/关闭，关闭不取消采样且保留原检查点（fixture）", async (t) => {
  for (const reason of ["gateway-shutdown", "persist-failed", "user-stop"]) for (const failCancel of reason === "user-stop" ? [false, true] : [false]) await t.test(`${reason}-${failCancel}`, async (t) => {
    const controller = new AbortController();
    const cancels = [], checkpoints = [];
    const comfy = {
      baseUrl: () => "http://127.0.0.1:8188",
      submit: async () => ({ promptId: "real-runner-prompt" }),
      history: async () => { controller.abort(reason); throw new Error("history 已取消"); },
      cancel: async (id) => { cancels.push(id); if (failCancel) throw new Error("取消失败"); },
    };
    const f = await fixture(t, { comfy, runners: undefined, requireModel: () => ({ id: "fixture", workflow: { save: { class_type: "SaveImage", inputs: {} } }, bindings: {} }) });
    f.project.shots[0].refs = { characters: [], scene: "", props: [] };
    await assert.rejects(f.execute({ job: { id: "drjob_real_runner" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: controller.signal, checkpoint: async (value) => checkpoints.push(value) }), { code: failCancel ? "generation_cancel_failed" : "cancelled" });
    assert.deepEqual(cancels, reason === "user-stop" ? ["real-runner-prompt"] : []);
    assert.ok(checkpoints.some((value) => value.recoveryVersion === 1));
    assert.ok(checkpoints.some((value) => value.phase === "submitted" && value.promptId === "real-runner-prompt"));
    assert.equal(f.saved.length, 0);
  });
});

test("ready/submitting 持久化失败禁止提交；submitted 失败保留原采样且禁止取消（fixture）", async (t) => {
  for (const phase of ["ready", "submitting", "submitted"]) await t.test(phase, async (t) => {
    let submits = 0, cancels = 0;
    const failed = new Error("检查点写入失败");
    const run = async ({ comfy }) => { try { await comfy.submit({}); } catch (error) { await comfy.cancel("saved-prompt"); throw error; } };
    const f = await fixture(t, { comfy: { baseUrl: () => "http://127.0.0.1:8188", submit: async () => { submits++; return { promptId: "saved-prompt" }; }, cancel: async () => { cancels++; } }, runners: { runImage: run } });
    await assert.rejects(f.execute({ job: { id: "drjob_persist" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: new AbortController().signal, checkpoint: async (value) => { if (value.phase === phase) throw failed; } }), (error) => error === failed);
    assert.equal(submits, phase === "submitted" ? 1 : 0);
    assert.equal(cancels, phase === "submitting" ? 1 : 0);
    assert.equal(f.saved.length, 0);
  });
});

test("恢复轮询等待、queue 或下载阻塞均受总时限与关闭信号控制（fixture）", async (t) => {
  for (const stage of ["queue", "poll", "view"]) for (const stop of ["timeout", "shutdown"]) await t.test(`${stage}-${stop}`, async (t) => {
    const f = await recoveryFixture(t);
    const controller = new AbortController();
    f.deps.config.requestTimeoutMs = 25;
    const blocked = () => { if (stop === "shutdown") controller.abort("gateway-shutdown"); return new Promise(() => {}); };
    if (stage === "view") f.comfy.view = blocked;
    else {
      f.comfy.history = async () => null;
      f.comfy.queue = stage === "queue" ? blocked : async () => ({ queue_pending: [[0, f.recovery.promptId]] });
      f.deps.config.pollIntervalMs = 10000;
    }
    f.comfy.cancel = () => assert.fail("关闭或超时不可取消原采样");
    await assert.rejects(f.resume({ signal: controller.signal, onProgress: () => { if (stage === "poll" && stop === "shutdown") controller.abort("gateway-shutdown"); } }), stop === "timeout" ? { code: "drama_media_recovery_timeout" } : (error) => error === "gateway-shutdown");
    assert.equal(f.saved.length, 0);
  });
});

test("ready 或 submitting 期间活动端点改变不得提交到新服务器（fixture）", async (t) => {
  for (const phase of ["ready", "submitting"]) await t.test(phase, async (t) => {
    let base = "http://127.0.0.1:8188", submits = 0;
    const run = async ({ comfy }) => comfy.submit({});
    const f = await fixture(t, { comfy: { baseUrl: () => base, submit: async () => { submits++; return { promptId: "wrong" }; } }, runners: { runImage: run } });
    await assert.rejects(f.execute({ job: { id: "drjob_source" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: new AbortController().signal, checkpoint: async (value) => { if (value.phase === phase) base = "http://127.0.0.1:8189"; } }), { code: "drama_media_source_changed" });
    assert.equal(submits, 0);
    assert.equal(f.saved.length, 0);
  });
});

test("提交响应与检查点之间 user-stop 仍取消已接受的原 prompt，关闭不取消（fixture）", async (t) => {
  for (const reason of ["user-stop", "gateway-shutdown"]) await t.test(reason, async (t) => {
    const controller = new AbortController();
    const cancels = [];
    const f = await fixture(t, { comfy: { baseUrl: () => "http://127.0.0.1:8188", submit: async () => { controller.abort(reason); return { promptId: "accepted-prompt" }; }, cancel: async (id) => cancels.push(id) }, runners: { runImage: async ({ comfy }) => comfy.submit({}) } });
    await assert.rejects(f.execute({ job: { id: "drjob_submit_race" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: controller.signal, checkpoint: async () => controller.signal.throwIfAborted() }), (error) => error === reason);
    assert.deepEqual(cancels, reason === "user-stop" ? ["accepted-prompt"] : []);
    assert.equal(f.saved.length, 0);
  });
});

const exec = promisify(execFile);
async function mediaTools(t, binaries) {
  for (const binary of binaries) {
    try { await exec(binary, ["-version"], { windowsHide: true, timeout: 5000 }); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      t.skip(`缺少 ${binary}，未执行真实媒体适配测试`);
      return false;
    }
  }
  return true;
}

test("真实 ffmpeg 超容量参考拼板保留全部格子和映射（fixture，非实际模型验收）", async (t) => {
  if (!await mediaTools(t, ["ffmpeg"])) return;
  const entry = { id: "fixture-image", imageInputs: 3 };
  const f = await fixture(t, { requireModel: () => entry });
  const refs = [
    { kind: "characters", id: "a", name: "人物甲", color: "red" },
    { kind: "characters", id: "b", name: "人物乙", color: "green" },
    { kind: "characters", id: "c", name: "人物丙", color: "blue" },
    { kind: "scenes", id: "scene", name: "办公室", color: "yellow" },
    { kind: "props", id: "prop", name: "合同", color: "magenta" },
  ];
  f.project.assets = { characters: [], scenes: [], props: [] };
  for (const ref of refs) {
    const file = path.join(f.dir, `${ref.id}.png`);
    await exec("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", `color=c=${ref.color}:s=32x32`, "-frames:v", "1", "-threads", "1", file], { windowsHide: true, timeout: 10000 });
    f.project.assets[ref.kind].push({ ...ref, url: `/files/${ref.id}.png` });
  }
  f.project.shots[0].refs = { characters: ["a", "b", "c"], scene: "scene", props: ["prop"] };
  await f.execute({ job: { id: "drjob_board" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: new AbortController().signal, checkpoint: async () => {} });
  const { context } = f.calls[0];
  assert.equal(context.mode, "edit");
  assert.equal(context.images.length, 3);
  assert.deepEqual(context.images.slice(0, 2).map((file) => file.originalname), ["a.png", "b.png"]);
  const board = context.images[2];
  assert.equal(board.grid, "2x2");
  assert.equal(path.dirname(board.path), f.dir);
  assert.deepEqual(await fs.readFile(board.path), board.buffer);
  assert.deepEqual(context.uploadedImages.map((file) => file.name), context.images.map((file) => file.originalname));
  assert.match(context.prompt, /第1格=人物丙\(c\)；第2格=办公室\(scene\)；第3格=合同\(prop\)/);
  assert.match(context.prompt, /独立人物图：图1=人物甲\(a\)；图2=人物乙\(b\)/);
  assert.match(context.prompt, /不生成参考拼板边框与文字/);
  assert.match(context.prompt, /参考图3为2x2素材拼板/);
  const { stdout } = await exec("ffmpeg", ["-nostdin", "-v", "error", "-i", board.path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024, windowsHide: true, timeout: 10000 });
  assert.equal(stdout.length, 1024 * 1024 * 3);
  const pixel = (x, y) => [...stdout.subarray((y * 1024 + x) * 3, (y * 1024 + x) * 3 + 3)];
  for (const [x, y, expected] of [[256, 256, [0, 0, 255]], [768, 256, [255, 255, 0]], [256, 768, [255, 0, 255]], [768, 768, [255, 255, 255]]]) {
    assert.ok(pixel(x, y).every((value, i) => Math.abs(value - expected[i]) <= 8), `拼板格子颜色不符：${pixel(x, y)}`);
  }
  entry.id = "image-qwen21";
  await f.execute({ job: { id: "drjob_qwen_board" }, project: f.project, operation: { kind: "shot-image", shotId: "s" }, signal: new AbortController().signal, checkpoint: async () => {} });
  const reordered = f.calls[1].context;
  assert.equal(reordered.images[0].originalname, "b.png");
  assert.equal(reordered.images[1].grid, "2x2");
  assert.equal(reordered.images[2].originalname, "a.png");
  assert.match(reordered.prompt, /参考图片2为2x2素材拼板/);
  assert.doesNotMatch(reordered.prompt, /最后一张/);
});

test("真实 ffmpeg fullClips 按源片时长与章节镜头顺序合成，非整段模式仍按计划裁切（非实际模型验收）", async (t) => {
  if (!await mediaTools(t, ["ffmpeg", "ffprobe"])) return;
  const merges = [];
  const merger = createVideoMerger({ config: { mergeTimeoutMs: 30000 } });
  const f = await fixture(t, { videoMerger: { merge: async (args) => { merges.push(args); return merger.merge(args); } } });
  const sources = [{ id: "first", color: "red", duration: 1.4 }, { id: "second", color: "green", duration: 1.2 }, { id: "third", color: "blue", duration: 1.6 }];
  for (const source of sources) {
    await exec("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", `color=c=${source.color}:s=64x64:r=10`, "-t", String(source.duration), "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", path.join(f.dir, `${source.id}.mp4`)], { windowsHide: true, timeout: 10000 });
    source.buffer = await fs.readFile(path.join(f.dir, `${source.id}.mp4`));
  }
  f.project.chapters = [{ id: "later", seq: 2 }, { id: "earlier", seq: 1 }, { id: "excluded", seq: 3 }];
  f.project.shots = [
    { id: "third", chapterId: "later", seq: 1, duration: 1, videoUrl: "/files/third.mp4" },
    { id: "second", chapterId: "earlier", seq: 2, duration: 1, videoUrl: "/files/second.mp4" },
    { id: "excluded", chapterId: "excluded", seq: 1, duration: 99, videoUrl: "/files/missing.mp4" },
    { id: "first", chapterId: "earlier", seq: 1, duration: 1, videoUrl: "/files/first.mp4" },
  ];
  for (const fullClips of [true, false]) {
    const jobId = `drjob_merge_${fullClips}`;
    const result = await f.execute({ job: { id: jobId }, project: f.project, operation: { kind: "merge", chapterIds: ["later", "earlier"], fullClips, title: "合成测试" }, signal: new AbortController().signal, checkpoint: async () => {} });
    const args = merges.at(-1);
    const expectedDurations = fullClips ? [1.4, 1.2, 1.6] : [1, 1, 1];
    let cursor = 0;
    for (const [index, clip] of args.clips.entries()) {
      assert.deepEqual(clip.buffer, sources[index].buffer);
      assert.equal(clip.inPoint, 0);
      assert.equal(clip.duration, expectedDurations[index]);
      assert.equal(clip.outPoint, expectedDurations[index]);
      assert.ok(Math.abs(clip.start - cursor) < 0.0001);
      cursor += expectedDurations[index];
    }
    assert.equal(args.clips.length, 3);
    assert.ok(Math.abs(args.totalSeconds - cursor) < 0.0001);
    const [width, height] = dramaImageSize(f.project.settings).split("x").map(Number);
    assert.deepEqual(args.size, { width, height });
    assert.equal(f.project.films.length, 0);
    const patch = result.patch({ ...f.project, films: [{ id: "existing", title: "已有成片" }] });
    const film = patch.films[0];
    assert.equal(result.result.filmId, film.id);
    assert.equal(film.shotCount, 3);
    assert.equal(film.duration, Math.round(cursor));
    assert.equal(film.storageKey, "");
    assert.equal(patch.films[1].id, "existing");
    assert.equal(result.patch({ ...f.project, films: patch.films }).films.length, 2);
    const file = await readDramaMedia({ outputDir: f.dir }, film.url, "video");
    const info = merger.probeFile(file.path);
    assert.ok(Math.abs(info.duration - cursor) < 0.15, `合成时长 ${info.duration}，预期 ${cursor}`);
    assert.equal(info.width, width);
    assert.equal(info.height, height);
    await exec("ffmpeg", ["-nostdin", "-v", "error", "-i", file.path, "-f", "null", "-"], { windowsHide: true, timeout: 10000 });
  }
  assert.equal(merges.length, 2);
  assert.equal(f.saved.length, 2);
  assert.equal(f.calls.length, 0);
});

test("fullClips 无法探测真实时长时拒绝合成，不静默退回计划时长（fixture）", async (t) => {
  if (!await mediaTools(t, ["ffprobe"])) return;
  let merges = 0;
  const f = await fixture(t, { videoMerger: { merge: async () => { merges++; throw new Error("不得调用合成"); } } });
  await fs.writeFile(path.join(f.dir, "invalid.mp4"), "无效视频fixture");
  f.project.shots[0].videoUrl = "/files/invalid.mp4";
  await assert.rejects(f.execute({ job: { id: "drjob_bad_clip" }, project: f.project, operation: { kind: "merge", chapterIds: ["c"], fullClips: true }, signal: new AbortController().signal, checkpoint: async () => {} }), /真实时长读取失败/);
  assert.equal(merges, 0);
  assert.equal(f.saved.length, 0);
  assert.equal(f.project.films.length, 0);
});
