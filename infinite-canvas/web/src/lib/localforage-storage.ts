import localforage from "localforage";
import type { PersistStorage, StateStorage, StorageValue } from "zustand/middleware";

localforage.config({
    name: "infinite-canvas",
    storeName: "app_state",
});

export const localForageStorage: StateStorage = {
    getItem: async (name) => {
        if (typeof window === "undefined") return null;
        try {
            return (await localforage.getItem<string>(name)) || null;
        } catch {
            return window.localStorage.getItem(name);
        }
    },
    setItem: async (name, value) => {
        if (typeof window === "undefined") return;
        try {
            await localforage.setItem(name, value);
        } catch {
            window.localStorage.setItem(name, value);
        }
    },
    removeItem: async (name) => {
        if (typeof window === "undefined") return;
        try {
            await localforage.removeItem(name);
        } catch {
            window.localStorage.removeItem(name);
        }
    },
};

type CoalescedStorageOptions<S> = {
    intervalMs?: number;
    serialize?: (value: StorageValue<S>) => string;
    equals?: (a: S, b: S) => boolean;
    onError?: (name: string, error: unknown) => void;
    onSaved?: (name: string) => void;
};

/** 先合并对象引用，再序列化；每个 key 最多一个在途写入和一个最新待写状态。 */
export function createCoalescedJSONStorage<S>(
    storage: StateStorage,
    options: CoalescedStorageOptions<S> = {},
): PersistStorage<S, void> & { flush: (name: string) => Promise<void>; isDirty: (name: string) => boolean } {
    type Entry = {
        latest: StorageValue<S> | null | undefined;
        revision: number;
        persistedRevision: number;
        inFlight?: Promise<void>;
        timer?: ReturnType<typeof setTimeout>;
        dueAt?: number;
        paused: boolean;
    };
    const entries = new Map<string, Entry>();
    const intervalMs = options.intervalMs ?? 350;
    const serialize = options.serialize ?? JSON.stringify;
    const equals = options.equals ?? Object.is;
    const entryFor = (name: string) => {
        let entry = entries.get(name);
        if (!entry) {
            entry = { latest: undefined, revision: 0, persistedRevision: 0, paused: false };
            entries.set(name, entry);
        }
        return entry;
    };
    const clearTimer = (entry: Entry) => {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        entry.timer = undefined;
    };
    const schedule = (name: string, entry: Entry) => {
        if (entry.paused || entry.inFlight || entry.timer !== undefined || entry.persistedRevision === entry.revision) return;
        entry.timer = setTimeout(() => {
            entry.timer = undefined;
            // 后台失败由 onError 报告；保留 dirty，等待下一次显式 flush，不自动重试。
            void writeLatest(name, entry).catch(() => {});
        }, Math.max(0, (entry.dueAt ?? Date.now()) - Date.now()));
    };
    const writeLatest = (name: string, entry: Entry): Promise<void> => {
        if (entry.inFlight) return entry.inFlight;
        clearTimer(entry);
        const revision = entry.revision;
        const value = entry.latest;
        entry.dueAt = undefined;
        entry.inFlight = Promise.resolve().then(async () => {
            if (value === null) await storage.removeItem(name);
            else if (value !== undefined) await storage.setItem(name, serialize(value));
            entry.persistedRevision = revision;
            // 旧写入完成时若仍有更新待保存，不能清除最新状态的错误提示。
            if (entry.persistedRevision === entry.revision) {
                try { options.onSaved?.(name); } catch { /* 通知异常不能反转已经成功的磁盘写入。 */ }
            }
        }).catch((error: unknown) => {
            entry.paused = true;
            clearTimer(entry);
            try { options.onError?.(name, error); } catch { /* 通知异常不能掩盖原始写入失败。 */ }
            throw error;
        }).finally(() => {
            entry.inFlight = undefined;
            schedule(name, entry);
        });
        return entry.inFlight;
    };
    const flush = async (name: string) => {
        const entry = entryFor(name);
        const targetRevision = entry.revision;
        clearTimer(entry);
        entry.paused = false;
        // 只等待调用时的版本或更新版本，不被后续持续流式更新无限延长。
        while (entry.persistedRevision < targetRevision) await writeLatest(name, entry);
    };
    return {
        getItem: async (name) => {
            const entry = entryFor(name);
            if (entry.persistedRevision < entry.revision) return entry.latest ?? null;
            const revision = entry.revision;
            const raw = await storage.getItem(name);
            // 异步读取期间可能已经收到更新或删除，旧磁盘快照不能覆盖它们。
            if (entry.revision !== revision) return entry.latest ?? null;
            const value = raw === null ? null : JSON.parse(raw) as StorageValue<S>;
            entry.latest = value;
            return value;
        },
        setItem: (name, value) => {
            const entry = entryFor(name);
            if (entry.latest && entry.latest.version === value.version && equals(entry.latest.state, value.state)) return;
            entry.latest = value;
            entry.revision++;
            // 首个 dirty 确定截止时间，后续增量只换引用，不推迟计时，也不创建 Promise。
            entry.dueAt ??= Date.now() + intervalMs;
            schedule(name, entry);
        },
        removeItem: (name) => {
            const entry = entryFor(name);
            entry.latest = null;
            entry.revision++;
            entry.dueAt = Date.now();
            clearTimer(entry);
            // 删除排在当前写入之后；墓碑使旧 pending 和迟到读取都不能复活历史。
            schedule(name, entry);
        },
        flush,
        isDirty: (name) => {
            const entry = entryFor(name);
            return entry.persistedRevision < entry.revision;
        },
    };
}
