import { afterEach, expect, spyOn, test } from "bun:test";
import type { StateStorage, StorageValue } from "zustand/middleware";
import { createCoalescedJSONStorage, localForageStorage } from "../src/lib/localforage-storage";
import { CreationStorageError, CREATION_AGENT_STORAGE_ERROR_EVENT, flushCreationAgentStore, useCreationAgentStore as creation } from "../src/stores/use-creation-agent-store";
import type { CreationConversation } from "../src/stores/use-creation-agent-store";

const KEY = "infinite-canvas:creation_agent_store";
const restore: Array<() => void> = [];
afterEach(() => { for (const undo of restore.splice(0).reverse()) undo(); });

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
async function microtasks() {
    for (let i = 0; i < 12; i++) await Promise.resolve();
}
function clock() {
    let now = 0;
    let nextId = 0;
    const timers = new Map<number, { at: number; callback: () => void }>();
    const date = spyOn(Date, "now").mockImplementation(() => now);
    const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay = 0) => {
        const id = ++nextId;
        timers.set(id, { at: now + delay, callback });
        return id;
    }) as typeof setTimeout);
    const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((id: number) => timers.delete(id)) as typeof clearTimeout);
    restore.push(() => { date.mockRestore(); timeout.mockRestore(); clear.mockRestore(); });
    return {
        get pending() { return timers.size; },
        async advance(ms: number) {
            const until = now + ms;
            while (true) {
                const next = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
                if (!next) break;
                now = next[1].at;
                timers.delete(next[0]);
                next[1].callback();
                await microtasks();
            }
            now = until;
            await microtasks();
        },
    };
}
function controlledStorage() {
    const disk = new Map<string, string>();
    const calls: Array<{ name: string; value: string | null; gate: ReturnType<typeof deferred<void>> }> = [];
    let active = 0;
    let maxActive = 0;
    function write(name: string, value: string | null) {
        active++;
        maxActive = Math.max(maxActive, active);
        const gate = deferred<void>();
        calls.push({ name, value, gate });
        return gate.promise.then(() => {
            if (value === null) disk.delete(name);
            else disk.set(name, value);
        }).finally(() => { active--; });
    }
    const storage: StateStorage = {
        getItem: async (name) => disk.get(name) ?? null,
        setItem: write,
        removeItem: (name) => write(name, null),
    };
    return { disk, calls, storage, get active() { return active; }, get maxActive() { return maxActive; } };
}
function history(): CreationConversation[] {
    return [{
        id: "creation-fixture", projectNodeId: "fixture", title: "完整历史", createdAt: 1, updatedAt: 1,
        status: "running", progress: "推理中",
        messages: Array.from({ length: 20 }, (_, i) => ({ id: `m-${i}`, role: "assistant", text: `${i}:` + "文".repeat(45_000) })),
    }];
}

