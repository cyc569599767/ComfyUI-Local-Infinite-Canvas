import { expect, test } from "bun:test";

import { createHistory, HISTORY_LIMIT, pushHistory, redoHistory, undoHistory } from "../src/lib/truman/history";

// 撤销栈最容易错的三处：
// 1. 撤销到空栈时返回 undefined 而不是「没得撤」，调用方各处判空
// 2. 从中间状态分叉后没有清空 future，重做会跳到一条已不存在的时间线
// 3. 深度没有上限，长时间编辑把内存吃满

test("空栈撤销/重做返回 null，不会抛错", () => {
    const empty = createHistory<string>();
    expect(undoHistory(empty, "now")).toBeNull();
    expect(redoHistory(empty, "now")).toBeNull();
});

test("撤销回到上一步，并把当前状态放进 future", () => {
    const stack = pushHistory(pushHistory(createHistory<string>(), "a"), "b");
    // past = [a, b]，当前状态是 c
    const undone = undoHistory(stack, "c")!;
    expect(undone.entry).toBe("b");
    expect(undone.stack.past).toEqual(["a"]);
    expect(undone.stack.future).toEqual(["c"]);
    // 再撤一次
    const again = undoHistory(undone.stack, "b")!;
    expect(again.entry).toBe("a");
    expect(again.stack.past).toEqual([]);
    expect(again.stack.future).toEqual(["c", "b"]);
});

test("重做按相反顺序还原，撤几次就能重做几次", () => {
    let stack = createHistory<string>();
    stack = pushHistory(stack, "a");
    stack = pushHistory(stack, "b");
    let current = "c";
    for (let step = 0; step < 2; step++) {
        const result = undoHistory(stack, current)!;
        stack = result.stack;
        current = result.entry;
    }
    expect(current).toBe("a");
    const redone = redoHistory(stack, current)!;
    expect(redone.entry).toBe("b");
    const redoneTwice = redoHistory(redone.stack, redone.entry)!;
    expect(redoneTwice.entry).toBe("c");
    // 重做到底就没有了
    expect(redoHistory(redoneTwice.stack, "c")).toBeNull();
});

test("撤销后再记新历史，future 被清空（不能重做到已废弃的分支）", () => {
    let stack = pushHistory(pushHistory(createHistory<string>(), "a"), "b");
    const undone = undoHistory(stack, "c")!;
    stack = undone.stack;
    expect(stack.future).toEqual(["c"]);
    // 从 b 分叉出一个新操作 d
    stack = pushHistory(stack, "b");
    expect(stack.future).toEqual([]);
    expect(redoHistory(stack, "d")).toBeNull();
});

test("历史深度有上限，超出的旧记录被丢掉", () => {
    let stack = createHistory<number>();
    for (let index = 0; index < HISTORY_LIMIT + 20; index++) stack = pushHistory(stack, index);
    expect(stack.past.length).toBe(HISTORY_LIMIT);
    // 保留的是最近的那批
    expect(stack.past[stack.past.length - 1]).toBe(HISTORY_LIMIT + 19);
    expect(stack.past[0]).toBe(20);
});

test("撤销/重做不修改传入的栈（纯函数）", () => {
    const stack = pushHistory(createHistory<string>(), "a");
    const snapshot = { past: [...stack.past], future: [...stack.future] };
    undoHistory(stack, "b");
    redoHistory(stack, "b");
    expect(stack.past).toEqual(snapshot.past);
    expect(stack.future).toEqual(snapshot.future);
});
