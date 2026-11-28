import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { before, after, test } from "node:test";
import { createGatewayApp, stopGateway } from "../src/server.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";
let root, gateway, server, base, saved;
const secret = "media-fixture-token";
before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "media-delete-http-"));
  const workflowDir = path.join(root, "workflows");
  await fsp.mkdir(workflowDir);
  await fsp.writeFile(path.join(workflowDir, "registry.json"), JSON.stringify({ version: 1, workflows: [] }));
  gateway = await createGatewayApp({ comfyUrl: "http://127.0.0.1:1", comfyDir: "", comfyFrontendDir: "", comfyWorkflowsDir: "", workflowDir, desktopDistribution: true, scanOnStart: false, watchWorkflows: false, updateEnabled: false, resourcesIndexUrl: "", resourcesIndexUrlBackup: "", dataDir: path.join(root, "data"), outputDir: path.join(root, "data", "outputs"), gatewayToken: secret, allowRemote: true, corsOrigins: ["http://localhost:3000", "http://localhost:3001"] });
  saved = await gateway.tasks.saveOutput("http_media", Buffer.from("fixture-media"), "mp4");
  const task = gateway.tasks.create({ id: "http_media" });
  Object.assign(task, saved, { status: "completed", outputFiles: [saved.file] });
  await gateway.tasks.persistNow();
  server = gateway.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (gateway) await stopGateway(gateway);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (root) await fsp.rm(root, { recursive: true, force: true, maxRetries: 3 });
});
const post = (route, body, headers = {}) => fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json", "x-gateway-token": secret, origin: "http://localhost:3000", ...headers }, body: JSON.stringify(body) });

test("HTTP delete-plan 返回固定契约，沿用认证并拒绝跨域和任意路径", async () => {
  const response = await post("/api/media/delete-plan", { items: [{ taskId: "http_media", outputIndex: 0 }] });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.match(result.token, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.files, [{ path: saved.file, bytes: 13 }]);
  assert.ok(Array.isArray(result.warnings));
  assert.match(result.backupPath, /media-delete-backups/);
  assert.equal((await post("/api/media/delete-plan", { items: [{ taskId: "http_media" }] }, { "x-gateway-token": "wrong" })).status, 401);
  assert.equal((await post("/api/media/delete-plan", { items: [{ taskId: "http_media" }] }, { origin: "https://evil.invalid" })).status, 403);
  assert.equal((await post("/api/media/delete-plan", { items: [{ path: saved.file }] })).status, 400);
  assert.equal((await post("/api/media/delete-plan", { items: [{ url: `${base}${saved.url}` }] })).status, 200);
});

test("HTTP commit 会话绑定、必须确认、文件变更后拒绝且令牌不可重用", async () => {
  const result = await (await post("/api/media/delete-plan", { items: [{ taskId: "http_media" }] })).json();
  assert.equal((await post("/api/media/delete-commit", { token: result.token, confirmed: true }, { origin: "http://localhost:3001" })).status, 403);
  assert.equal((await post("/api/media/delete-commit", { token: result.token })).status, 400);
  await fsp.writeFile(saved.file, "changed-fixture");
  const response = await post("/api/media/delete-commit", { token: result.token, confirmed: true });
  assert.equal(response.status, 409);
  const failure = await response.json();
  assert.equal(failure.error.code, "media_delete_changed");
  assert.equal(failure.error.details.backupPath, result.backupPath);
  assert.deepEqual(failure.error.details.deleted, []);
  assert.equal((await post("/api/media/delete-commit", { token: result.token, confirmed: true })).status, 409);
});

test("HTTP 已删除任务禁止手动恢复，结果 URL 不再返回", async () => {
  await gateway.tasks.markArtifactsDeleted([saved.file]);
  const response = await post("/v1/videos/http_media/recover", {});
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "artifact_deleted");
  assert.equal(gateway.tasks.publicTask(gateway.tasks.get("http_media")).url, null);
});