// 与浏览器复现相同的历史量级；控制实际存储完成时刻，不接触用户 IndexedDB。
test("大量增量先合并对象再序列化，慢存储期间仅一在途且最终历史完整", async () => {
    const time = clock();
    const io = controlledStorage();
    let serializations = 0;
    const storage = createCoalescedJSONStorage<{ conversations: CreationConversation[] }>(io.storage, {
        serialize(value) { serializations++; return JSON.stringify(value); },
    });
    let conversations = history();
    const originalTexts = conversations[0].messages.map((m) => m.text);
    const save = () => storage.setItem(KEY, { state: { conversations }, version: 0 });
    expect(save()).toBeUndefined();
    for (let i = 1; i <= 281; i++) {
        conversations = [{ ...conversations[0], messages: conversations[0].messages.map((m, j) => j === 19 ? { ...m, reasoning: "思".repeat(i * 16) } : m) }];
        expect(save()).toBeUndefined();
    }
    expect(serializations).toBe(0);
    expect(time.pending).toBe(1);
    expect((await storage.getItem(KEY))!.state.conversations).toBe(conversations);
    await time.advance(349);
    expect(io.calls).toHaveLength(0);
    await time.advance(1);
    expect(io.calls).toHaveLength(1);
    expect(serializations).toBe(1);
    for (let i = 282; i <= 5_000; i++) {
        conversations = [{ ...conversations[0], messages: conversations[0].messages.map((m, j) => j === 19 ? { ...m, reasoning: "思".repeat(i * 16) } : m) }];
        save();
    }
    await time.advance(10_000);
    expect(serializations).toBe(1);
    expect(io.calls).toHaveLength(1);
    expect(time.pending).toBe(0);
    let flushed = false;
    const done = storage.flush(KEY).then(() => { flushed = true; });
    io.calls[0].gate.resolve();
    await microtasks();
    expect(io.calls).toHaveLength(2);
    expect(flushed).toBe(false);
    expect(io.maxActive).toBe(1);
    io.calls[1].gate.resolve();
    await done;
    const saved = JSON.parse(io.disk.get(KEY)!);
    expect(saved.state.conversations[0].messages.map((m: { text: string }) => m.text)).toEqual(originalTexts);
    expect(saved.state.conversations[0].messages[19].reasoning).toBe("思".repeat(80_000));
    expect(serializations).toBe(2);
    expect(time.pending).toBe(0);
});

test("持续更新不重置350ms截止时间，期间更新在下个截止时间写入", async () => {
    const time = clock();
    const values: string[] = [];
    const storage = createCoalescedJSONStorage<number>({
        getItem: () => null, setItem: (_key, value) => { values.push(value); }, removeItem: () => {},
    });
    storage.setItem(KEY, { state: 0 });
    for (let i = 1; i <= 3; i++) {
        await time.advance(100);
        storage.setItem(KEY, { state: i });
    }
    await time.advance(50);
    expect(values.map((value) => JSON.parse(value).state)).toEqual([3]);
    storage.setItem(KEY, { state: 4 });
    await time.advance(300);
    storage.setItem(KEY, { state: 5 });
    await time.advance(50);
    expect(values.map((value) => JSON.parse(value).state)).toEqual([3, 5]);
    await storage.flush(KEY);
    expect(values).toHaveLength(2);
});

test("flush等待调用时版本，多个flush保持顺序但不被未来增量拖延", async () => {
    const io = controlledStorage();
    const storage = createCoalescedJSONStorage<number>(io.storage);
    storage.setItem(KEY, { state: 1 });
    let firstDone = false, secondDone = false;
    const first = storage.flush(KEY).then(() => { firstDone = true; });
    await microtasks();
    storage.setItem(KEY, { state: 2 });
    const second = storage.flush(KEY).then(() => { secondDone = true; });
    io.calls[0].gate.resolve();
    await microtasks();
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(false);
    expect(io.calls).toHaveLength(2);
    storage.setItem(KEY, { state: 3 });
    io.calls[1].gate.resolve();
    await second;
    await first;
    expect(JSON.parse(io.disk.get(KEY)!).state).toBe(2);
    const third = storage.flush(KEY);
    await microtasks();
    expect(io.calls).toHaveLength(3);
    io.calls[2].gate.resolve();
    await third;
    expect(JSON.parse(io.disk.get(KEY)!).state).toBe(3);
    expect(io.maxActive).toBe(1);
});

