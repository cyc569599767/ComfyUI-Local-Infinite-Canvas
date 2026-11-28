import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { detectComfyLayout } from "./directories.js";
import { collectOutputFiles } from "./runner.js";
import { writeJsonAtomic } from "./util.js";

const execFileAsync = promisify(execFile);
const MEDIA = new Set("png jpg jpeg webp gif bmp tif tiff avif mp4 webm mov mkv avi m4v wav mp3 flac aac m4a opus ogg glb gltf obj stl ply splat".split(" "));
const PROTECTED = /^(input|inputs|models|checkpoints|loras|config|configs|workflows|custom_nodes)$/i;
const HASH = /^[a-f0-9]{64}$/i;
const ACTIVE = new Set(["queued", "running", "cancelling"]);
const key = (value) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const equalPath = (a, b) => key(a) === key(b);
const fail = (message, code = "media_delete_invalid", status = 400, details) => Object.assign(new Error(message), { code, status, details });
const hashBuffer = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const inside = (root, target) => {
  const relative = path.relative(root, target);
  return Boolean(relative) && !relative.split(path.sep).includes("..") && !path.isAbsolute(relative);
};

function identity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].map(String).join(":");
}

// 检查整条祖先链，包含根目录本身，拒绝 junction、符号链接和非目录祖先。
async function noLinks(target, directory = false) {
  const absolute = path.resolve(target);
  let current = path.parse(absolute).root;
  const parts = absolute.slice(current.length).split(path.sep).filter(Boolean);
  let stat = await fsp.lstat(current, { bigint: true });
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    stat = await fsp.lstat(current, { bigint: true });
    if (stat.isSymbolicLink() || ((index < parts.length - 1 || directory) && !stat.isDirectory())) {
      throw fail("媒体路径包含链接或非目录祖先", "media_delete_unsafe_path", 409);
    }
  }
  if (!equalPath(await fsp.realpath(absolute), absolute)) throw fail("媒体路径发生重定向", "media_delete_unsafe_path", 409);
  return stat;
}

