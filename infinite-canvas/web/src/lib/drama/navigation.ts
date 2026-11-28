export const DRAMA_TABS = ["novel", "assets", "h3", "storyboard", "film", "agent"] as const;
export type DramaTab = typeof DRAMA_TABS[number];
const POSITION_KEYS = ["novelChapter", "h3Chapter", "storyboardChapter"] as const;
const ASSET_KINDS = ["characters", "scenes", "props", "audios", "musics"];

/** 只记界面位置，不保存项目正文、配置密钥或任意 URL。网关之间相互隔离。 */
export function dramaNavigationKey(baseUrl: string, projectId?: string): string {
    try {
        const url = new URL(baseUrl);
        if (url.protocol !== "http:" && url.protocol !== "https:") return "";
        const gateway = url.origin + url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
        const prefix = `infinite-canvas:drama-navigation:v1:${encodeURIComponent(gateway)}`;
        return projectId === undefined ? `${prefix}:last` : `${prefix}:project:${encodeURIComponent(projectId)}`;
    } catch { return ""; }
}

export function readDramaTab(value: string | null): DramaTab {
    return DRAMA_TABS.includes(value as DramaTab) ? value as DramaTab : "novel";
}

export function normalizeDramaSearch(search: string): string {
    const input = new URLSearchParams(search);
    const clean = new URLSearchParams({ tab: readDramaTab(input.get("tab")) });
    for (const key of POSITION_KEYS) {
        const value = input.get(key);
        if (value && value.length <= 200) clean.set(key, value);
    }
    const kind = input.get("assetKind");
    if (kind && ASSET_KINDS.includes(kind)) clean.set("assetKind", kind);
    return clean.toString();
}

function read(key: string): string {
    if (!key) return "";
    try { return window.localStorage.getItem(key) || ""; } catch { return ""; }
}

export function readDramaProjectPath(baseUrl: string, projectId: string): string {
    const query = normalizeDramaSearch(read(dramaNavigationKey(baseUrl, projectId)));
    return `/drama/${encodeURIComponent(projectId)}?${query}`;
}

/** 由详情页在 GET 成功后记录，失败地址不能覆盖上次有效项目。 */
export function rememberLastDrama(baseUrl: string, projectId: string, search: string): void {
    const key = dramaNavigationKey(baseUrl);
    if (!key || !projectId) return;
    try {
        window.localStorage.setItem(dramaNavigationKey(baseUrl, projectId), normalizeDramaSearch(search));
        window.localStorage.setItem(key, projectId);
    } catch { /* 位置记忆失败不能中断编辑。 */ }
}

export function forgetLastDrama(baseUrl: string, projectId: string): void {
    const key = dramaNavigationKey(baseUrl);
    if (!key) return;
    try {
        if (read(key) === projectId) window.localStorage.removeItem(key);
        window.localStorage.removeItem(dramaNavigationKey(baseUrl, projectId));
    } catch { /* 存储不可用时仍可显式返回列表。 */ }
}

export function resolveDramaMenuPath({ dramaActive, baseUrl }: { dramaActive: boolean; baseUrl: string }): string {
    if (dramaActive) return "/drama";
    const id = read(dramaNavigationKey(baseUrl));
    return id && id.length <= 200 ? readDramaProjectPath(baseUrl, id) : "/drama";
}

export function resolveDramaSelection(value: string | null, allowed: readonly string[], fallback: string): string {
    return value !== null && allowed.includes(value) ? value : fallback;
}

/** 只认明确不存在；断网/超时不能清掉恢复记录。 */
export function isDramaNotFound(cause: unknown): boolean {
    return Boolean(cause && typeof cause === "object" && "code" in cause && cause.code === "drama_not_found");
}