test("写入失败拒绝flush并保留最新dirty，不自动循环重试，显式flush可恢复", async () => {
    const time = clock();
    const io = controlledStorage();
    const errors: unknown[] = [];
    const storage = createCoalescedJSONStorage<number>(io.storage, { onError: (_name, error) => errors.push(error) });
    storage.setItem(KEY, { state: 1 });
    const first = storage.flush(KEY).then(() => null, (error: unknown) => error);
    await microtasks();
    storage.setItem(KEY, { state: 2 });
    io.calls[0].gate.reject(new Error("配额不足"));
    expect(await first).toEqual(new Error("配额不足"));
    expect(errors).toHaveLength(1);
    expect((await storage.getItem(KEY))!.state).toBe(2);
    storage.setItem(KEY, { state: 3 });
    await time.advance(60_000);
    expect(io.calls).toHaveLength(1);
    expect(time.pending).toBe(0);
    const retry = storage.flush(KEY);
    await microtasks();
    expect(JSON.parse(io.calls[1].value!).state).toBe(3);
    io.calls[1].gate.resolve();
    await retry;
    expect(JSON.parse(io.disk.get(KEY)!).state).toBe(3);
    expect(errors).toHaveLength(1);
});

test("保存通知异常不反转磁盘成功，错误通知异常不掩盖原始失败", async () => {
    const time = clock();
    const io = controlledStorage();
    let saved = 0;
    const errors: unknown[] = [];
    const storage = createCoalescedJSONStorage<number>(io.storage, {
        onSaved: () => { saved++; throw new Error("成功通知异常"); },
        onError: (_name, error) => { errors.push(error); throw new Error("错误通知异常"); },
    });
    storage.setItem(KEY, { state: 1 });
    const failure = new Error("实际写入失败");
    const failed = storage.flush(KEY).then(() => null, (error: unknown) => error);
    await microtasks();
    io.calls[0].gate.reject(failure);
    expect(await failed).toBe(failure);
    expect(errors).toEqual([failure]);
    expect(saved).toBe(0);
    const retried = storage.flush(KEY);
    await microtasks();
    io.calls[1].gate.resolve();
    await retried;
    expect(saved).toBe(1);
    expect(errors).toEqual([failure]);
    expect(JSON.parse(io.disk.get(KEY)!).state).toBe(1);
    await storage.flush(KEY);
    expect(io.calls).toHaveLength(2);
    // 成功回调抛出异常也不能暂停后续自动保存。
    storage.setItem(KEY, { state: 2 });
    await time.advance(350);
    expect(io.calls).toHaveLength(3);
    io.calls[2].gate.resolve();
    await storage.flush(KEY);
    expect(saved).toBe(2);
    expect(errors).toEqual([failure]);
    expect(JSON.parse(io.disk.get(KEY)!).state).toBe(2);
});

test("后台失败不产生未处理拒绝；序列化失败同样保留状态供显式重试", async () => {
    const time = clock();
    const errors: unknown[] = [];
    let fail = true;
    let writes = 0;
    const storage = createCoalescedJSONStorage<number>({
        getItem: () => null, setItem: () => { writes++; }, removeItem: () => {},
    }, {
        serialize: (value) => { if (fail) throw new Error("序列化失败"); return JSON.stringify(value); },
        onError: (_name, error) => { errors.push(error); },
    });
    storage.setItem(KEY, { state: 42 });
    await time.advance(350);
    expect(errors).toHaveLength(1);
    expect(writes).toBe(0);
    await time.advance(60_000);
    expect(errors).toHaveLength(1);
    expect((await storage.getItem(KEY))!.state).toBe(42);
    fail = false;
    await storage.flush(KEY);
    expect(writes).toBe(1);
});

test("删除取消旧pending并排在在途写入后，历史不会复活", async () => {
    const time = clock();
    const io = controlledStorage();
    const storage = createCoalescedJSONStorage<number>(io.storage);
    storage.setItem(KEY, { state: 1 });
    const first = storage.flush(KEY);
    await microtasks();
    storage.setItem(KEY, { state: 2 });
    storage.removeItem(KEY);
    expect(await storage.getItem(KEY)).toBeNull();
    const deleted = storage.flush(KEY);
    expect(io.calls).toHaveLength(1);
    io.calls[0].gate.resolve();
    await first;
    await microtasks();
    expect(io.calls).toHaveLength(2);
    expect(io.calls[1].value).toBeNull();
    expect(await storage.getItem(KEY)).toBeNull();
    io.calls[1].gate.resolve();
    await deleted;
    await time.advance(5_000);
    expect(io.disk.has(KEY)).toBe(false);
    expect(io.calls).toHaveLength(2);
    expect(io.maxActive).toBe(1);
    storage.setItem(KEY, { state: 3 });
    const newWrite = storage.flush(KEY);
    await microtasks();
    io.calls[2].gate.resolve();
    await newWrite;
    expect(JSON.parse(io.disk.get(KEY)!).state).toBe(3);
});

