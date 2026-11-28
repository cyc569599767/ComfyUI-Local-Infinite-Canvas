import localforage from "localforage";
import { LOCAL_GATEWAY_ORIGIN, LOCAL_ONLY } from "@/constant/app-mode";
import { useConfigStore } from "@/stores/use-config-store";
import { deleteStoredImages, getImageBlob } from "./image-storage";
import { deleteStoredMedia, getMediaBlob } from "./file-storage";
import { publishMediaDeletion } from "./media-deletion-state";

export type MediaDeleteTarget = { kind: "image" | "video" | "audio"; storageKey?: string; url?: string; label?: string; taskId?: string; outputIndex?: number };
type RemotePlan = { token: string; files: { path: string; bytes: number }[]; warnings: string[]; backupPath?: string };
export type MediaDeletionPlan = { gatewayOrigin?: string; targets: MediaDeleteTarget[]; localFiles: { key: string; kind: MediaDeleteTarget["kind"]; bytes: number; label: string; sha256: string }[]; remote?: RemotePlan; warnings: string[]; backupKey: string; remoteDone?: boolean; completed?: boolean; localDone?: string[] };
const backups = localforage.createInstance({ name: "infinite-canvas", storeName: "media_delete_backups" });
const blobFor = (item: MediaDeleteTarget) => !item.storageKey ? Promise.resolve(null) : item.kind === "image" ? getImageBlob(item.storageKey) : getMediaBlob(item.storageKey);
export async function mediaSha256(blob: Blob) {
    const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("");
}
export function uniqueMediaTargets(targets: MediaDeleteTarget[]) {
    const items = new Map<string, MediaDeleteTarget>();
    for (const target of targets) {
        const key = target.storageKey || (target.taskId ? `${target.taskId}:${target.outputIndex ?? "all"}` : target.url);
        if (!key) continue;
        const previous = items.get(key);
        items.set(key, { ...target, ...previous, taskId: previous?.taskId || target.taskId, outputIndex: previous?.outputIndex ?? target.outputIndex });
    }
    return [...items.values()];
}
function mediaDeletionOrigin(baseUrl?: string) {
    if (baseUrl === undefined) return LOCAL_GATEWAY_ORIGIN;
    try {
        const url = new URL(baseUrl);
        if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash || !["/", "/v1", "/v1/"].includes(url.pathname)) throw new Error();
        return url.origin;
    } catch { throw new Error("删除任务的原网关地址无效；只允许已保存的本机网关，不会改查当前网关。"); }
}
async function request(path: string, body: unknown, origin = LOCAL_GATEWAY_ORIGIN) {
    const channel = useConfigStore.getState().config.channels.find(channel => { try { return new URL(channel.baseUrl).origin === origin; } catch { return false; } });
    const response = await fetch(`${origin}/api/media/${path}`, { method: "POST", redirect: "error", headers: { "Content-Type": "application/json", ...(channel?.apiKey ? { "x-gateway-token": channel.apiKey } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(10 * 60_000) });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        const detail = data?.error?.details || data?.details;
        const suffix = detail?.backupPath ? ` 已保留备份：${detail.backupPath}；已回收 ${detail.deleted?.length || 0} 个文件。` : "";
        throw new Error((data?.error?.message || (typeof data?.error === "string" ? data.error : "") || `文件删除服务不可用（${response.status}）；请升级并重启网关后重试。未删除目录记录。`) + suffix);
    }
    return data;
}
export async function prepareMediaDeletion(input: MediaDeleteTarget[], gatewayBaseUrl?: string): Promise<MediaDeletionPlan> {
    const gatewayOrigin = mediaDeletionOrigin(gatewayBaseUrl);
    const targets = uniqueMediaTargets(input);
    // 清单和确认必须绑定同一来源；切换当前配置不能把旧 token 发给别的网关。
    const plan: MediaDeletionPlan = { gatewayOrigin, targets, localFiles: [], warnings: [], backupKey: `deletion:${crypto.randomUUID()}` };
    const items: { sha256?: string; taskId?: string; outputIndex?: number; url?: string }[] = [];
    for (const target of targets) {
        const blob = await blobFor(target);
        const sha256 = blob ? await mediaSha256(blob) : undefined;
        if (blob && target.storageKey) plan.localFiles.push({ key: target.storageKey, kind: target.kind, bytes: blob.size, label: target.label || target.storageKey, sha256: sha256! });
        else if (target.storageKey) plan.warnings.push(`本地副本已不存在：${target.label || target.storageKey}`);
        const localUrl = (() => { try { const url = new URL(target.url || "", gatewayOrigin); return url.origin === gatewayOrigin && /^\/files\/[^/]+$/.test(url.pathname) ? url.href : undefined; } catch { return undefined; } })();
        if (sha256 || target.taskId || localUrl) items.push({ sha256, taskId: target.taskId, outputIndex: target.taskId ? target.outputIndex : undefined, url: localUrl });
    }
    if (LOCAL_ONLY && items.length) {
        const remote = await request("delete-plan", { items }, gatewayOrigin);
        if (!remote || typeof remote.token !== "string" || !Array.isArray(remote.files)) throw new Error("网关删除清单格式无效，未删除文件。");
        plan.remote = { ...remote, warnings: remote.warnings || [] };
        plan.warnings.push(...plan.remote!.warnings);
    } else if (!LOCAL_ONLY) plan.warnings.push("当前为浏览器/云端模式，只清理本机缓存，不删除远端服务器文件。");
    if (targets.some(t => !t.storageKey && !t.taskId && !t.url?.startsWith(LOCAL_GATEWAY_ORIGIN))) plan.warnings.push("部分素材仅有内联内容或外部地址，无法定位原文件，只移除相应记录。");
    return plan;
}
export async function executeMediaDeletion(plan: MediaDeletionPlan) {
    if (plan.completed) return;
    // Complete and verify all browser backups before changing any file or catalog.
    for (const file of plan.localFiles) {
        if (plan.localDone?.includes(file.key)) continue;
        const target = plan.targets.find(target => target.storageKey === file.key)!;
        const blob = await blobFor(target);
        if (!blob || await mediaSha256(blob) !== file.sha256) throw new Error(`素材在确认后发生变化：${file.label}。请重新检查清单。`);
        await backups.setItem(`${plan.backupKey}:${file.key}`, blob);
        const copied = await backups.getItem<Blob>(`${plan.backupKey}:${file.key}`);
        if (!copied || await mediaSha256(copied) !== file.sha256) throw new Error(`本地备份校验失败：${file.label}；未删除文件。`);
    }
    if (plan.remote && !plan.remoteDone) {
        const result = await request("delete-commit", { token: plan.remote.token, confirmed: true }, plan.gatewayOrigin);
        if (!result?.ok) throw new Error("网关未确认文件删除完成，已保留目录记录。");
        plan.remoteDone = true;
        if (result.backupPath) plan.remote.backupPath = result.backupPath;
    }
    const keys = [...new Set(plan.targets.flatMap(target => target.storageKey ? [target.storageKey] : []))];
    for (let index = 0; index < keys.length; index += 10) {
        for (const key of keys.slice(index, index + 10)) {
            if (plan.localDone?.includes(key)) continue;
            const item = plan.targets.find(target => target.storageKey === key)!;
            if (item.kind === "image") await deleteStoredImages([key], { explicit: true });
            else await deleteStoredMedia([key], { explicit: true });
            if (await blobFor(item)) throw new Error(`本地文件仍存在：${key}。已停止后续删除。`);
            (plan.localDone ||= []).push(key);
            publishMediaDeletion([key]);
        }
    }
    plan.completed = true;
}
