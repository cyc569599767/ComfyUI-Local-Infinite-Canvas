/**
 * 记住最后打开的画布。
 *
 * 注意：现在只用来自「返回上一张」之类的显式动作，首页启动不再自动跳进去。
 * 桌面端启动统一停在首页 —— 「关掉重开总是回不到首页」比「少跳一次」更烦，
 * 而且自动跳转会挡掉首页的对话入口。
 *
 * 为什么不塞进 canvas store：那个 store 用 localforage 持久化整个 projects 数组，
 * 把「上次打开的 id」混进去会让每次切换画布都触发整库重写。这里只需要一个短字符串，
 * 单独放 localStorage 更轻，也不会因为 store 结构演进被牵连。
 */
export const LAST_CANVAS_KEY = "infinite-canvas:last_canvas_id";

function safeStorage(): Storage | null {
    try {
        return typeof window === "undefined" ? null : window.localStorage;
    } catch {
        // 隐私模式或存储被禁用时 localStorage 访问会抛错，不能让它影响画布打开。
        return null;
    }
}

export function rememberLastCanvas(projectId: string) {
    const id = String(projectId || "").trim();
    if (!id) return;
    try {
        safeStorage()?.setItem(LAST_CANVAS_KEY, id);
    } catch {
        // 配额满或被拒绝时静默失败：记不住只是少一个便利功能，不该打断使用。
    }
}

export function readLastCanvas(): string {
    try {
        return String(safeStorage()?.getItem(LAST_CANVAS_KEY) || "").trim();
    } catch {
        return "";
    }
}

export function forgetLastCanvas() {
    try {
        safeStorage()?.removeItem(LAST_CANVAS_KEY);
    } catch {
        // 同上，清不掉也无害。
    }
}

/**
 * 判断某条「上次画布」记录还能不能打开。
 *
 * 只有记录存在且对应画布还在时才算数（画布被删除后必须回落到首页，
 * 否则会跳到一个空路由再被重定向，闪一下反而更差）。
 * 首页启动已经不再自动跳转，这个函数留给需要「继续上次」的显式入口。
 */
export function resolveResumeCanvasId(lastId: string, projectIds: string[]): string {
    const id = String(lastId || "").trim();
    if (!id) return "";
    return projectIds.includes(id) ? id : "";
}

/**
 * 侧栏从其它菜单返回时继续最后打开的画布；已在画布区则仍回画布库。
 * 只供显式点击使用，不改变首页启动及 /canvas 的列表路由语义。
 * 异步恢复完成前不使用旧记录，也不能因此清掉有效记录。
 */
export function resolveCanvasMenuPath({ canvasActive, hydrated, lastId, projectIds }: {
    canvasActive: boolean;
    hydrated: boolean;
    lastId: string;
    projectIds: string[];
}): string {
    if (canvasActive || !hydrated) return "/canvas";
    const id = resolveResumeCanvasId(lastId, projectIds);
    return id ? `/canvas/${encodeURIComponent(id)}` : "/canvas";
}

/**
 * 本会话是否已经处理过「自动恢复」。
 *
 * 自动跳转已移除，但标记本身保留：它同时用来表示「用户这次已经主动进过首页」，
 * 未来若加回可选的「启动恢复」开关，可以直接复用，不必再引入一套存储键。
 */
const RESUMED_FLAG = "infinite-canvas:last_canvas_resumed";

export function hasResumedThisSession(): boolean {
    const storage = safeSessionStorage();
    // 拿不到 sessionStorage 就当作已恢复：宁可这次不自动跳转，
    // 也不要在每次进首页时都尝试跳走，把首页入口锁死。
    if (!storage) return true;
    try {
        return storage.getItem(RESUMED_FLAG) === "1";
    } catch {
        return true;
    }
}

export function markResumedThisSession() {
    try {
        safeSessionStorage()?.setItem(RESUMED_FLAG, "1");
    } catch {
        // 存不了就当作已恢复，宁可这次不自动跳转，也不要把首页锁死。
    }
}

function safeSessionStorage(): Storage | null {
    try {
        return typeof window === "undefined" ? null : window.sessionStorage;
    } catch {
        return null;
    }
}