test("删除失败不复活旧pending，显式重试删除后允许新状态写入", async () => {
    const io = controlledStorage();
    io.disk.set(KEY, JSON.stringify({ state: 1 }));
    const storage = createCoalescedJSONStorage<number>(io.storage);
    storage.setItem(KEY, { state: 2 });
    storage.removeItem(KEY);
    const deleted = storage.flush(KEY).then(() => null, (error: unknown) => error);
    await microtasks();
    expect(io.calls[0].value).toBeNull();
    io.calls[0].gate.reject(new Error("删除失败"));
    expect(await deleted).toEqual(new Error("删除失败"));
    expect(await storage.getItem(KEY)).toBeNull();
    const retry = storage.flush(KEY);
    await microtasks();
    io.calls[1].gate.resolve();
    await retry;
    expect(io.disk.has(KEY)).toBe(false);
});

test("迟到磁盘读取不能覆盖新pending、已完成新写入或删除墓碑", async () => {
    for (const operation of ["pending", "written", "deleted"] as const) {
        const read = deferred<string | null>();
        const storage = createCoalescedJSONStorage<number>({
            getItem: () => read.promise, setItem: () => {}, removeItem: () => {},
        });
        const reading = storage.getItem(KEY);
        storage.setItem(KEY, { state: 2 });
        if (operation === "written") await storage.flush(KEY);
        if (operation === "deleted") storage.removeItem(KEY);
        read.resolve(JSON.stringify({ state: 1 }));
        const result = await reading;
        if (operation === "deleted") expect(result).toBeNull();
        else expect(result!.state).toBe(2);
        await storage.flush(KEY);
    }
});

test("不同key独立合并，版本变化保留且默认localForageStorage不节流", async () => {
    const io = controlledStorage();
    const storage = createCoalescedJSONStorage<number>(io.storage);
    storage.setItem("a", { state: 1, version: 0 });
    storage.setItem("b", { state: 2, version: 0 });
    const a = storage.flush("a"), b = storage.flush("b");
    await microtasks();
    expect(io.calls).toHaveLength(2);
    io.calls.forEach((call) => call.gate.resolve());
    await Promise.all([a, b]);
    storage.setItem("a", { state: 1, version: 1 });
    const updated = storage.flush("a");
    await microtasks();
    expect(JSON.parse(io.calls[2].value!).version).toBe(1);
    io.calls[2].gate.resolve();
    await updated;
    expect("flush" in localForageStorage).toBe(false);
});

async function fixtureStore() {
    // 此测试进程无浏览器；先清掉初始 hydration 的空快照，再安装纯内存替身。
    await creation.persist.rehydrate();
    await flushCreationAgentStore();
    const io = controlledStorage();
    const get = spyOn(localForageStorage, "getItem").mockImplementation(io.storage.getItem);
    const set = spyOn(localForageStorage, "setItem").mockImplementation(io.storage.setItem);
    const remove = spyOn(localForageStorage, "removeItem").mockImplementation(io.storage.removeItem);
    restore.push(() => { get.mockRestore(); set.mockRestore(); remove.mockRestore(); });
    creation.setState({ conversations: history(), runs: {}, confirmBeforeApply: false, hydrated: true });
    return io;
}

