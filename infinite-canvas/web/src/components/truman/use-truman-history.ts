import { useCallback, useEffect, useRef, useState } from "react";

import type { CastTrack } from "@/lib/truman/animation";
import type { BlockoutScene } from "@/lib/truman/blockout";
import { createHistory, pushHistory, redoHistory, undoHistory, type HistoryStack } from "@/lib/truman/history";

/** 一步历史：只存「会改变画面的东西」，标题、画幅这类不进历史。 */
export type TrumanSnapshot = { scene: BlockoutScene; tracks: CastTrack[] };

/**
 * 白模编辑器的撤销 / 重做。
 *
 * 用「静默一段时间后才提交」而不是「每次状态变更都提交」：
 * 拖动角色时一次拖拽会连续写几十次 store，逐次提交的话
 * 用户按一次撤销只回到上一帧，得连按几十次才回到拖动前 —— 等于没有撤销。
 * 180ms 是「一次操作结束」的经验阈值，松手后基本立刻落一条。
 *
 * 撤销过程中写入的变更必须跳过提交，否则撤销会把自己也记成一步，
 * 变成「撤销 → 记录 → 再撤销回到同一个地方」的死循环。
 */
export function useTrumanHistory(sceneId: string, snapshot: TrumanSnapshot, apply: (snapshot: TrumanSnapshot) => void) {
    const stackRef = useRef<HistoryStack<TrumanSnapshot>>(createHistory());
    const lastRef = useRef<TrumanSnapshot>(snapshot);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const applyingRef = useRef(false);
    const [state, setState] = useState({ canUndo: false, canRedo: false });

    // 换场景时历史要清空：把 A 的撤销栈用在 B 上会还原出另一张片场。
    useEffect(() => {
        stackRef.current = createHistory();
        lastRef.current = snapshot;
        setState({ canUndo: false, canRedo: false });
        if (timerRef.current) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        // snapshot 只用来当初始值，切场景时才重置。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sceneId]);

    useEffect(() => {
        if (applyingRef.current) {
            // 撤销/重做写回的状态就是当前状态，不该再记一步。
            applyingRef.current = false;
            lastRef.current = snapshot;
            return;
        }
        const previous = lastRef.current;
        if (previous.scene === snapshot.scene && previous.tracks === snapshot.tracks) return;

        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
            // 用「提交这一刻的上一状态」压栈：拖动期间的中间帧从未被记录。
            stackRef.current = pushHistory(stackRef.current, previous);
            lastRef.current = snapshot;
            setState({ canUndo: true, canRedo: false });
            timerRef.current = null;
        }, 180);

        return () => {
            if (timerRef.current) {
                clearTimeout(timerRef.current);
                timerRef.current = null;
            }
        };
    }, [snapshot]);

    const undo = useCallback(() => {
        const result = undoHistory(stackRef.current, lastRef.current);
        if (!result) return;
        stackRef.current = result.stack;
        applyingRef.current = true;
        lastRef.current = result.entry;
        apply(result.entry);
        setState({ canUndo: result.stack.past.length > 0, canRedo: true });
    }, [apply]);

    const redo = useCallback(() => {
        const result = redoHistory(stackRef.current, lastRef.current);
        if (!result) return;
        stackRef.current = result.stack;
        applyingRef.current = true;
        lastRef.current = result.entry;
        apply(result.entry);
        setState({ canUndo: true, canRedo: result.stack.future.length > 0 });
    }, [apply]);

    // 快捷键只在编辑器挂载时生效；输入框里打字不该触发撤销，
    // 否则改场景名时按 Cmd+Z 会撤掉走位而不是文字。
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey)) return;
            const target = event.target as HTMLElement | null;
            const tag = target?.tagName;
            if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
            const key = event.key.toLowerCase();
            if (key === "z" && !event.shiftKey) {
                event.preventDefault();
                undo();
            } else if ((key === "z" && event.shiftKey) || key === "y") {
                event.preventDefault();
                redo();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [undo, redo]);

    return { ...state, undo, redo };
}
