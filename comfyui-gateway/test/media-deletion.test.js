import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createMediaDeletion, createOutputRegistry, mediaDeletionOwner, windowsRecycleCommand } from "../src/media-deletion.js";
import { createTaskStore } from "../src/tasks.js";
import { runWorkflow } from "../src/runner.js";

const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
const owner = "fixture-session";
async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "media-delete-test-"));
  const dataDir = path.join(root, "data"), comfyDir = path.join(root, "comfy");
  for (const dir of [dataDir, path.join(comfyDir, "output"), path.join(comfyDir, "temp"), path.join(comfyDir, "input")]) await fsp.mkdir(dir, { recursive: true });
  const config = { dataDir, outputDir: path.join(dataDir, "outputs"), comfyDir, comfyUrl: "http://127.0.0.1:8188", publicBaseUrl: "http://127.0.0.1:8190", corsOrigins: ["http://localhost:3000"] };
  const registry = createOutputRegistry({ config });
  await registry.load();
  const tasks = createTaskStore({ dataDir, outputRegistry: registry });
  await tasks.load();
  const recycled = [];
  const trash = async (record) => {
    assert.ok(record.path.startsWith(root + path.sep));
    recycled.push(record.path);
    await fsp.rename(record.path, path.join(root, `recycled-${recycled.length}`));
  };
  const service = (options = {}) => createMediaDeletion({ config, tasks, registry, trash, ...options });
  async function output(name = "one", body = "generated", ext = "png", legacy = false) {
    const store = legacy ? createTaskStore({ dataDir }) : tasks;
    const saved = await store.saveOutput(name, Buffer.from(body), ext);
    const task = tasks.create({ id: name, object: ext === "mp4" ? "video" : "image" });
    Object.assign(task, saved, { outputFiles: [saved.file], status: "completed", result: { data: [{ url: saved.url }] } });
    await tasks.persistNow();
    return { saved, task };
  }
  async function original(filename, body = "generated", type = "output", register = true) {
    const target = path.join(comfyDir, type, filename);
    await fsp.writeFile(target, body);
    if (register) await registry.registerComfy({ file: { filename, type }, buffer: Buffer.from(body), promptId: "fixture-prompt" });
    return target;
  }
  t.after(async () => { await tasks.persistNow(); await fsp.rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { root, dataDir, comfyDir, config, registry, tasks, recycled, service, output, original, trash };
}
const plan = (service, items) => service.plan({ items, owner });
const commit = (service, token) => service.commit({ token, owner, confirmed: true });

async function snapshot(root) {
  const result = {};
  for (const item of await fsp.readdir(root, { withFileTypes: true })) {
    const target = path.join(root, item.name);
    if (item.isDirectory()) result[item.name] = await snapshot(target);
    else result[item.name] = sha(await fsp.readFile(target));
  }
  return result;
}

test("计划纯读：同 SHA 两份网关副本与精确原文件共享，输入和同名未登记原文件不删", async (t) => {
  const f = await fixture(t);
  const a = await f.output("a"), b = await f.output("b");
  const original = await f.original("actual.png");
  a.task.promptId = "fixture-prompt";
  b.task.promptId = "fixture-prompt";
  const partial = f.tasks.create({ id: "partial", object: "video" });
  Object.assign(partial, { status: "failed", error: "output_download_failed", partialOutput: { promptId: "fixture-prompt" } });
  await f.tasks.persistNow();
  const unregistered = await f.original("same-hash-unregistered.png", "generated", "output", false);
  const input = await f.original("reference.png", "generated", "input");
  const before = await snapshot(f.root);
  const service = f.service();
  const result = await plan(service, [{ sha256: sha("generated"), taskId: "a", outputIndex: 0 }]);
  assert.deepEqual(new Set(result.files.map((file) => file.path)), new Set([a.saved.file, b.saved.file, original]));
  assert.deepEqual(await snapshot(f.root), before);
  const removed = await commit(service, result.token);
  assert.equal(removed.ok, true);
  assert.equal(removed.deleted.length, 3);
  assert.equal(fs.existsSync(input), true);
  assert.equal(fs.existsSync(unregistered), true);
  for (const file of (await fsp.readdir(result.backupPath)).filter((file) => file !== "manifest.json")) assert.equal(sha(await fsp.readFile(path.join(result.backupPath, file))), sha("generated"));
  assert.equal(f.tasks.get("a").artifactDeleted, true);
  assert.equal(f.tasks.get("b").result, null);
  assert.equal(f.tasks.get("partial").error, "artifact_deleted");
  assert.equal(f.registry.isPromptDeleted("fixture-prompt"), true);
  assert.equal(f.tasks.contentPath("a"), null);
  await assert.rejects(commit(service, result.token), { code: "media_delete_token_invalid" });
});

test("任务重载不能按旧路径复活已删除结果", async (t) => {
  const f = await fixture(t);
  const { saved } = await f.output("video", "video", "mp4");
  const service = f.service();
  const result = await plan(service, [{ taskId: "video" }]);
  await commit(service, result.token);
  await fsp.copyFile(path.join(result.backupPath, `0_${path.basename(saved.file)}`), saved.file);
  const reloaded = createTaskStore({ dataDir: f.dataDir });
  await reloaded.load();
  assert.equal(reloaded.get("video").error, "artifact_deleted");
  assert.equal(reloaded.get("video").url, null);
  assert.equal(reloaded.get("video").status, "failed");
  assert.equal(reloaded.contentPath("video"), null);
  const registry = createOutputRegistry({ config: f.config });
  await registry.load();
  assert.equal(registry.isDeleted(saved.file), true);
});

test("旧任务索引按 hash 精确补副本，history 只能匹配完整元数据和真实 SHA", async (t) => {
  const f = await fixture(t);
  const a = await f.output("legacy_a", "legacy", "png", true);
  const b = await f.output("legacy_b", "legacy", "png", true);
  a.task.promptId = "old-prompt";
  const original = await f.original("legacy.png", "legacy", "output", false);
  const wrong = await f.original("wrong.png", "other", "output", false);
  const service = f.service({ comfy: { history: async () => ({ status: { completed: true }, outputs: { "1": { images: [{ filename: "legacy.png", type: "output" }, { filename: "wrong.png", type: "output" }] } } }) } });
  const result = await plan(service, [{ url: `${f.config.publicBaseUrl}${a.saved.url}` }]);
  assert.deepEqual(new Set(result.files.map((file) => file.path)), new Set([a.saved.file, b.saved.file, original]));
  assert.equal(result.files.some((file) => file.path === wrong), false);
  assert.ok(result.warnings.some((text) => text.includes("legacy_b") && text.includes("元数据")));
});

test("旧记录仅持有 result URL 时按 outputIndex 精确解析并标记不可恢复", async (t) => {
  const f = await fixture(t);
  const { task, saved } = await f.output("url_only", "legacy", "png", true);
  task.outputFiles = [];
  task.file = null;
  task.url = null;
  await f.tasks.persistNow();
  const service = f.service();
  const result = await plan(service, [{ taskId: "url_only", outputIndex: 0 }]);
  assert.deepEqual(result.files, [{ path: saved.file, bytes: 6 }]);
  await commit(service, result.token);
  assert.equal(f.tasks.get("url_only").error, "artifact_deleted");
  assert.equal(f.tasks.get("url_only").result, null);
});

test("单张删除保持多图索引及未删除图片，重载后仍可单独删除下一张", async (t) => {
  const f = await fixture(t);
  const first = await f.tasks.saveOutput("batch_0", Buffer.from("first"), "png");
  const second = await f.tasks.saveOutput("batch_1", Buffer.from("second"), "png");
  const task = f.tasks.create({ id: "batch", object: "image" });
  Object.assign(task, first, { status: "completed", outputFiles: [first.file, second.file], result: { data: [{ url: first.url }, { url: second.url }] } });
  await f.tasks.persistNow();
  const service = f.service();
  await commit(service, (await plan(service, [{ taskId: "batch", outputIndex: 0 }])).token);
  assert.equal(task.status, "completed");
  assert.equal(task.result.data[0].artifactDeleted, true);
  assert.equal(task.result.data[1].url, second.url);
  assert.equal(task.file, second.file);
  const reloaded = createTaskStore({ dataDir: f.dataDir, outputRegistry: f.registry });
  await reloaded.load();
  assert.equal(reloaded.get("batch").status, "completed");
  assert.equal(reloaded.get("batch").result.data[1].url, second.url);
  const next = await plan(service, [{ taskId: "batch", outputIndex: 1 }]);
  assert.deepEqual(next.files.map(file => file.path), [second.file]);
  await commit(service, next.token);
  assert.equal(task.artifactDeleted, true);
});

test("自定义 outputDir 的保存、任务路径和删除共用同一根目录", async (t) => {
  const f = await fixture(t);
  f.config.outputDir = path.join(f.root, "custom-outputs");
  const tasks = createTaskStore({ dataDir: f.dataDir, outputDir: f.config.outputDir, outputRegistry: f.registry });
  const saved = await tasks.saveOutput("custom", Buffer.from("custom"), "png");
  assert.equal(path.dirname(saved.file), f.config.outputDir);
  const service = f.service({ tasks });
  assert.deepEqual((await plan(service, [{ sha256: sha("custom") }])).files.map(file => file.path), [saved.file]);
});

test("hash 冲突、任意 path、跨域 URL、编码穿越及越界索引全部拒绝", async (t) => {
  const f = await fixture(t);
  const { saved } = await f.output();
  const service = f.service();
  for (const item of [
    { path: saved.file }, { sha256: "x" }, { taskId: "one", sha256: sha("wrong") },
    { taskId: "one", outputIndex: -1 }, { taskId: "one", outputIndex: 2 },
    { url: "https://external.invalid/files/one.png" }, { url: "/files/%2e%2e%2finput.png" },
    { url: "/files/%2e%2e%5cinput.png" }, { url: "/files/../one.png" },
    { url: `${f.config.publicBaseUrl}/files/../files/one.png` },
  ]) await assert.rejects(plan(service, [item]));
  const outsider = path.join(f.root, "outside.png");
  await fsp.writeFile(outsider, "outside");
  f.tasks.get("one").file = outsider;
  f.tasks.get("one").outputFiles = [outsider];
  await assert.rejects(plan(service, [{ taskId: "one" }]), { code: "media_delete_unsafe_path" });
});

test("symlink/junction、模型/配置扩展及 input 根目录不登记", async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.root, "outside");
  await fsp.mkdir(outside);
  await fsp.writeFile(path.join(outside, "file.png"), "generated");
  const link = path.join(f.config.outputDir, "linked");
  await fsp.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.registry.registerGateway(path.join(link, "file.png"), Buffer.from("generated")), { code: "media_delete_unsafe_path" });
  const hardlink = path.join(f.config.outputDir, "hardlinked.png");
  await fsp.link(path.join(outside, "file.png"), hardlink);
  await assert.rejects(f.registry.registerGateway(hardlink, Buffer.from("generated")), { code: "media_delete_unsafe_path" });
  for (const filename of ["model.safetensors", "workflow.json", "setup.yaml", "run.ps1"]) {
    const target = path.join(f.config.outputDir, filename);
    await fsp.writeFile(target, "generated");
    assert.equal(await f.registry.registerGateway(target, Buffer.from("generated")), null);
  }
  assert.equal(await f.registry.registerComfy({ file: { filename: "file.png", subfolder: "../input", type: "output" }, buffer: Buffer.from("generated") }), null);
  assert.equal(await f.registry.registerComfy({ file: { filename: "file.png", type: "input" }, buffer: Buffer.from("generated") }), null);
  assert.equal(f.registry.entries().length, 0);
});