test("hydration未完成时切换审批不写空快照，迟到历史完整保留", async () => {
    const io = await fixtureStore();
    const initial = flushCreationAgentStore(); await microtasks(); io.calls[0].gate.resolve(); await initial;
    creation.setState({ hydrated: false });
    const read = deferred<string | null>();
    const get = spyOn(localForageStorage, "getItem").mockImplementation(() => read.promise);
    try {
        const loading = creation.persist.rehydrate();
        creation.getState().setConfirmBeforeApply(true);
        expect(creation.getState().confirmBeforeApply).toBe(false);
        expect(io.calls).toHaveLength(1);
        read.resolve(io.disk.get(KEY)!); await loading;
        expect(creation.getState().hydrated).toBe(true);
        expect(creation.getState().conversations[0].messages).toHaveLength(20);
        await flushCreationAgentStore();
        expect(io.calls).toHaveLength(1);
    } finally { get.mockRestore(); }
});

test("存储挂起超时只结束等待，后续保存成功清提示且不取消底层写入", async () => {
    const io = await fixtureStore(); const time = clock();
    const waiting = flushCreationAgentStore({ timeoutMs: 100 }).catch(error => error);
    await microtasks(); await time.advance(100);
    expect(await waiting).toBeInstanceOf(CreationStorageError);
    expect(creation.getState().storageError).toContain("超时");
    expect(io.active).toBe(1);
    io.calls[0].gate.resolve(); await microtasks();
    expect(creation.getState().storageError).toBeNull();
    expect(JSON.parse(io.disk.get(KEY)!).state.conversations[0].messages).toHaveLength(20);
    const aborted = new AbortController(); aborted.abort();
    await flushCreationAgentStore({ signal: aborted.signal });
    expect(creation.getState().storageError).toBeNull();
});

test("真实store仅在实际写入时脱敏；run/step/hydrated更新不遍历历史或重复保存", async () => {
    const io = await fixtureStore();
    const messages = creation.getState().conversations[0].messages;
    const map = spyOn(messages, "map");
    restore.push(() => map.mockRestore());
    const state = creation.getState();
    for (let i = 0; i < 200; i++) {
        state.startRun("creation-fixture", "fixture");
        state.bumpStep("fixture");
        state.setRunPhase("fixture", "waiting_media");
        state.setPendingApproval("fixture", { summary: "待确认" });
        state.endRun("fixture");
        state.setHydrated(true);
    }
    expect(map).not.toHaveBeenCalled();
    const savedState = creation.persist.getOptions().partialize!(creation.getState());
    expect(savedState.conversations).toBe(creation.getState().conversations);
    expect("runs" in savedState).toBe(false);
    expect("storageError" in savedState).toBe(false);
    expect("storageRetrying" in savedState).toBe(false);
    const first = flushCreationAgentStore();
    await microtasks();
    expect(map).toHaveBeenCalledTimes(1);
    io.calls[0].gate.resolve();
    await first;
    state.startRun("creation-fixture", "fixture");
    for (let i = 0; i < 200; i++) state.bumpStep("fixture");
    state.endRun("fixture");
    await flushCreationAgentStore();
    expect(io.calls).toHaveLength(1);
    state.setConfirmBeforeApply(true);
    const confirmed = flushCreationAgentStore();
    await microtasks();
    io.calls[1].gate.resolve();
    await confirmed;
    expect(JSON.parse(io.disk.get(KEY)!).state.confirmBeforeApply).toBe(true);
});

