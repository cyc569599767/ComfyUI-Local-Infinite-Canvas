/** 创作 Agent 的会话、运行态与审批完全独立于画布聊天；只共用模型配置和画布能力。 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createCoalescedJSONStorage, localForageStorage } from "@/lib/localforage-storage";
import { persistChatMessage } from "@/lib/agent-chat-history";
import type { AgentChatMessageItem } from "@/components/agent/agent-chat-message";

export type CreationConversation = {
    id: string;
    projectNodeId: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    messages: AgentChatMessageItem[];
    status: "draft" | "running" | "ready" | "error";
    progress: string;
    lastError?: string;
};

export type CreationRunState = {
    conversationId: string;
    projectNodeId: string;
    step: number;
    startedAt: number;
    phase: "executing" | "waiting_media";
    pendingApproval: { summary: string } | null;
};

type CreationAgentStore = {
    conversations: CreationConversation[];
    hydrated: boolean;
    /** 保存提示和重试状态仅驻留内存，不写入创作历史。 */
    storageError: string | null;
    storageRetrying: boolean;
    retryLocalSave: () => Promise<void>;
    /** 按工作台节点隔离，不能用一个 running 覆盖另一项目。 */
    runs: Record<string, CreationRunState>;
    confirmBeforeApply: boolean;
    setConfirmBeforeApply: (value: boolean) => void;
    setHydrated: (value: boolean) => void;
    conversationFor: (projectNodeId: string) => CreationConversation | null;
    ensureConversation: (projectNodeId: string, title: string) => string;
    appendMessage: (conversationId: string, message: AgentChatMessageItem) => void;
    patchMessage: (conversationId: string, messageId: string, patch: Partial<AgentChatMessageItem>) => void;
    setProgress: (conversationId: string, patch: Pick<CreationConversation, "status" | "progress"> & { lastError?: string }) => void;
    startRun: (conversationId: string, projectNodeId: string) => void;
    bumpStep: (projectNodeId: string) => void;
    setRunPhase: (projectNodeId: string, phase: CreationRunState["phase"]) => void;
    endRun: (projectNodeId: string) => void;
    setPendingApproval: (projectNodeId: string, value: { summary: string } | null) => void;
};

const CREATION_AGENT_STORAGE_KEY = "infinite-canvas:creation_agent_store";
export const CREATION_AGENT_STORAGE_ERROR_EVENT = "creation-agent-storage-error";
type CreationAgentPersistedState = Pick<CreationAgentStore, "conversations" | "confirmBeforeApply">;
const creationAgentStorage = createCoalescedJSONStorage<CreationAgentPersistedState>(localForageStorage, {
    intervalMs: 350,
    equals: (a, b) => a.conversations === b.conversations && a.confirmBeforeApply === b.confirmBeforeApply,
    serialize: (value) => JSON.stringify({
        ...value,
        state: {
            ...value.state,
            conversations: value.state.conversations.map((item) => ({ ...item, messages: item.messages.map(persistChatMessage) })),
        },
    }),
    onError: () => {
        const message = "创作历史本地存储失败，最新内容仍保留在内存中，请勿关闭页面。";
        useCreationAgentStore.setState({ storageError: message });
        console.error(message);
        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent(CREATION_AGENT_STORAGE_ERROR_EVENT, { detail: { message } }));
        }
    },
    onSaved: () => {
        if (useCreationAgentStore.getState().storageError) useCreationAgentStore.setState({ storageError: null });
    },
});

/** 存储问题独立于模型/创作错误；等待超时不取消底层写入或丢弃最新状态。 */
export class CreationStorageError extends Error {
    constructor() { super("本地创作历史尚未保存，已暂停自动推进；请使用仅重试本地保存。"); this.name = "CreationStorageError"; }
}
export function flushCreationAgentStore({ signal, timeoutMs = 15_000 }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
    const saving = creationAgentStorage.flush(CREATION_AGENT_STORAGE_KEY);
    if (!creationAgentStorage.isDirty(CREATION_AGENT_STORAGE_KEY)) return saving;
    return new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            if (error) reject(error); else resolve();
        };
        const abort = () => {
            useCreationAgentStore.setState({ storageError: "创作已停止，本地历史仍在等待保存。请勿关闭页面；保存完成后此提示自动消失。" });
            finish(new DOMException("Canceled", "AbortError"));
        };
        const timer = setTimeout(() => {
            useCreationAgentStore.setState({ storageError: "本地历史保存等待超时，内容仍在内存中。请勿关闭页面，检查存储后重试。" });
            finish(new CreationStorageError());
        }, timeoutMs);
        saving.then(() => {
            // 即使停止了等待，迟到的实际落盘仍由 onSaved 清除提示，不改创作运行状态。
            finish();
        }, () => finish(new CreationStorageError()));
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
    });
}

