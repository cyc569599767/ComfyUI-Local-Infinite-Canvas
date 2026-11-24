/**
 * 白模编辑器的撤销 / 重做栈。
 *
 * 只做纯数据操作，不碰 React 也不碰 store：编辑器里的历史问题是
 * 「拖一次拖出 60 条记录」和「撤销后又被自己的写入触发新记录」，
 * 这类问题用纯函数加不变量测最省事。
 */

export type HistoryStack<T> = {
    /** 越靠后越近，撤销时从尾部取。 */
    past: T[];
    future: T[];
};

/** 历史深度。白模场景一个快照只有几 KB，50 步足够，也不必担心内存。 */
export const HISTORY_LIMIT = 50;

export function createHistory<T>(): HistoryStack<T> {
    return { past: [], future: [] };
}

/**
 * 记一步历史。
 *
 * 会清空 future —— 这是撤销/重做的基本语义：从中间状态分叉出新操作后，
 * 原来的「未来」就不再可达。不清的话用户会撤销到一条已经不存在的时间线上。
 */
export function pushHistory<T>(stack: HistoryStack<T>, entry: T, limit = HISTORY_LIMIT): HistoryStack<T> {
    return { past: [...stack.past, entry].slice(-limit), future: [] };
}

/**
 * 撤销：把当前状态推进 future，返回要恢复的状态。
 *
 * 返回 null 表示没得撤销 —— 调用方据此决定是不是要动界面，
 * 而不是「弹出一个 undefined 再各处判空」。
 */
export function undoHistory<T>(stack: HistoryStack<T>, current: T): { stack: HistoryStack<T>; entry: T } | null {
    if (!stack.past.length) return null;
    const entry = stack.past[stack.past.length - 1]!;
    return {
        entry,
        stack: { past: stack.past.slice(0, -1), future: [...stack.future, current] },
    };
}

/** 重做：撤销的逆操作。 */
export function redoHistory<T>(stack: HistoryStack<T>, current: T): { stack: HistoryStack<T>; entry: T } | null {
    if (!stack.future.length) return null;
    const entry = stack.future[stack.future.length - 1]!;
    return {
        entry,
        stack: { past: [...stack.past, current], future: stack.future.slice(0, -1) },
    };
}