function validateMediaPath(target, root) {
  if (typeof target !== "string" || !path.isAbsolute(target) || !inside(root, target)) throw fail("文件不在受管输出目录", "media_delete_unsafe_path", 403);
  const relative = path.relative(root, target);
  const parts = relative.split(path.sep);
  if (path.resolve(root).split(path.sep).some((part) => PROTECTED.test(part)) || parts.some((part) => PROTECTED.test(part) || !part || part === "." || part === ".." || /[\x00-\x1f<>:"|?*]/.test(part) || /[. ]$/.test(part))) {
    throw fail("受保护目录或文件名不能删除", "media_delete_unsafe_path", 403);
  }
  if (!MEDIA.has(path.extname(target).slice(1).toLowerCase())) throw fail("仅允许删除生成媒体文件", "media_delete_not_media", 403);
}

async function inspect(target, root) {
  validateMediaPath(target, root);
  const stat = await noLinks(target);
  if (!stat.isFile() || stat.nlink !== 1n) throw fail("只允许独立的常规媒体文件", "media_delete_unsafe_path", 409);
  const handle = await fsp.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (identity(await handle.stat({ bigint: true })) !== identity(stat)) throw fail("媒体文件身份发生变化", "media_delete_changed", 409);
    const hash = crypto.createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await noLinks(target);
    if (identity(after) !== identity(stat) || identity(await handle.stat({ bigint: true })) !== identity(stat)) throw fail("媒体文件在校验期间发生变化", "media_delete_changed", 409);
    return { path: path.resolve(target), root: path.resolve(root), bytes: Number(stat.size), identity: identity(stat), sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

function originOf(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.origin : "";
  } catch { return ""; }
}

export function mediaDeletionOwner(req, config) {
  const origin = String(req.headers.origin || "");
  const remote = String(req.socket?.remoteAddress || "");
  const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote);
  const token = String(req.headers["x-gateway-token"] || String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")).trim();
  if (config.gatewayToken) {
    const expected = Buffer.from(config.gatewayToken), actual = Buffer.from(token);
    if (!actual.length || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw fail("缺少有效的网关令牌", "unauthorized", 401);
  } else if (!loopback) {
    throw fail("远程媒体删除必须配置网关令牌", "unauthorized", 401);
  }
  const allowed = new Set([config.publicBaseUrl, ...(config.corsOrigins || [])].map(originOf).filter(Boolean));
  // Host 仅在确认为回环主机时加入，不能把任意 Host 当成可信来源。
  const own = originOf(`${req.protocol || "http"}://${req.headers.host || ""}`);
  if (own && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(own).hostname)) allowed.add(own);
  if (origin && (!originOf(origin) || !allowed.has(origin) || originOf(origin) !== origin)) throw fail("媒体删除请求来源不受信任", "media_delete_origin", 403);
  if (!origin && req.headers["sec-fetch-site"] === "cross-site") throw fail("缺少可信请求来源", "media_delete_origin", 403);
  if (!req.is?.("application/json")) throw fail("媒体删除只接受 JSON 请求", "media_delete_content_type", 415);
  // 同一来源、认证身份和客户端绑定；不依赖每次请求都变化的 request-id。
  return hashBuffer(Buffer.from(JSON.stringify([origin, remote, token])));
}

export function createOutputRegistry({ config, getComfyRoot, getComfyUrl, logger } = {}) {
  const records = new Map();
  const indexPath = path.join(config.dataDir, "generated-outputs.json");
  let saving = Promise.resolve();

  function roots() {
    const result = [{ root: path.resolve(config.dataDir, "outputs"), kind: "gateway" }];
    if (config.outputDir && !result.some((item) => equalPath(item.root, config.outputDir))) result.push({ root: path.resolve(config.outputDir), kind: "gateway" });
    const url = originOf(getComfyUrl?.() || config.comfyUrl);
    if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)) return result;
    let launcher = {};
    try { if (config.launcherConfigPath) launcher = JSON.parse(fs.readFileSync(config.launcherConfigPath, "utf8")); } catch { /* 没有启动器配置时只使用显式配置。 */ }
    const configured = getComfyRoot?.() || config.comfyDir || launcher.comfyDir;
    if (!configured) return result;
    const root = detectComfyLayout(configured)?.root;
    if (!root) return result;
    for (const type of ["output", "temp"]) result.push({ root: path.resolve(root, type), kind: `comfy-${type}` });
    return result;
  }

  function known(record) {
    if (!roots().some((item) => item.kind === record.kind && equalPath(item.root, record.root))) throw fail("输出根目录已改变或不受信任", "media_delete_root_changed", 409);
  }

  async function check(record) {
    known(record);
    const current = await inspect(record.path, record.root);
    if (current.identity !== record.identity || current.sha256 !== record.sha256) throw fail("文件身份或 SHA-256 已改变，请重新生成删除清单", "media_delete_changed", 409);
    return current;
  }

  function persist() {
    const payload = { version: 1, files: [...records.values()] };
    saving = saving.catch(() => {}).then(() => writeJsonAtomic(indexPath, payload));
    return saving;
  }

  async function load() {
    try {
      const data = JSON.parse(await fsp.readFile(indexPath, "utf8"));
      for (const record of data.files || []) {
        if (record?.path && record.root && HASH.test(record.sha256 || "") && record.identity) records.set(key(record.path), record);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async function registerGateway(target, buffer) {
    const root = roots().find((item) => item.kind === "gateway" && inside(item.root, target));
    if (!root) throw fail("网关产物不在受管目录", "media_delete_unsafe_path", 403);
    // 未知二进制产物仍可生成，但永远不进入可删除媒体清单。
    if (!MEDIA.has(path.extname(target).slice(1).toLowerCase())) return null;
    const record = { ...await inspect(target, root.root), kind: root.kind };
    if (record.sha256 !== hashBuffer(buffer)) throw fail("网关副本与生成内容不一致", "media_delete_hash_conflict", 409);
    records.set(key(target), record);
    await persist();
    return record;
  }

  function descriptorPath(file) {
    const type = file?.type || "output";
    if (!["output", "temp"].includes(type)) throw fail("不允许处理输入参考文件", "media_delete_unsafe_path", 403);
    const filename = file?.filename;
    if (typeof filename !== "string" || !filename || /[\\/]/.test(filename) || path.isAbsolute(filename)) throw fail("输出文件描述无效", "media_delete_unsafe_path", 403);
    const subfolder = file.subfolder || "";
    if (typeof subfolder !== "string" || /^[\\/]/.test(subfolder) || subfolder.split(/[\\/]/).some((part) => part === ".." || part === "." || /[:\x00]/.test(part))) throw fail("输出子目录无效", "media_delete_unsafe_path", 403);
    const root = roots().find((item) => item.kind === `comfy-${type}`);
    if (!root) return null;
    const target = path.resolve(root.root, ...subfolder.split(/[\\/]/), filename);
    validateMediaPath(target, root.root);
    return { path: target, ...root };
  }

  async function inspectDescriptor(file) {
    const located = descriptorPath(file);
    return located ? { ...await inspect(located.path, located.root), kind: located.kind } : null;
  }

  async function registerComfy({ file, buffer, promptId, requestId }) {
    try {
      const record = await inspectDescriptor(file);
      if (!record) return null;
      if (record.sha256 !== hashBuffer(buffer)) throw fail("ComfyUI 原文件与下载内容 SHA-256 不一致", "media_delete_hash_conflict", 409);
      Object.assign(record, { promptId, requestId });
      records.set(key(record.path), record);
      await persist();
      return record;
    } catch (error) {
      // 登记失败不能破坏生成；未登记原文件不会通过按文件名猜测补删。
      logger?.warn?.(`未登记 ComfyUI 产物：${error.message}`);
      return null;
    }
  }

  async function markDeleted(record) {
    records.set(key(record.path), { ...record, deleted: true });
    await persist();
  }

  return { load, roots, check, inspectDescriptor, registerGateway, registerComfy, markDeleted,
    entries: () => [...records.values()],
    isDeleted: (target) => Boolean(target && records.get(key(target))?.deleted),
    isPromptDeleted: (promptId) => Boolean(promptId && [...records.values()].some((record) => record.deleted && record.promptId === promptId)),
  };
}

export function windowsRecycleCommand(record) {
  const payload = Buffer.from(JSON.stringify({ path: record.path, sha256: record.sha256, bytes: record.bytes }), "utf8").toString("base64");
  const script = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName Microsoft.VisualBasic
$d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json
$p = [string]$d.path
if ($p.StartsWith('\\\\') -or ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($p))).DriveType -ne [IO.DriveType]::Fixed) { throw '仅支持本机固定磁盘回收' }
$c = $p
while ($c) {
  if (([IO.File]::GetAttributes($c) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw '媒体路径包含重解析点' }
  $c = [IO.Path]::GetDirectoryName($c)
}
if ((Get-Item -LiteralPath $p).Length -ne $d.bytes) { throw '媒体大小发生变化' }
$h = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()
if ($h -ne $d.sha256) { throw '媒体哈希发生变化' }
[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin, [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException)
if ([IO.File]::Exists($p)) { throw '文件未进入回收站' }`;
  return Buffer.from(script, "utf16le").toString("base64");
}

async function recycle(record) {
  if (process.platform !== "win32") throw fail("当前平台不支持安全回收，本次未删除文件", "media_delete_unsupported", 501);
  await execFileAsync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", windowsRecycleCommand(record)], { windowsHide: true, maxBuffer: 1024 * 1024 });
}

export function createMediaDeletion({ config, tasks, registry, comfy, isBusy = () => false, backup = (source, target) => fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL), trash = recycle, now = Date.now, ttlMs = 5 * 60 * 1000, checkSpace = async (dir, bytes) => {
  const space = await fsp.statfs(dir, { bigint: true });
  if (space.bavail * space.bsize < BigInt(bytes)) throw fail("备份磁盘空间不足，未开始回收", "media_delete_no_space", 507);
} } = {}) {
  const plans = new Map();
  let committing = false;
  const taskFiles = (task) => {
    const files = [...new Set([...(task.outputFiles || []), task.file].filter((value) => typeof value === "string" && value))];
    const results = Array.isArray(task.result?.data) ? task.result.data : Object.values(task.result || {});
    for (const url of [...results.map((item) => item?.url), task.url].filter(Boolean)) {
      try {
        const name = urlPath(url);
        if (!files.some((file) => path.basename(file) === name)) files.push(path.join(config.outputDir || path.join(config.dataDir, "outputs"), name));
      } catch { /* 历史结果里的外部 URL 不是本地受管文件。 */ }
    }
    return files;
  };
  const idle = () => {
    if (isBusy() || tasks.list().some((task) => ACTIVE.has(task.status) || tasks.get(task.id)?._run)) throw fail("任务正在生成，请完成后再删除素材；不会取消生成", "media_delete_active_task", 409);
  };
  const taskIndexIds = (target) => tasks.list().filter((task) => taskFiles(task).some((file) => equalPath(file, target))).map((task) => task.id);
  const gatewayRoots = () => registry.roots().filter((item) => item.kind === "gateway");
  function assertGatewayOrigin(value) {
    if (!value) return;
    const origin = originOf(value);
    if (!origin || origin !== value || (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname) && origin !== originOf(config.publicBaseUrl))) {
      throw fail("网关来源无效", "media_delete_url_forbidden", 403);
    }
  }

  function urlPath(value, gatewayOrigin) {
    if (typeof value !== "string" || !value) throw fail("媒体 URL 无效");
    let pathname = value;
    if (!value.startsWith("/files/")) {
      const url = new URL(value, "http://invalid.local");
      const allowed = new Set([config.publicBaseUrl, gatewayOrigin].map(originOf).filter(Boolean));
      if (!allowed.has(url.origin) || url.username || url.password) throw fail("只接受受信网关的 /files URL", "media_delete_url_forbidden", 403);
      // URL 解析会折叠 ..，所以仍检查原始路径。
      pathname = value.slice(value.indexOf("://") + 3).replace(/^[^/]+/, "");
    }
    const match = pathname.match(/^\/files\/([^/?#]+)(?:[?#].*)?$/);
    if (!match) throw fail("媒体 URL 路径无效", "media_delete_url_forbidden", 403);
    let name;
    try { name = decodeURIComponent(match[1]); } catch { throw fail("媒体 URL 编码无效"); }
    if (!name || /[\\/\x00]/.test(name) || name === "." || name === "..") throw fail("媒体 URL 存在目录穿越", "media_delete_url_forbidden", 403);
    return name;
  }

  async function plan({ items, owner, gatewayOrigin } = {}) {
    idle();
    assertGatewayOrigin(gatewayOrigin);
    if (!owner) throw fail("缺少删除会话", "unauthorized", 401);
    if (!Array.isArray(items) || !items.length || items.length > 500) throw fail("删除条目必须为 1 至 500 项");
    const warnings = new Set();
    const selected = new Map();
    const hashes = new Set();
    const requestedTasks = new Set();
    const taskIndex = tasks.list();
    const indexed = new Map();
    for (const task of taskIndex) for (const file of taskFiles(task)) {
      const existing = indexed.get(key(file)) || { path: file, taskIds: [] };
      existing.taskIds.push(task.id);
      indexed.set(key(file), existing);
    }
    const registered = registry.entries();
    const snapshots = new Map();
    async function gatewayFile(target, required = false) {
      if (snapshots.has(key(target))) return snapshots.get(key(target));
      const root = gatewayRoots().find((entry) => inside(entry.root, target));
      if (!root) {
        if (required) throw fail("任务文件不在受管输出根目录", "media_delete_unsafe_path", 403);
        return null;
      }
      try {
        const record = registered.find((entry) => equalPath(entry.path, target));
        const snapshot = record ? { ...record, ...await registry.check(record) } : { ...await inspect(target, root.root), kind: "gateway" };
        snapshots.set(key(target), snapshot);
        return snapshot;
      } catch (error) {
        if (error.code === "ENOENT") { warnings.add(`文件已不存在：${target}`); return null; }
        throw error;
      }
    }
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some((field) => !["sha256", "taskId", "outputIndex", "url"].includes(field))) throw fail("删除请求不接受文件路径或未知字段");
      if (item.sha256 !== undefined && (typeof item.sha256 !== "string" || !HASH.test(item.sha256))) throw fail("SHA-256 无效");
      if (item.outputIndex !== undefined && (!Number.isSafeInteger(item.outputIndex) || item.outputIndex < 0 || !item.taskId)) throw fail("产物索引无效");
      let target = null;
      if (item.taskId !== undefined) {
        if (typeof item.taskId !== "string") throw fail("任务 ID 无效");
        const task = tasks.get(item.taskId);
        if (!task) throw fail("找不到任务", "media_delete_task_missing", 404);
        requestedTasks.add(task.id);
        if (ACTIVE.has(task.status)) throw fail("活跃任务输出不能删除", "media_delete_active_task", 409);
        target = taskFiles(task)[item.outputIndex ?? 0];
        if (!target) throw fail("找不到任务产物", "media_delete_output_missing", 404);
      }
      if (item.url !== undefined) {
        const name = urlPath(item.url, gatewayOrigin);
        const matches = [...indexed.values(), ...registered.filter((entry) => entry.kind === "gateway")].filter((entry) => path.basename(entry.path) === name);
        const urls = [...new Set(matches.map((entry) => entry.path))];
        if (!urls.length) throw fail("URL 不是已登记或任务持久化产物", "media_delete_unregistered", 404);
        if (urls.length > 1 || (target && !equalPath(target, urls[0]))) throw fail("URL 与任务产物不一致", "media_delete_hash_conflict", 409);
        target = urls[0];
      }
      if (!target && !item.sha256) throw fail("请提供 SHA-256、任务产物或受信 URL");
      if (target) {
        const record = await gatewayFile(target, true);
        if (record) {
          if (item.sha256 && record.sha256 !== item.sha256.toLowerCase()) throw fail("请求哈希与产物不一致", "media_delete_hash_conflict", 409);
          hashes.add(record.sha256);
          selected.set(key(record.path), record);
        }
      }
      if (item.sha256) hashes.add(item.sha256.toLowerCase());
    }

    // 仅遍历任务索引中的精确文件，不枚举磁盘目录，更不按同名猜测原文件。
    for (const { path: target } of indexed.values()) {
      const registeredFile = registered.find((entry) => equalPath(entry.path, target));
      if (registeredFile && !hashes.has(registeredFile.sha256)) continue;
      const record = await gatewayFile(target);
      if (record && hashes.has(record.sha256)) selected.set(key(record.path), record);
    }
    for (const record of registered) {
      if (!hashes.has(record.sha256)) continue;
      try {
        await registry.check(record);
        selected.set(key(record.path), record);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        warnings.add(`已登记文件不存在：${record.path}`);
      }
    }
    const affected = taskIndex.filter((task) => requestedTasks.has(task.id) || taskFiles(task).some((file) => selected.has(key(file))));
    for (const task of affected) {
      const taskHashes = new Set(taskFiles(task).map((file) => snapshots.get(key(file))?.sha256).filter((hash) => hashes.has(hash)));
      const promptId = task.promptId || task.partialOutput?.promptId;
      if (taskHashes.size && [...taskHashes].every((hash) => [...selected.values()].some((entry) => entry.kind.startsWith("comfy-") && entry.promptId === promptId && entry.sha256 === hash))) continue;
      if (!promptId || !comfy?.history) {
        warnings.add(`任务 ${task.id} 缺少可确认的 ComfyUI 原始元数据，未猜测删除原文件`);
        continue;
      }
      try {
        const history = await comfy.history(promptId);
        if (!history?.status?.completed && history?.status?.status_str !== "success") {
          warnings.add(`任务 ${task.id} 的历史输出无法确认完成，保留原文件`);
          continue;
        }
        let matched = false;
        for (const file of collectOutputFiles(history, { includePreview: true })) {
          try {
            const record = await registry.inspectDescriptor(file);
            if (record && hashes.has(record.sha256)) {
              selected.set(key(record.path), { ...record, promptId });
              matched = true;
            }
          } catch (error) {
            warnings.add(`任务 ${task.id} 的旧原文件未通过安全校验，已保留：${error.message}`);
          }
        }
        if (!matched) warnings.add(`任务 ${task.id} 没有可确认且 SHA-256 相同的本机原文件，未猜测删除`);
      } catch (error) {
        warnings.add(`任务 ${task.id} 无法确认旧原文件，保留原文件：${error.message}`);
      }
    }
    for (const sha256 of hashes) {
      const matches = [...selected.values()].filter((entry) => entry.sha256 === sha256);
      if (!matches.length) warnings.add(`未找到此 SHA-256 的受管生成文件：${sha256}`);
      else if (!matches.some((entry) => entry.kind.startsWith("comfy-"))) warnings.add(`此媒体没有可准确确认的 ComfyUI 本机原文件，仅列出已确认副本：${sha256}`);
    }
    idle();
    for (const [token, stored] of plans) if (stored.expires <= now()) plans.delete(token);
    if (plans.size >= 100) throw fail("待确认删除清单过多，请稍后重试", "media_delete_plan_limit", 429);
    const token = crypto.randomBytes(32).toString("hex");
    const backupPath = path.join(config.dataDir, "media-delete-backups", token);
    const files = [...selected.values()];
    plans.set(token, { owner, expires: now() + ttlMs, files, backupPath });
    return { token, files: files.map(({ path: file, bytes }) => ({ path: file, bytes })), warnings: [...warnings], backupPath };
  }

  async function commit({ token, confirmed, owner } = {}) {
    const stored = typeof token === "string" && plans.get(token);
    if (!stored || stored.expires <= now()) { if (stored) plans.delete(token); throw fail("删除清单不存在、过期或已使用", "media_delete_token_invalid", 409); }
    if (stored.owner !== owner) throw fail("删除清单不属于当前请求会话", "media_delete_owner", 403);
    if (confirmed !== true) throw fail("必须明确确认删除", "media_delete_confirmation_required");
    if (committing) throw fail("另一个删除操作尚未结束", "media_delete_busy", 409);
    plans.delete(token);
    committing = true;
    const deleted = [];
    const { files, backupPath } = stored;
    try {
      idle();
      if (trash === recycle && process.platform !== "win32") throw fail("当前平台不支持安全回收，本次未删除文件", "media_delete_unsupported", 501);
      for (const record of files) await registry.check(record);
      if (!files.length) return { ok: true, backupPath, deleted };
      await noLinks(config.dataDir, true);
      await checkSpace(config.dataDir, files.reduce((sum, item) => sum + item.bytes, 0));
      const backupRoot = path.dirname(backupPath);
      try { await fsp.mkdir(backupRoot); } catch (error) { if (error.code !== "EEXIST") throw error; }
      await noLinks(backupRoot, true);
      await fsp.mkdir(backupPath);
      await noLinks(backupPath, true);
      const backups = [];
      // 所有备份均完成且校验成功后才允许开始回收；批量最多十个，串行失败即停。
      for (let offset = 0; offset < files.length; offset += 10) {
        for (const [index, record] of files.slice(offset, offset + 10).entries()) {
          idle();
          await registry.check(record);
          await noLinks(backupPath, true);
          await checkSpace(backupPath, record.bytes);
          const target = path.join(backupPath, `${offset + index}_${path.basename(record.path)}`);
          await backup(record.path, target);
          const copied = await inspect(target, backupPath);
          if (copied.sha256 !== record.sha256) throw fail("备份 SHA-256 校验失败，未开始回收", "media_delete_backup_failed", 500);
          await registry.check(record);
          backups.push(copied);
        }
      }
      await writeJsonAtomic(path.join(backupPath, "manifest.json"), { files: files.map((file, index) => ({ ...file, backup: backups[index].path })) });
      for (let offset = 0; offset < files.length; offset += 10) {
        for (const [index, record] of files.slice(offset, offset + 10).entries()) {
          idle();
          const saved = backups[offset + index];
          const verified = await inspect(saved.path, backupPath);
          if (verified.identity !== saved.identity || verified.sha256 !== record.sha256) throw fail("备份文件发生变化，停止回收", "media_delete_backup_failed", 409);
          await registry.check(record);
          // 先持久化墓碑，崩溃或回收失败也不得静默恢复已确认移除的结果。
          await registry.markDeleted(record);
          await tasks.markArtifactsDeleted([record.path], record.promptId ? [record.promptId] : [], taskIndexIds(record.path));
          await registry.check(record);
          idle();
          await trash(record);
          if (fs.existsSync(record.path)) throw fail("回收操作没有移走文件", "media_delete_trash_failed", 500);
          deleted.push(record.path);
        }
      }
      return { ok: true, backupPath, deleted };
    } catch (error) {
      throw fail(error.message, error.code || "media_delete_failed", error.status || 500, { backupPath, deleted });
    } finally {
      committing = false;
    }
  }

  return { plan, commit };
}
