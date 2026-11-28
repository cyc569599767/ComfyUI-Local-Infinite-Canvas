import type { HomeAttachment, HomeJob, HomeMessage, HomeSettings } from "@/lib/home-generation";

export type HomeDraft = { prompt: string; attachments: HomeAttachment[] };
export type HomeConversation = {
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    messages: HomeMessage[];
    jobs: HomeJob[];
    settings: HomeSettings;
    draft: HomeDraft;
};

export type HomeConversationState = {
    conversations: HomeConversation[];
    activeConversationId: string;
    messages: HomeMessage[];
    jobs: HomeJob[];
    settings: HomeSettings;
    draft: HomeDraft;
};

export function homeConversationTitle(messages: HomeMessage[]): string {
    return Array.from(messages.find((message) => message.role === "user" && message.content.trim())?.content.trim() || "").slice(0, 40).join("");
}

export function homeConversationHasContent(conversation: Pick<HomeConversation, "messages" | "jobs" | "draft">): boolean {
    return Boolean(conversation.messages.length || conversation.jobs.length || conversation.draft.prompt.trim() || conversation.draft.attachments.length);
}

export function currentHomeConversation(state: HomeConversationState): HomeConversation {
    const previous = state.conversations.find((conversation) => conversation.id === state.activeConversationId);
    const dates = [...state.messages.map((message) => message.createdAt), ...state.jobs.map((job) => job.createdAt)]
        .filter((date) => Number.isFinite(Date.parse(date))).sort();
    const createdAt = previous?.createdAt || dates[0] || "1970-01-01T00:00:00.000Z";
    return {
        id: state.activeConversationId,
        title: homeConversationTitle(state.messages),
        createdAt,
        updatedAt: previous?.updatedAt || dates.at(-1) || createdAt,
        messages: state.messages,
        jobs: state.jobs,
        settings: state.settings,
        draft: state.draft,
    };
}

// 顶层工作副本始终覆盖同 ID 的快照；查看历史不生成时间或修改源数组。
export function homeConversationList(state: HomeConversationState): HomeConversation[] {
    const conversations = new Map(state.conversations.map((conversation) => [conversation.id, conversation]));
    if (state.activeConversationId) conversations.set(state.activeConversationId, currentHomeConversation(state));
    return [...conversations.values()].filter(homeConversationHasContent)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
}
