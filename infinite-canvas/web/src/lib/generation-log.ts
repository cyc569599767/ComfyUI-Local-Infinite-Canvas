import { invalidateDeletedMedia, subscribeMediaDeletion } from "@/services/media-deletion-state";

export type GenerationStatus = "pending" | "queued" | "running" | "success" | "failed" | "cancelled" | "interrupted";
export type GenerationLogBase = { id: string; createdAt: number; status: GenerationStatus; error?: string };

export function generationIsActive(log: Pick<GenerationLogBase, "status">) {
    return log.status === "pending" || log.status === "queued" || log.status === "running";
}

export function generationStatusKey(status: GenerationStatus) {
    return `workbench.${status === "pending" ? "queued" : status === "running" ? "generating" : status}`;
}

export function recoverGenerationStatus(log: GenerationLogBase, resumable: boolean, active: boolean): GenerationStatus {
    return generationIsActive(log) && !resumable && !active ? "interrupted" : log.status;
}

export type GenerationLogStorage<T> = {
    read: () => Promise<T[]>;
    write: (log: T) => Promise<unknown>;
    remove: (id: string) => Promise<unknown>;
};

/** 页面只订阅快照；写入与执行锁不随组件卸载消失。 */
export function createGenerationLogController<T extends GenerationLogBase>(storage: GenerationLogStorage<T>) {
    let snapshot = { logs: [] as T[], ready: false, error: "" };
    let loading: Promise<void> | undefined;
    let writes: Promise<unknown> = Promise.resolve();
    const listeners = new Set<() => void>();
    const runs = new Map<string, Promise<void>>();
    const publish = (patch: Partial<typeof snapshot>) => {
        snapshot = { ...snapshot, ...patch };
        listeners.forEach((listener) => listener());
    };
    const enqueue = (work: () => Promise<unknown>) => {
        const write = writes.then(work).then(() => { if (snapshot.error) publish({ error: "" }); }, (error) => {
            publish({ error: error instanceof Error ? error.message : String(error) });
            throw error;
        });
        writes = write.catch(() => undefined);
        return write;
    };
    const controller = {
        subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        getSnapshot: () => snapshot,
        get: (id: string) => snapshot.logs.find((log) => log.id === id),
        isRunning: (id: string) => runs.has(id),
        load() {
            if (snapshot.ready) return Promise.resolve();
            if (loading) return loading;
            loading = storage.read().then((logs) => {
                const merged = new Map(logs.map((log) => [log.id, log]));
                snapshot.logs.forEach((log) => merged.set(log.id, log));
                publish({ ready: true, error: "", logs: [...merged.values()].sort((a, b) => b.createdAt - a.createdAt) });
            }).catch((error) => {
                publish({ error: error instanceof Error ? error.message : String(error) });
                throw error;
            }).finally(() => { loading = undefined; });
            return loading;
        },
        save(log: T) {
            publish({ logs: [log, ...snapshot.logs.filter((item) => item.id !== log.id)].sort((a, b) => b.createdAt - a.createdAt) });
            return enqueue(() => storage.write(log));
        },
        update(id: string, patch: Partial<T>) {
            const log = controller.get(id);
            if (!log) return Promise.resolve();
            return controller.save({ ...log, ...patch, id: log.id, createdAt: log.createdAt });
        },
        async remove(ids: string[]) {
            const removable = new Set(ids.filter((id) => {
                const log = controller.get(id);
                return log && !generationIsActive(log) && !runs.has(id);
            }));
            await enqueue(() => Promise.all([...removable].map(storage.remove)));
            publish({ logs: snapshot.logs.filter((log) => !removable.has(log.id)) });
        },
        run(id: string, work: () => Promise<void>) {
            const existing = runs.get(id);
            if (existing) return existing;
            // 先登记 Promise 再同步执行，既防重挂载轮询，也让占位在提交当下可见。
            let resolve!: () => void;
            let reject!: (error: unknown) => void;
            const pending = new Promise<void>((yes, no) => { resolve = yes; reject = no; }).finally(() => {
                runs.delete(id);
                // 终态写入先于执行锁释放；通知订阅者重新计算按钮状态，避免完成后仍被锁住。
                publish({});
            });
            runs.set(id, pending);
            try { work().then(resolve, reject); } catch (error) { reject(error); }
            return pending;
        },
    };
    subscribeMediaDeletion(keys => {
        const deleted = new Set(keys);
        for (const log of snapshot.logs) {
            const next = invalidateDeletedMedia(log, deleted);
            if (JSON.stringify(next) !== JSON.stringify(log)) void controller.save(next).catch(() => undefined);
        }
    });
    return controller;
}