if (typeof window !== "undefined") {
    // 尽力提交，不承诺页面强关或进程退出时异步存储仍能完成。
    window.addEventListener("pagehide", () => { void flushCreationAgentStore().catch(() => {}); });
}

export const useCreationAgentStore = create<CreationAgentStore>()(
    persist(
        (set, get) => ({
            conversations: [],
            hydrated: false,
            storageError: null,
            storageRetrying: false,
            retryLocalSave: async () => {
                if (get().storageRetrying) return;
                set({ storageRetrying: true });
                try {
                    // 只重试本地持久化；成功提示由最新 dirty 落盘的 onSaved 清除。
                    await flushCreationAgentStore();
                } finally {
                    set({ storageRetrying: false });
                }
            },
            runs: {},
            confirmBeforeApply: false,
            setConfirmBeforeApply: (confirmBeforeApply) => {
                if (!get().hydrated) return;
                set({ confirmBeforeApply });
            },
            setHydrated: (hydrated) => set({ hydrated }),
            conversationFor: (projectNodeId) => get().conversations.find((item) => item.projectNodeId === projectNodeId) || null,
            ensureConversation: (projectNodeId, title) => {
                const existing = get().conversationFor(projectNodeId);
                if (existing) return existing.id;
                const now = Date.now();
                const conversation: CreationConversation = {
                    id: `creation-${now}-${Math.random().toString(36).slice(2, 9)}`,
                    projectNodeId, title: title.trim().slice(0, 80) || "无限创作",
                    createdAt: now, updatedAt: now, messages: [], status: "draft", progress: "",
                };
                // 不按数量截断：仍在后台执行的项目必须始终能找到自己的会话。
                set((state) => ({ conversations: [conversation, ...state.conversations] }));
                return conversation.id;
            },
            appendMessage: (conversationId, message) => set((state) => ({
                conversations: state.conversations.map((item) => item.id === conversationId
                    ? { ...item, updatedAt: Date.now(), messages: [...item.messages, message] } : item),
            })),
            patchMessage: (conversationId, messageId, patch) => set((state) => ({
                conversations: state.conversations.map((item) => item.id === conversationId
                    ? { ...item, updatedAt: Date.now(), messages: item.messages.map((m) => m.id === messageId ? { ...m, ...patch } : m) } : item),
            })),
            setProgress: (conversationId, patch) => set((state) => ({
                conversations: state.conversations.map((item) => item.id === conversationId ? { ...item, ...patch, updatedAt: Date.now() } : item),
            })),
            startRun: (conversationId, projectNodeId) => set((state) => ({
                runs: { ...state.runs, [projectNodeId]: { conversationId, projectNodeId, step: 0, startedAt: Date.now(), phase: "executing", pendingApproval: null } },
            })),
            bumpStep: (projectNodeId) => set((state) => {
                const run = state.runs[projectNodeId];
                return run ? { runs: { ...state.runs, [projectNodeId]: { ...run, step: run.step + 1 } } } : {};
            }),
            setRunPhase: (projectNodeId, phase) => set(state => {
                const run = state.runs[projectNodeId];
                return run && run.phase !== phase ? { runs: { ...state.runs, [projectNodeId]: { ...run, phase } } } : {};
            }),
            endRun: (projectNodeId) => set((state) => {
                const runs = { ...state.runs };
                delete runs[projectNodeId];
                return { runs };
            }),
            setPendingApproval: (projectNodeId, pendingApproval) => set((state) => {
                const run = state.runs[projectNodeId];
                return run ? { runs: { ...state.runs, [projectNodeId]: { ...run, pendingApproval } } } : {};
            }),
        }),
        {
            name: CREATION_AGENT_STORAGE_KEY,
            storage: creationAgentStorage,
            // 热路径只保留引用；真正写入时才过滤运行标识和附件等临时字段。
            partialize: (state) => ({
                conversations: state.conversations,
                confirmBeforeApply: state.confirmBeforeApply,
            }),
            onRehydrateStorage: () => (state) => state?.setHydrated(true),
        },
    ),
);

export function isProjectRunning(projectNodeId: string) {
    return Boolean(useCreationAgentStore.getState().runs[projectNodeId]);
}
