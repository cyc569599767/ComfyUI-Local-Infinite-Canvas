import localforage from "localforage";
import { nanoid } from "nanoid";

import { withLocalProxy } from "@/stores/use-config-store";
import { isMediaDeleted, markMediaDeleted } from "./media-deletion-state";

export type UploadedFile = { url: string; storageKey: string; bytes: number; mimeType: string; width?: number; height?: number; durationMs?: number };

const store = localforage.createInstance({ name: "infinite-canvas", storeName: "media_files" });
const digitalHumanLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "digital_human_generation_logs" });
const videoLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "video_generation_logs" });
const lipSyncLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "lip_sync_generation_logs" });
const lipSyncDraftStore = localforage.createInstance({ name: "infinite-canvas", storeName: "lip_sync_drafts" });
const voiceStudioLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "voice_studio_generation_logs" });
const voiceStudioDraftStore = localforage.createInstance({ name: "infinite-canvas", storeName: "voice_studio_drafts" });
const songStudioLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "song_studio_generation_logs" });
const songStudioDraftStore = localforage.createInstance({ name: "infinite-canvas", storeName: "song_studio_drafts" });
const objectUrls = new Map<string, string>();

export async function uploadMediaFile(input: string | Blob, prefix = "file"): Promise<UploadedFile> {
    const blob = typeof input === "string" ? await (await fetch(withLocalProxy(input))).blob() : input;
    const storageKey = `${prefix}:${nanoid()}`;
    await store.setItem(storageKey, blob);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    const meta = blob.type.startsWith("video/") ? await readVideoMeta(url) : blob.type.startsWith("audio/") ? await readAudioMeta(url) : {};
    return { url, storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta };
}

export async function resolveMediaUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    if (await isMediaDeleted(storageKey)) return "";
    const cached = objectUrls.get(storageKey);
    if (cached) return cached;
    const blob = await store.getItem<Blob>(storageKey);
    if (await isMediaDeleted(storageKey)) return "";
    if (!blob) return fallback;
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function getMediaBlob(storageKey: string) {
    return store.getItem<Blob>(storageKey);
}

export async function setMediaBlob(storageKey: string, blob: Blob) {
    await store.setItem(storageKey, blob);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function deleteStoredMedia(keys: Iterable<string>, options?: { explicit?: boolean }) {
    for (const key of new Set(keys)) {
        if (options?.explicit) await markMediaDeleted(key);
        await store.removeItem(key);
        const url = objectUrls.get(key);
        if (url) URL.revokeObjectURL(url);
        objectUrls.delete(key);
    }
}

type CleanupUsedData = unknown | (() => unknown);

function currentCleanupData(usedData: CleanupUsedData) {
    return typeof usedData === "function" ? (usedData as () => unknown)() : usedData;
}

async function usedMediaKeys(usedData: CleanupUsedData) {
    const keys = collectMediaStorageKeys(currentCleanupData(usedData));
    // 自动入资产与生成记录共用媒体，删除资产不能破坏仍在历史记录中的视频。
    await digitalHumanLogStore.iterate<{ results?: Array<{ task?: { id: string } }> }, void>((log) => {
        collectMediaStorageKeys(log, keys);
        for (const item of log.results || []) if (item.task) keys.add(`video:${item.task.id}`);
    });
    await videoLogStore.iterate((log) => { collectMediaStorageKeys(log, keys); });
    await lipSyncLogStore.iterate<{ outputStorageKey?: string }, void>((log) => {
        collectMediaStorageKeys(log, keys);
        // 视频已落盘而日志尚未写回时，预分配输出键仍保护正在归档的文件。
        if (log.outputStorageKey) keys.add(log.outputStorageKey);
    });
    await lipSyncDraftStore.iterate((draft) => { collectMediaStorageKeys(draft, keys); });
    await voiceStudioLogStore.iterate<{ outputStorageKey?: string }, void>((log) => {
        collectMediaStorageKeys(log, keys);
        // 输出可能已落盘但尚未写回日志，预分配 key 也必须受 GC 保护。
        if (log.outputStorageKey) keys.add(log.outputStorageKey);
    });
    await voiceStudioDraftStore.iterate((draft) => { collectMediaStorageKeys(draft, keys); });
    await songStudioLogStore.iterate<{ outputStorageKey?: string }, void>((log) => {
        collectMediaStorageKeys(log, keys);
        // 歌曲产物写入与日志回写之间仍保护预分配键。
        if (log.outputStorageKey) keys.add(log.outputStorageKey);
    });
    await songStudioDraftStore.iterate((draft) => { collectMediaStorageKeys(draft, keys); });
    return keys;
}

export async function cleanupUnusedMedia(usedData: CleanupUsedData) {
    const usedKeys = await usedMediaKeys(usedData);
    const unused: string[] = [];
    await store.iterate((_value, key) => {
        if (!usedKeys.has(key)) unused.push(key);
    });
    // Recheck live references immediately before deletion so late additions survive GC.
    const latestUsedKeys = await usedMediaKeys(usedData);
    await deleteStoredMedia(unused.filter((key) => !latestUsedKeys.has(key)));
}

export function collectMediaStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.includes(":")) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectMediaStorageKeys(child, keys)) : collectMediaStorageKeys(item, keys)));
    return keys;
}

function readVideoMeta(url: string) {
    return new Promise<{ width: number; height: number; durationMs?: number }>((resolve) => {
        const video = document.createElement("video");
        const done = () => resolve({ width: video.videoWidth || 1280, height: video.videoHeight || 720, durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined });
        video.onloadedmetadata = done;
        video.onerror = done;
        video.src = url;
    });
}

export function readAudioMeta(url: string) {
    return new Promise<{ durationMs?: number }>((resolve) => {
        const audio = document.createElement("audio");
        let settled = false;
        const done = (loaded: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const durationMs = loaded && Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration * 1000) : undefined;
            audio.onloadedmetadata = null;
            audio.onerror = null;
            audio.pause();
            audio.removeAttribute("src");
            audio.load();
            resolve({ durationMs });
        };
        const timer = setTimeout(() => done(false), 10_000);
        audio.preload = "metadata";
        audio.onloadedmetadata = () => done(true);
        audio.onerror = () => done(false);
        audio.src = url;
    });
}
