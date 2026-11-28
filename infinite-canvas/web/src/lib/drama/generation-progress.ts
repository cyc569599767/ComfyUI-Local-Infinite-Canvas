import type { DramaEngine, DramaGenerateStep, DramaGenerationProgress } from "@/services/api/drama";

export type DramaGenerationState = {
    engine: DramaEngine;
    step: DramaGenerateStep;
    label: string;
    phase: string;
    message: string;
    elapsedMs: number;
    model?: string;
    startedAt: number;
    status: "running" | "succeeded" | "failed" | "stopped";
};

const PHASE_LABELS: Record<string, string> = {
    preparing: "准备中",
    submitting: "提交任务",
    submitted: "任务已提交",
    queued: "排队中",
    loading_model: "加载模型",
    inferencing: "推理中",
    running: "执行中",
    waiting: "等待模型响应",
    reading_output: "读取输出",
    received: "已收到输出",
    parsing: "解析结果",
    retrying: "重试中",
    cloud_request: "请求云端模型",
    h3_batch: "分批编译",
    batch: "分批生成",
    saving: "保存结果",
    completed: "已完成",
    failed: "失败",
    stopped: "已停止",
};

export function generationPhaseLabel(phase: string) {
    return PHASE_LABELS[phase] || phase;
}

export function formatGenerationElapsed(elapsedMs: number) {
    const seconds = Math.floor(Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0) / 1000);
    if (seconds < 60) return `${seconds} 秒`;
    return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

/** 心跳与时间变化不算新日志；队列位置、节点和批次文字变化则应保留。 */
export function generationProgressKey(event: DramaGenerationProgress) {
    return JSON.stringify([event.engine, event.step, event.phase, event.message, event.model, event.promptId, event.nodeId, event.queuePosition]);
}

export function shouldLogGenerationProgress(previousKey: string | undefined, event: DramaGenerationProgress) {
    return !event.heartbeat && previousKey !== generationProgressKey(event);
}

export type DramaActivity = {
    version: 1;
    generation: DramaGenerationState | null;
    log: string[];
    progress: string;
    error: string;
    active: boolean;
    updatedAt: number;
};

export const emptyDramaActivity = (): DramaActivity => ({ version: 1, generation: null, log: [], progress: "", error: "", active: false, updatedAt: 0 });

/** 不包含凭据/query；不同网关下同名项目的日志不能互相覆盖。 */
export function dramaActivityKey(baseUrl: string, projectId: string) {
    try {
        const url = new URL(baseUrl);
        const gateway = url.origin + url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
        return `infinite-canvas:drama-activity:v1:${encodeURIComponent(gateway)}:${encodeURIComponent(projectId)}`;
    } catch { return ""; }
}

const clip = (value: unknown, max = 1200) => typeof value === "string" ? value.slice(0, max) : "";
function normalizeActivity(value: unknown): DramaActivity {
    const empty = emptyDramaActivity();
    if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1) return empty;
    const saved = value as Partial<DramaActivity>;
    const item = saved.generation;
    let generation: DramaGenerationState | null = null;
    if (item && ["local", "cloud"].includes(item.engine) && ["novel", "chapters", "write", "assets", "h3plan", "locks", "storyboard", "h3"].includes(item.step)
        && ["running", "succeeded", "failed", "stopped"].includes(item.status) && Number.isFinite(item.startedAt) && Number.isFinite(item.elapsedMs)) {
        generation = { engine: item.engine, step: item.step, status: item.status, label: clip(item.label, 100), phase: clip(item.phase, 80), message: clip(item.message), model: clip(item.model, 200) || undefined, startedAt: Math.max(0, item.startedAt), elapsedMs: Math.max(0, item.elapsedMs) };
    }
    return { version: 1, generation, log: Array.isArray(saved.log) ? saved.log.filter((line): line is string => typeof line === "string").slice(-200).map((line) => clip(line)) : [], progress: clip(saved.progress), error: clip(saved.error), active: saved.active === true, updatedAt: Number.isFinite(saved.updatedAt) ? Math.max(0, saved.updatedAt!) : 0 };
}

/** 当前请求属于页面生命周期，恢复记录不能假装重新接管后台任务。 */
export function interruptDramaActivity(activity: DramaActivity, at = Date.now()): DramaActivity {
    if (!activity.active && activity.generation?.status !== "running") return activity;
    const notice = "离开或刷新了项目，已停止等待；已完成结果保留，底层推理可能仍在运行。";
    const generation = activity.generation?.status === "running" ? { ...activity.generation, status: "stopped" as const, phase: "stopped", message: notice } : activity.generation;
    return { ...activity, generation, active: false, progress: "上次执行已中断（离开或刷新项目）", updatedAt: at, log: [...activity.log, `[${new Date(at).toLocaleTimeString("zh-CN", { hour12: false })}] ${notice}`].slice(-200) };
}

export function saveDramaActivity(key: string, activity: DramaActivity): void {
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify(normalizeActivity(activity))); } catch { /* 配额/隐私模式不影响生成。 */ }
}

export function readDramaActivity(key: string): DramaActivity {
    if (!key) return emptyDramaActivity();
    try {
        const saved = normalizeActivity(JSON.parse(localStorage.getItem(key) || "null"));
        // 不把离线时间算作生成耗时；崩溃退出时保留最后一次可靠快照。
        const restored = interruptDramaActivity(saved, saved.updatedAt || Date.now());
        if (restored !== saved) saveDramaActivity(key, restored);
        return restored;
    } catch { return emptyDramaActivity(); }
}