test("计划后修改、换根或缺文件阻断提交，不回收任何文件", async (t) => {
  for (const mutation of ["change", "missing", "root", "symlink"]) {
    const f = await fixture(t);
    const { saved } = await f.output();
    const service = f.service();
    const result = await plan(service, [{ taskId: "one" }]);
    if (mutation === "change") await fsp.writeFile(saved.file, "changed");
    if (mutation === "missing") await fsp.rename(saved.file, path.join(f.root, "moved.png"));
    if (mutation === "root") f.config.dataDir = path.join(f.root, "different");
    if (mutation === "root") f.config.outputDir = path.join(f.root, "different", "outputs");
    if (mutation === "symlink") {
      await fsp.rename(f.config.outputDir, path.join(f.root, "moved"));
      await fsp.symlink(path.join(f.root, "moved"), f.config.outputDir, process.platform === "win32" ? "junction" : "dir");
    }
    await assert.rejects(commit(service, result.token));
    assert.equal(f.recycled.length, 0);
  }
});

test("超过十文件批处理，回收部分失败立即停止并返回完整备份位置和已删除清单", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 12; i++) await f.output(`file_${i}`);
  let called = 0;
  const service = f.service({ trash: async (record) => { if (++called === 11) throw Error("fixture-trash-failed"); await f.trash(record); } });
  const result = await plan(service, [{ sha256: sha("generated") }]);
  await assert.rejects(commit(service, result.token), (error) => {
    assert.equal(error.details.backupPath, result.backupPath);
    assert.equal(error.details.deleted.length, 10);
    return /fixture-trash-failed/.test(error.message);
  });
  assert.equal(called, 11);
  assert.equal((await fsp.readdir(result.backupPath)).length, 13);
  assert.equal(result.files.filter((file) => fs.existsSync(file.path)).length, 2);
});

