import { afterAll, expect, spyOn, test } from "bun:test";
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const items = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => items.set(k, v) } });
const { dramaDraftKey, readDramaDraft, writeDramaDraft } = await import("../src/lib/drama/use-drama-draft");
afterAll(() => { if (original) Object.defineProperty(globalThis, "localStorage", original); else Reflect.deleteProperty(globalThis, "localStorage"); });
test("编辑即写入草稿，可在页面未blur时恢复，按网关项目字段隔离", () => {
    const key = dramaDraftKey("http://127.0.0.1:8190/v1", "p", "h3.fields");
    writeDramaDraft(key, { field: "尚未保存的提示词" });
    expect(readDramaDraft(key, {})).toEqual({ field: "尚未保存的提示词" });
    expect(readDramaDraft(dramaDraftKey("http://127.0.0.1:8191/v1", "p", "h3.fields"), {})).toEqual({});
    expect(readDramaDraft(dramaDraftKey("http://127.0.0.1:8190/v1", "p2", "h3.fields"), {})).toEqual({});
});
test("损坏草稿不覆盖服务器默认值", () => {
    items.set("broken", "{invalid"); expect(readDramaDraft("broken", "server")).toBe("server");
});

test("组件原地切换作用域立即恢复对应草稿，旧保存回调不能清掉新草稿", async () => {
    const React = await import("react");
    const configStore = await import("../src/stores/use-config-store");
    const { useDramaDraft } = await import("../src/lib/drama/use-drama-draft");
    const config = { ...configStore.defaultConfig, baseUrl: "http://127.0.0.1:8190/v1" };
    const slots: Array<{ value: any }> = []; let cursor = 0;
    const spies = [
        spyOn(configStore, "useEffectiveConfig").mockReturnValue(config),
        spyOn(React, "useState").mockImplementation(((initial: any) => { const slot = slots[cursor++] ||= { value: typeof initial === "function" ? initial() : initial }; return [slot.value, (next: any) => { slot.value = typeof next === "function" ? next(slot.value) : next; }]; }) as never),
        spyOn(React, "useRef").mockImplementation(((initial: any) => (slots[cursor++] ||= { value: { current: initial } }).value) as never),
        spyOn(React, "useCallback").mockImplementation(((fn: any) => fn) as never),
    ];
    const render = (id: string) => { cursor = 0; return useDramaDraft(id, "text", ""); };
    try {
        const [, setA] = render("scope-a"); setA("项目A");
        writeDramaDraft(dramaDraftKey(config.baseUrl, "scope-b", "text"), "项目B");
        const [b, setB] = render("scope-b"); expect(b).toBe("项目B");
        setB("项目B新编辑"); setA("");
        expect(render("scope-b")[0]).toBe("项目B新编辑");
        expect(render("scope-a")[0]).toBe("项目A");
    } finally { spies.reverse().forEach((spy) => spy.mockRestore()); }
});
