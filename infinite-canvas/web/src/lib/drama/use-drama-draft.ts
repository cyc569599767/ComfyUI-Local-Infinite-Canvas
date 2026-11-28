import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useEffectiveConfig } from "@/stores/use-config-store";

export function dramaDraftKey(baseUrl: string, projectId: string, field: string) {
    return `drama-draft-v1:${encodeURIComponent(baseUrl)}:${encodeURIComponent(projectId)}:${field}`;
}
export function readDramaDraft<T>(key: string, fallback: T): T {
    try { const raw = localStorage.getItem(key); return raw === null ? fallback : JSON.parse(raw) as T; }
    catch { return fallback; }
}
export function writeDramaDraft(key: string, value: unknown) {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch { window.dispatchEvent(new CustomEvent("drama-draft-storage-error", { detail: "浏览器存储不可用或已满，当前编辑尚不能保证刷新保留，请先保存到项目" })); }
}

/** Write synchronously with each edit, not in a delayed effect or an unload handler. */
export function useDramaDraft<T>(projectId: string, field: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
    const config = useEffectiveConfig();
    const key = dramaDraftKey(config.baseUrl, projectId, field);
    const [state, setState] = useState(() => ({ key, value: readDramaDraft(key, initial) }));
    const ref = useRef(state);
    // 同一组件切换网关/项目时，不能把上一作用域的内容写进新草稿。
    if (state.key !== key) {
        const restored = { key, value: readDramaDraft(key, initial) };
        ref.current = restored;
        setState(restored);
    }
    const set: Dispatch<SetStateAction<T>> = useCallback((next) => {
        // 已离开作用域的异步保存回调无权清除当前编辑。
        if (ref.current.key !== key) return;
        const value = typeof next === "function" ? (next as (previous: T) => T)(ref.current.value) : next;
        writeDramaDraft(key, value);
        ref.current = { key, value };
        setState(ref.current);
    }, [key]);
    return [ref.current.value, set];
}