test("备份失败、哈希损坏或空间不足时完全不回收", async (t) => {
  for (const options of [
    { backup: async () => { throw Error("fixture-backup-failed"); } },
    { backup: async (_source, target) => fsp.writeFile(target, "corrupted") },
    { checkSpace: async () => { throw Object.assign(Error("fixture-no-space"), { code: "ENOSPC" }); } },
  ]) {
    const f = await fixture(t);
    const { saved } = await f.output();
    const service = f.service(options);
    const result = await plan(service, [{ taskId: "one" }]);
    await assert.rejects(commit(service, result.token), (error) => Boolean(error.details.backupPath));
    assert.equal(f.recycled.length, 0);
    assert.equal(fs.existsSync(saved.file), true);
    assert.equal(f.tasks.get("one").artifactDeleted, undefined);
  }
});

test("活跃任务、提交新活跃任务和在途同步请求均拒绝，不取消生成", async (t) => {
  const f = await fixture(t);
  const { task } = await f.output();
  const service = f.service();
  task.status = "running";
  await assert.rejects(plan(service, [{ sha256: sha("generated") }]), { code: "media_delete_active_task" });
  task.status = "completed";
  const result = await plan(service, [{ taskId: "one" }]);
  f.tasks.create({ id: "new_generation" });
  await assert.rejects(commit(service, result.token), { code: "media_delete_active_task" });
  assert.equal(f.tasks.get("new_generation").status, "queued");
  f.tasks.get("new_generation").status = "completed";
  await assert.rejects(plan(f.service({ isBusy: () => true }), [{ taskId: "one" }]), { code: "media_delete_active_task" });
});

