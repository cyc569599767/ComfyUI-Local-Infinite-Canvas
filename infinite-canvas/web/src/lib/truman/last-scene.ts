export const LAST_TRUMAN_SCENE_KEY = "infinite-canvas:last_truman_scene_id";

export function readLastTrumanScene(): string {
    try {
        return typeof window === "undefined" ? "" : (window.localStorage.getItem(LAST_TRUMAN_SCENE_KEY) || "").trim();
    } catch {
        return "";
    }
}

export function rememberLastTrumanScene(sceneId: string): void {
    const id = sceneId.trim();
    if (!id) return;
    try {
        if (typeof window !== "undefined") window.localStorage.setItem(LAST_TRUMAN_SCENE_KEY, id);
    } catch {
        // 记不住最近场景不应影响编辑器使用。
    }
}

export function forgetLastTrumanScene(): void {
    try {
        if (typeof window !== "undefined") window.localStorage.removeItem(LAST_TRUMAN_SCENE_KEY);
    } catch {
        // 存储不可用时，菜单仍会校验场景是否存在。
    }
}

export function resolveTrumanMenuPath({ trumanActive, hydrated, lastId, sceneIds }: {
    trumanActive: boolean;
    hydrated: boolean;
    lastId: string;
    sceneIds: string[];
}): string {
    if (trumanActive || !hydrated) return "/truman";
    const id = lastId.trim();
    return id && sceneIds.includes(id) ? `/truman?scene=${encodeURIComponent(id)}` : "/truman";
}