test("真实store终态flush等待完整历史落盘，保留脱敏契约且能读取自身pending", async () => {
    const io = await fixtureStore();
    const state = creation.getState();
    state.appendMessage("creation-fixture", {
        id: "live", role: "assistant", text: "", streamId: "live-stream", detail: { private: "不可保存" },
        attachments: [{ id: "image", name: "附件", url: "data:private" }],
        canvasReferences: [{ nodeId: "node", label: "引用", title: "正文", kind: "text", text: "引用正文" }],
    });
    for (let i = 1; i <= 281; i++) state.patchMessage("creation-fixture", "live", { reasoning: "思".repeat(i * 16) });
    expect(io.calls).toHaveLength(0);
    const first = flushCreationAgentStore();
    await microtasks();
    state.patchMessage("creation-fixture", "live", { text: "全部完成", streamId: undefined });
    state.setProgress("creation-fixture", { status: "ready", progress: "已完成" });
    state.endRun("fixture");
    const pending = await creation.persist.getOptions().storage!.getItem(KEY);
    expect(pending!.state.conversations[0].messages.at(-1)!.text).toBe("全部完成");
    let finished = false;
    const terminal = flushCreationAgentStore().then(() => { finished = true; });
    io.calls[0].gate.resolve();
    await first;
    await microtasks();
    expect(finished).toBe(false);
    expect(io.calls).toHaveLength(2);
    io.calls[1].gate.resolve();
    await terminal;
    const saved = JSON.parse(io.disk.get(KEY)!) as StorageValue<{ conversations: CreationConversation[] }>;
    const conversation = saved.state.conversations[0];
    expect(conversation.status).toBe("ready");
    expect(conversation.messages).toHaveLength(21);
    expect(conversation.messages[0].text).toHaveLength(45_002);
    expect(conversation.messages.at(-1)).toMatchObject({ text: "全部完成", reasoning: "思".repeat(4_496), hasAttachments: true });
    expect(conversation.messages.at(-1)!.canvasReferences![0].text).toBe("引用正文");
    expect(conversation.messages.at(-1)!.streamId).toBeUndefined();
    expect(conversation.messages.at(-1)!.attachments).toBeUndefined();
    expect(conversation.messages.at(-1)!.detail).toBeUndefined();
    expect("runs" in saved.state).toBe(false);
    expect(io.maxActive).toBe(1);
});

test("真实store本地写入失败发送不含凭证的提示事件，flush拒绝后可重试", async () => {
    const io = await fixtureStore();
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const events: Event[] = [];
    Object.defineProperty(globalThis, "window", { configurable: true, value: { dispatchEvent: (event: Event) => { events.push(event); return true; } } });
    const log = spyOn(console, "error").mockImplementation(() => {});
    restore.push(() => {
        log.mockRestore();
        if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
        else Reflect.deleteProperty(globalThis, "window");
    });
    const failed = flushCreationAgentStore().then(() => null, (error: unknown) => error);
    await microtasks();
    creation.getState().patchMessage("creation-fixture", "m-19", { reasoning: "失败时继续到达的增量" });
    io.calls[0].gate.reject(new Error("内部存储异常 private-fixture-secret"));
    expect(await failed).toBeInstanceOf(CreationStorageError);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe(CREATION_AGENT_STORAGE_ERROR_EVENT);
    expect((events[0] as CustomEvent).detail.message).toContain("本地存储失败");
    expect((events[0] as CustomEvent).detail.message).not.toContain("private-fixture-secret");
    expect(log).toHaveBeenCalledTimes(1);
    expect(creation.getState().storageError).toBe((events[0] as CustomEvent).detail.message);
    const retried = flushCreationAgentStore();
    await microtasks();
    expect(creation.getState().storageError).not.toBeNull();
    io.calls[1].gate.resolve();
    await retried;
    expect(creation.getState().storageError).toBeNull();
    expect(JSON.parse(io.disk.get(KEY)!).state.conversations[0].messages[19].reasoning).toBe("失败时继续到达的增量");
    expect(events).toHaveLength(1);
});