test("token 会话绑定、明确确认、时效和一次性消费", async (t) => {
  const f = await fixture(t);
  await f.output();
  let now = 0;
  const service = f.service({ now: () => now, ttlMs: 100 });
  const result = await plan(service, [{ taskId: "one" }]);
  await assert.rejects(service.commit({ token: result.token, owner: "other", confirmed: true }), { code: "media_delete_owner" });
  await assert.rejects(service.commit({ token: result.token, owner, confirmed: "true" }), { code: "media_delete_confirmation_required" });
  now = 101;
  await assert.rejects(commit(service, result.token), { code: "media_delete_token_invalid" });
  assert.equal(f.recycled.length, 0);
});

test("缺失文件计划给 warning 且不写盘；下载内容与原文件 hash 冲突不会登记", async (t) => {
  const f = await fixture(t);
  const { saved } = await f.output();
  await fsp.rename(saved.file, path.join(f.root, "moved.png"));
  const before = await snapshot(f.root);
  const result = await plan(f.service(), [{ taskId: "one", sha256: sha("generated") }]);
  assert.equal(result.files.length, 0);
  assert.ok(result.warnings.some((text) => text.includes("不存在")));
  assert.deepEqual(await snapshot(f.root), before);
  const original = await f.original("conflict.png", "different", "output", false);
  assert.equal(await f.registry.registerComfy({ file: { filename: "conflict.png", type: "output" }, buffer: Buffer.from("generated") }), null);
  assert.equal(f.registry.entries().some((entry) => entry.path === original), false);
});

test("本机配置和 launcher 可确认根目录，远端 ComfyUI 不得登记本机同名文件", async (t) => {
  const f = await fixture(t);
  const original = await f.original("temp.wav", "generated", "temp", false);
  await f.registry.registerComfy({ file: { filename: "temp.wav", type: "temp" }, buffer: Buffer.from("generated") });
  assert.ok(f.registry.entries().some((entry) => entry.path === original));
  f.config.comfyUrl = "https://remote.invalid";
  assert.equal(await f.registry.registerComfy({ file: { filename: "temp.wav", type: "temp" }, buffer: Buffer.from("generated") }), null);
  f.config.comfyUrl = "http://127.0.0.1:8188";
  f.config.launcherConfigPath = path.join(f.root, "launcher.json");
  await fsp.writeFile(f.config.launcherConfigPath, JSON.stringify({ comfyDir: f.comfyDir }));
  f.config.comfyDir = "";
  assert.ok(f.registry.roots().some((entry) => entry.root === path.join(f.comfyDir, "output")));
});

