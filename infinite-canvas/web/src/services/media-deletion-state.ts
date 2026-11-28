import localforage from "localforage";

const store = localforage.createInstance({ name: "infinite-canvas", storeName: "media_deletions" });
const known = new Set<string>();
const listeners = new Set<(keys: string[]) => void>();
export async function isMediaDeleted(key?: string) {
    if (!key) return false;
    if (known.has(key)) return true;
    if (await store.getItem(key)) { known.add(key); return true; }
    return false;
}
export async function markMediaDeleted(key: string) {
    await store.setItem(key, { deletedAt: new Date().toISOString() });
    known.add(key);
}
export function publishMediaDeletion(keys: string[]) {
    listeners.forEach(listener => listener(keys));
}
export function subscribeMediaDeletion(listener: (keys: string[]) => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
/** Keep history and canvas structure, but never silently fetch explicitly deleted media again. */
export function invalidateDeletedMedia<T>(value: T, keys: ReadonlySet<string>): T {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(item => invalidateDeletedMedia(item, keys)) as T;
    const source = value as Record<string, unknown>;
    const result = Object.fromEntries(Object.entries(source).map(([key, item]) => [key, invalidateDeletedMedia(item, keys)]));
    if (typeof source.storageKey === "string" && keys.has(source.storageKey)) {
        for (const field of ["url", "dataUrl", "content", "previewUrl", "coverUrl"]) if (field in source) result[field] = "";
        result.artifactDeleted = true;
    }
    return result as T;
}