test("后台保存失败先存入内存提示，稍后订阅可见；本地重试防重复且失败保留警告", async () => {
    const time = clock();
    const io = await fixtureStore();
    const log = spyOn(console, "error").mockImplementation(() => {});
    restore.push(() => log.mockRestore());
    await time.advance(350);
    expect(io.calls).toHaveLength(1);
    io.calls[0].gate.reject(new Error("本地空间不足"));
    await microtasks();
    // 无面板或事件监听器时发生的错误仍可供新挂载面板同步读取。
    const initial = creation.getState();
    expect(initial.storageError).toContain("本地存储失败");
    expect(initial.storageRetrying).toBe(false);
    const warnings = [initial.storageError];
    restore.push(creation.subscribe((state) => warnings.push(state.storageError)));
    const conversations = initial.conversations;
    const runs = initial.runs;
    const retry = initial.retryLocalSave().then(() => null, (error: unknown) => error);
    expect(creation.getState().storageRetrying).toBe(true);
    expect(creation.getState().storageError).toBe(initial.storageError);
    await initial.retryLocalSave();
    await microtasks();
    expect(io.calls).toHaveLength(2);
    io.calls[1].gate.reject(new Error("存储仍不可用"));
    expect(await retry).toBeInstanceOf(CreationStorageError);
    expect(creation.getState().storageRetrying).toBe(false);
    expect(creation.getState().storageError).toBe(initial.storageError);
    expect(warnings.every((warning) => warning === initial.storageError)).toBe(true);
    const recovered = initial.retryLocalSave();
    await microtasks();
    expect(creation.getState().storageRetrying).toBe(true);
    expect(creation.getState().storageError).toBe(initial.storageError);
    io.calls[2].gate.resolve();
    await recovered;
    expect(creation.getState().storageError).toBeNull();
    expect(creation.getState().storageRetrying).toBe(false);
    expect(warnings.at(-1)).toBeNull();
    expect(creation.getState().conversations).toBe(conversations);
    expect(creation.getState().runs).toBe(runs);
    expect(io.maxActive).toBe(1);
    const saved = JSON.parse(io.disk.get(KEY)!);
    expect("storageError" in saved.state).toBe(false);
    expect("storageRetrying" in saved.state).toBe(false);
    await flushCreationAgentStore();
    expect(io.calls).toHaveLength(3);
});

test("旧write完成但最新版本仍dirty时不清错误，后续失败不被旧flush隐藏", async () => {
    const io = await fixtureStore();
    const time = clock();
    const log = spyOn(console, "error").mockImplementation(() => {});
    restore.push(() => log.mockRestore());
    const failed = flushCreationAgentStore().then(() => null, (error: unknown) => error);
    await microtasks();
    io.calls[0].gate.reject(new Error("初始失败"));
    expect(await failed).toBeInstanceOf(CreationStorageError);
    const warning = creation.getState().storageError;
    expect(warning).not.toBeNull();
    const warnings: Array<string | null> = [];
    restore.push(creation.subscribe((state) => warnings.push(state.storageError)));
    const retried = creation.getState().retryLocalSave();
    await microtasks();
    creation.getState().patchMessage("creation-fixture", "m-19", { reasoning: "更新版本仍需保存" });
    io.calls[1].gate.resolve();
    await retried;
    expect(creation.getState().storageRetrying).toBe(false);
    expect(creation.getState().storageError).toBe(warning);
    expect(JSON.parse(io.disk.get(KEY)!).state.conversations[0].messages[19].reasoning).toBeUndefined();
    // 原重试只等待其调用时版本；后续自动保存失败不能被其成功隐藏。
    await time.advance(350);
    expect(io.calls).toHaveLength(3);
    io.calls[2].gate.reject(new Error("更新版本保存失败"));
    await microtasks();
    expect(creation.getState().storageError).toBe(warning);
    expect(warnings.every((value) => value === warning)).toBe(true);
    expect(time.pending).toBe(0);
    const recovered = creation.getState().retryLocalSave();
    await microtasks();
    expect(creation.getState().storageError).toBe(warning);
    io.calls[3].gate.resolve();
    await recovered;
    expect(creation.getState().storageError).toBeNull();
    expect(creation.getState().storageRetrying).toBe(false);
    expect(JSON.parse(io.disk.get(KEY)!).state.conversations[0].messages[19].reasoning).toBe("更新版本仍需保存");
    expect(io.maxActive).toBe(1);
});