test("runner 统一登记图片、音频和 temp，覆盖同步/b64/文件响应分支之前", async (t) => {
  const f = await fixture(t);
  const filenames = ["image.png", "audio.wav", "video.mp4"];
  for (const filename of filenames) await f.original(filename, "generated", "output", false);
  const comfy = {
    submit: async () => ({ promptId: "runner-prompt" }),
    history: async () => ({ status: { completed: true }, outputs: { "1": { images: [{ filename: "image.png", type: "output" }], audio: [{ filename: "audio.wav", type: "output" }], videos: [{ filename: "video.mp4", type: "output" }] } } }),
    view: async () => ({ buffer: Buffer.from("generated"), contentType: "application/octet-stream" }),
    registerGeneratedOutput: f.registry.registerComfy,
  };
  const result = await runWorkflow({ entry: { id: "test", name: "test", workflow: { "1": { class_type: "Fixture", inputs: {} } }, bindings: {} }, context: { params: {} }, comfy });
  assert.equal(result.files.length, 3);
  assert.equal(f.registry.entries().length, 3);
  assert.ok(f.registry.entries().every((entry) => entry.promptId === "runner-prompt" && entry.sha256 === sha("generated")));
});

test("请求绑定校验严格 origin、token 和 JSON，不接受 wildcard 越权", () => {
  const config = { gatewayToken: "secret", publicBaseUrl: "http://127.0.0.1:8190", corsOrigins: ["http://localhost:3000", "*"] };
  const req = { headers: { origin: "http://localhost:3000", "x-gateway-token": "secret", host: "127.0.0.1:8190" }, socket: { remoteAddress: "127.0.0.1" }, protocol: "http", is: () => true };
  const owner = mediaDeletionOwner(req, config);
  assert.equal(owner.length, 64);
  assert.throws(() => mediaDeletionOwner({ ...req, headers: { ...req.headers, origin: "https://evil.invalid" } }, config), { code: "media_delete_origin" });
  assert.throws(() => mediaDeletionOwner({ ...req, headers: { ...req.headers, "x-gateway-token": "wrong" } }, config), { code: "unauthorized" });
  assert.throws(() => mediaDeletionOwner({ ...req, is: () => false }, config), { code: "media_delete_content_type" });
  assert.throws(() => mediaDeletionOwner({ ...req, socket: { remoteAddress: "10.0.0.1" } }, { ...config, gatewayToken: "" }), { code: "unauthorized" });
  assert.notEqual(mediaDeletionOwner({ ...req, headers: { ...req.headers, origin: "http://127.0.0.1:8190" } }, config), owner);
});

test("备份成功后即使任务索引持久化失败也不回收，注册墓碑阻止下次启动恢复", async (t) => {
  const f = await fixture(t);
  const { saved } = await f.output();
  const service = f.service();
  const result = await plan(service, [{ taskId: "one" }]);
  f.tasks.markArtifactsDeleted = async () => { throw Error("fixture-persist-failed"); };
  await assert.rejects(commit(service, result.token), /fixture-persist-failed/);
  assert.equal(f.recycled.length, 0);
  assert.equal(fs.existsSync(saved.file), true);
  const registry = createOutputRegistry({ config: f.config });
  await registry.load();
  const loaded = createTaskStore({ dataDir: f.dataDir, outputRegistry: registry });
  await loaded.load();
  assert.equal(loaded.get("one").error, "artifact_deleted");
});

test("备份目录链接和备份后的源文件改写均阻断回收", async (t) => {
  const f = await fixture(t);
  const { saved } = await f.output();
  const unsafe = path.join(f.root, "unsafe-backups");
  await fsp.mkdir(unsafe);
  await fsp.symlink(unsafe, path.join(f.dataDir, "media-delete-backups"), process.platform === "win32" ? "junction" : "dir");
  const service = f.service();
  const result = await plan(service, [{ taskId: "one" }]);
  await assert.rejects(commit(service, result.token), { code: "media_delete_unsafe_path" });
  assert.deepEqual(await fsp.readdir(unsafe), []);
  assert.equal(f.recycled.length, 0);
  const other = await fixture(t);
  await other.output();
  const changing = other.service({ backup: async (source, target) => { await fsp.copyFile(source, target); await fsp.writeFile(source, "changed-after-backup"); } });
  await assert.rejects(commit(changing, (await plan(changing, [{ taskId: "one" }])).token), { code: "media_delete_changed" });
  assert.equal(other.recycled.length, 0);
  assert.equal(fs.existsSync(saved.file), true);
});

test("Windows 回收仅使用编码脚本和编码路径数据，无脚本落盘及永久删除 fallback", () => {
  const filename = "C:/output/evil'; $(not-a-command).png";
  const encoded = windowsRecycleCommand({ path: filename, sha256: sha("file"), bytes: 4 });
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.equal(script.includes(filename), false);
  assert.match(script, /FromBase64String/);
  assert.match(script, /SendToRecycleBin/);
  assert.match(script, /Get-FileHash -LiteralPath/);
  assert.doesNotMatch(script, /Remove-Item|\.ps1|\.bat|DeletePermanently/);
});
