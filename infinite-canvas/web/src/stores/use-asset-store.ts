import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import { localForageStorage } from "@/lib/localforage-storage";
import { cleanupUnusedImages, ensureImagePreview, previewUrlFor, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { cleanupUnusedMedia, resolveMediaUrl } from "@/services/file-storage";
import { canvasAssetKey } from "@/lib/canvas/canvas-assets";
import { invalidateDeletedMedia, subscribeMediaDeletion } from "@/services/media-deletion-state";

export type AssetKind = "text" | "image" | "video" | "audio";
export type TextAsset = AssetBase<"text"> & { data: { content: string } };
export type ImageAsset = AssetBase<"image"> & { data: { dataUrl: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type VideoAsset = AssetBase<"video"> & { data: { url: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string; durationMs?: number } };
// 音频没有宽高，单独给出时长，便于资产卡片展示。
export type AudioAsset = AssetBase<"audio"> & { data: { url: string; storageKey?: string; bytes: number; mimeType: string; durationMs?: number } };
export type Asset = TextAsset | ImageAsset | VideoAsset | AudioAsset;
export type AssetInput = Asset extends infer T ? T extends Asset ? Omit<T, "id" | "createdAt" | "updatedAt"> : never : never;

type AssetBase<T extends AssetKind> = {
    id: string;
    kind: T;
    title: string;
    coverUrl: string;
    tags: string[];
    source?: string;
    note?: string;
    createdAt: string;
    updatedAt: string;
    metadata?: Record<string, unknown>;
};

type AssetStore = {
    hydrated: boolean;
    assets: Asset[];
    canvasAutoSavedKeys: string[];
    addAsset: (asset: Omit<Asset, "id" | "createdAt" | "updatedAt">) => string;
    saveCanvasAssets: (assets: AssetInput[], options?: { automatic?: boolean }) => string[];
    updateAsset: (id: string, patch: Partial<Omit<Asset, "id" | "createdAt">>) => void;
    removeAsset: (id: string) => Promise<void>;
    replaceAssets: (assets: Asset[]) => void;
    cleanupImages: (extra?: unknown) => Promise<void>;
};

// 卡片用缩略图渲染，自定义封面（远程地址或单独上传的封面）保持原样。
export function assetCoverUrl(asset: Asset) {
    const own = asset.kind === "image" ? asset.data.dataUrl : "";
    const cover = asset.coverUrl || own;
    return asset.kind === "image" && cover === own ? previewUrlFor(asset.data.storageKey) || cover : cover;
}

const ASSET_STORE_KEY = "infinite-canvas:asset_store";
let assetWriteQueue: Promise<unknown> = Promise.resolve();
let assetWriteError: unknown;

/** 等待最新目录写入，并把持久化失败传给保存和删除入口。 */
export async function flushAssetPersistence() {
    await assetWriteQueue;
    if (assetWriteError) throw assetWriteError;
}

const assetStorage: PersistStorage<AssetStore> = {
    getItem: async (name) => {
        const value = await localForageStorage.getItem(name);
        if (!value) return null;
        const parsed = JSON.parse(value) as StorageValue<AssetStore>;
        parsed.state.assets = await Promise.all(
            parsed.state.assets.map(async (asset) => {
                if (asset.kind === "video" && asset.data.storageKey) return { ...asset, data: { ...asset.data, url: await resolveMediaUrl(asset.data.storageKey, asset.data.url) } };
                if (asset.kind === "audio" && asset.data.storageKey) return { ...asset, data: { ...asset.data, url: await resolveMediaUrl(asset.data.storageKey, asset.data.url) } };
                if (asset.kind !== "image") return asset;
                if (asset.data.storageKey) {
                    void ensureImagePreview(asset.data.storageKey);
                    return {
                        ...asset,
                        coverUrl: asset.coverUrl.startsWith("blob:") ? await resolveImageUrl(asset.data.storageKey, asset.coverUrl) : asset.coverUrl,
                        data: { ...asset.data, dataUrl: await resolveImageUrl(asset.data.storageKey, asset.data.dataUrl) },
                    };
                }
                if (!asset.data.dataUrl.startsWith("data:image/")) return asset;
                const image = await uploadImage(asset.data.dataUrl);
                return { ...asset, coverUrl: asset.coverUrl.startsWith("data:image/") ? image.url : asset.coverUrl, data: { ...asset.data, dataUrl: image.url, storageKey: image.storageKey, bytes: image.bytes, mimeType: image.mimeType } };
            }),
        );
        return parsed;
    },
    setItem: (name, value) => {
        const write = assetWriteQueue.then(() => localForageStorage.setItem(name, JSON.stringify(value)));
        assetWriteQueue = write.then(() => { assetWriteError = undefined; }, error => { assetWriteError = error; });
        return assetWriteQueue;
    },
    removeItem: (name) => localForageStorage.removeItem(name),
};

export const useAssetStore = create<AssetStore>()(
    persist(
        (set, get) => ({
            hydrated: false,
            assets: [],
            canvasAutoSavedKeys: [],
            saveCanvasAssets: (inputs, options) => {
                const state = get();
                if (options?.automatic && !state.hydrated) return [];
                const saved = new Set(state.canvasAutoSavedKeys);
                const byKey = new Map(state.assets.map(asset => [canvasAssetKey(asset), asset]));
                const added: Asset[] = [];
                const refreshed = new Map<string, Asset>();
                const ids: string[] = [];
                for (const input of inputs) {
                    const key = canvasAssetKey(input);
                    if (!key) continue;
                    const existing = byKey.get(key);
                    if (existing) {
                        ids.push(existing.id);
                        // 画布可能尚未恢复 blob URL，不能覆盖资产已恢复的地址；仅补齐同一产物的元数据。
                        const sameOutput = existing.metadata?.projectId === input.metadata?.projectId && existing.metadata?.nodeId === input.metadata?.nodeId && existing.metadata?.outputId === input.metadata?.outputId;
                        const data = existing.kind === "image" && input.kind === "image"
                            ? { ...input.data, dataUrl: existing.data.dataUrl }
                            : (existing.kind === "video" || existing.kind === "audio") && (input.kind === "video" || input.kind === "audio")
                              ? { ...input.data, url: existing.data.url }
                              : input.data;
                        const asset = { ...existing, data, metadata: sameOutput ? { ...existing.metadata, ...input.metadata } : existing.metadata } as Asset;
                        if (JSON.stringify(asset) !== JSON.stringify(existing)) {
                            refreshed.set(existing.id, asset);
                            byKey.set(key, asset);
                        }
                        if (options?.automatic) saved.add(key);
                        continue;
                    }
                    // 删除后的自动产物不因移动节点、刷新或切换画布重新出现；手动加入仍可恢复。
                    if (options?.automatic && saved.has(key)) continue;
                    const now = new Date().toISOString();
                    const asset = { ...input, id: nanoid(), createdAt: now, updatedAt: now } as Asset;
                    added.push(asset);
                    byKey.set(key, asset);
                    ids.push(asset.id);
                    if (options?.automatic) saved.add(key);
                }
                if (added.length || refreshed.size || saved.size !== state.canvasAutoSavedKeys.length) {
                    const assets = added.length ? [...added.reverse(), ...state.assets] : state.assets;
                    set({ assets: refreshed.size ? assets.map(asset => refreshed.get(asset.id) || asset) : assets, canvasAutoSavedKeys: [...saved] });
                    // 未打开的旧画布仍可能保存上一会话的 blob URL，新入库时也要恢复媒体地址。
                    for (const asset of added) {
                        if (asset.kind === "text" || !asset.data.storageKey) continue;
                        const previousUrl = asset.kind === "image" ? asset.data.dataUrl : asset.data.url;
                        const resolved = asset.kind === "image" ? resolveImageUrl(asset.data.storageKey, previousUrl) : resolveMediaUrl(asset.data.storageKey, previousUrl);
                        void resolved.then(url => {
                            if (url === previousUrl) return;
                            const current = get().assets.find(item => item.id === asset.id);
                            if (!current || current.kind === "text" || current.data.storageKey !== asset.data.storageKey) return;
                            if (current.kind === "image") get().updateAsset(current.id, { data: { ...current.data, dataUrl: url }, coverUrl: current.coverUrl === previousUrl ? url : current.coverUrl });
                            else get().updateAsset(current.id, { data: { ...current.data, url } });
                        }).catch(() => undefined);
                    }
                }
                return ids;
            },
            addAsset: (asset) => {
                const now = new Date().toISOString();
                const id = nanoid();
                set((state) => ({ assets: [{ ...asset, id, createdAt: now, updatedAt: now } as Asset, ...state.assets] }));
                return id;
            },
            updateAsset: (id, patch) =>
                set((state) => ({
                    assets: state.assets.map((asset) => (asset.id === id ? ({ ...asset, ...patch, updatedAt: new Date().toISOString() } as Asset) : asset)),
                })),
            removeAsset: async (id) => {
                const previous = get().assets;
                const removed = previous.find((asset) => asset.id === id);
                if (!removed) return;
                const previousKeys = get().canvasAutoSavedKeys;
                const key = canvasAssetKey(removed);
                const assets = previous.filter((asset) => asset.id !== id);
                set({ assets, canvasAutoSavedKeys: key ? [...new Set([...previousKeys, key])] : previousKeys });
                try {
                    await flushAssetPersistence();
                } catch (error) {
                    set({ assets: previous, canvasAutoSavedKeys: previousKeys });
                    await flushAssetPersistence().catch(() => undefined);
                    throw error;
                }
                // 这里只移除目录引用：画布侧栏也调用它，不能触发全库文件GC。
                // 非画布页面先通过明确文件清单确认删除，再调用这里清除目录。
            },
            replaceAssets: (assets) => set({ assets }),
            cleanupImages: async (extra) => {
                const { useCanvasStore } = await import("@/stores/canvas/use-canvas-store");
                const { useHomeGenerationStore } = await import("@/stores/use-home-generation-store");
                // Do not collect media referenced by a persisted chat, including before hydration.
                if (!useHomeGenerationStore.getState().hydrated) await useHomeGenerationStore.persist.rehydrate();
                if (!useHomeGenerationStore.getState().hydrated) return;
                const usedData = () => ({ assets: get().assets, projects: useCanvasStore.getState().projects, homeMessages: useHomeGenerationStore.getState().messages, homeDraft: useHomeGenerationStore.getState().draft, homeConversations: useHomeGenerationStore.getState().conversations, extra });
                await cleanupUnusedImages(usedData);
                await cleanupUnusedMedia(usedData);
            },
        }),
        {
            name: ASSET_STORE_KEY,
            storage: assetStorage,
            partialize: (state) => ({ assets: state.assets, canvasAutoSavedKeys: state.canvasAutoSavedKeys }) as StorageValue<AssetStore>["state"],
            onRehydrateStorage: () => (_state, error) => {
                if (!error) useAssetStore.setState({ hydrated: true });
            },
        },
    ),
);

subscribeMediaDeletion((keys) => {
    const set = new Set(keys);
    useAssetStore.setState(state => ({ assets: state.assets.map(asset => {
        if (asset.kind === "text" || !asset.data.storageKey || !set.has(asset.data.storageKey)) return asset;
        return { ...invalidateDeletedMedia(asset, set), coverUrl: "", metadata: { ...asset.metadata, artifactDeleted: true } };
    }) }));
});
