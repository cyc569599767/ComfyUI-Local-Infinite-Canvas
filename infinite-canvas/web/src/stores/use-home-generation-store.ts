import { create } from "zustand";
import { persist, type PersistStorage } from "zustand/middleware";
import { nanoid } from "nanoid";

import { LOCAL_GATEWAY_ORIGIN } from "@/constant/app-mode";
import { localForageStorage } from "@/lib/localforage-storage";
import { buildHomeChatMessages, homeChatReply } from "@/lib/home-chat-presentation";
import { currentHomeConversation, homeConversationHasContent, homeConversationList, homeConversationTitle, type HomeConversation, type HomeConversationState, type HomeDraft } from "@/lib/home-conversations";
import { DEFAULT_HOME_SETTINGS, findHomeOutput, homeGenerationConfig, homeJobIsActive, homeModelValue, homeReferences, readHomeAgentResponse, recoverHomeJobs, recoverHomeMessages, snapshotHomeSettings, validateHomeRequest, type HomeAttachment, type HomeJob, type HomeMessage, type HomeSettings, type HomeStep } from "@/lib/home-generation";
import { HOME_VIDEO_VISUAL_NOTICE, prepareHomeAttachments, type HomeAgentAttachment } from "@/lib/home-agent-media";
import { requestEdit, requestGeneration } from "@/services/api/image";
import { bindStepProgress, unbindStepProgress } from "@/services/api/step-progress";
import { cancelVideoGenerationTask, createVideoGenerationTask, storeGeneratedVideo, waitForVideoGenerationTask, type VideoGenerationTask } from "@/services/api/video";
import { uploadImage } from "@/services/image-storage";
import { flushAssetPersistence, useAssetStore } from "@/stores/use-asset-store";
import { activePromptCloudApi, type AiConfig } from "@/stores/use-config-store";

export type { HomeAttachment, HomeJob, HomeMessage, HomeSettings, HomeStep } from "@/lib/home-generation";
export type { HomeConversation, HomeDraft } from "@/lib/home-conversations";
export { homeConversationList } from "@/lib/home-conversations";

type HomeState = HomeConversationState & {
    hydrated: boolean;
    busy: boolean;
    persistenceError: string | null;
    newConversation: () => boolean;
    selectConversation: (id: string) => boolean;
    setDraft: (patch: Partial<HomeDraft>) => void;
    setSettings: (patch: Partial<HomeSettings>) => void;
    submit: (prompt: string, attachments: HomeAttachment[], config: AiConfig) => Promise<void>;
    stop: () => void;
    resume: (config: AiConfig) => Promise<void>;
    clearMessages: () => void;
};
type HomeSavedState = HomeConversationState;
type Run = { conversationId: string; jobId: string; assistantId: string; controller: AbortController; config: AiConfig; originalConfig: AiConfig; task?: VideoGenerationTask; cancel?: Promise<void> };

// 生命周期属于模块，不属于首页组件；路由切换不影响请求和轮询。
let activeRun: Run | null = null;
let resumePending = false;
let writeQueue = Promise.resolve();
let writeError: unknown;
let hydrationError: unknown;

const homeStorage: PersistStorage<HomeSavedState> = {
    getItem: async (name) => {
        const value = await localForageStorage.getItem(name);
        return value ? JSON.parse(value) : null;
    },
    setItem: (name, value) => {
        const serialized = JSON.stringify(value);
        writeQueue = writeQueue.then(async () => {
            try {
                await localForageStorage.setItem(name, serialized);
                writeError = undefined;
                if (useHomeGenerationStore.getState().persistenceError) useHomeGenerationStore.setState({ persistenceError: null });
            } catch (error) {
                writeError = error;
                const message = "首页会话未能保存，请检查本地存储空间后重试。";
                if (useHomeGenerationStore.getState().persistenceError !== message) useHomeGenerationStore.setState({ persistenceError: message });
            }
        });
        return writeQueue;
    },
    removeItem: (name) => localForageStorage.removeItem(name),
};

async function flushHomePersistence() {
    await writeQueue;
    if (writeError) throw writeError;
}

function withoutMediaUrls(text: string) {
    return text.replace(/blob:[^\s<>"']+/g, "[临时素材地址]").replace(/data:[^\s<>"']+/g, "[素材数据]");
}

function safeText(value: string, config: AiConfig) {
    let text = withoutMediaUrls(value);
    const secrets = [config.apiKey, config.promptCloudApiKey, ...(config.channels || []).map((channel) => channel.apiKey), ...(config.promptCloudApis || []).map((api) => api.apiKey)].filter((key): key is string => Boolean(key && key !== "local"));
    for (const key of secrets) text = text.split(key).join("[已隐藏密钥]").split(encodeURIComponent(key)).join("[已隐藏密钥]");
    return text;
}

function errorText(error: unknown, config: AiConfig) {
    return safeText(error instanceof Error ? error.message : typeof error === "string" ? error : "请求失败，请检查本地网关。", config);
}

function savedStep(step: HomeStep): HomeStep {
    return { id: withoutMediaUrls(step.id), kind: step.kind, title: withoutMediaUrls(step.title), status: step.status, startedAt: step.startedAt, ...(step.detail !== undefined ? { detail: withoutMediaUrls(step.detail) } : {}), ...(step.finishedAt ? { finishedAt: step.finishedAt } : {}) };
}

function savedAttachment(item: HomeAttachment): HomeAttachment {
    return { id: withoutMediaUrls(item.id), kind: item.kind, name: withoutMediaUrls(item.name), url: "", ...(item.storageKey ? { storageKey: withoutMediaUrls(item.storageKey) } : {}), ...(item.mimeType ? { mimeType: withoutMediaUrls(item.mimeType) } : {}) };
}

function savedContent(state: Pick<HomeSavedState, "settings" | "messages" | "jobs" | "draft">) {
    return {
        settings: snapshotHomeSettings(state.settings),
        draft: { prompt: withoutMediaUrls(state.draft.prompt), attachments: state.draft.attachments.map(savedAttachment) },
        messages: state.messages.map((message) => ({
            id: withoutMediaUrls(message.id), role: message.role, content: withoutMediaUrls(message.content), createdAt: message.createdAt,
            ...(message.jobId ? { jobId: withoutMediaUrls(message.jobId) } : {}),
            ...(message.prompt !== undefined ? { prompt: withoutMediaUrls(message.prompt) } : {}),
            ...(message.assetIds ? { assetIds: message.assetIds.map(withoutMediaUrls) } : {}),
            ...(message.steps ? { steps: message.steps.map(savedStep) } : {}),
            ...(message.attachments ? { attachments: message.attachments.map(savedAttachment) } : {}),
        })),
        jobs: state.jobs.map((job) => ({
            id: withoutMediaUrls(job.id), prompt: withoutMediaUrls(job.prompt), settings: snapshotHomeSettings(job.settings), status: job.status, createdAt: job.createdAt, assetIds: job.assetIds.map(withoutMediaUrls),
            ...(job.error ? { error: withoutMediaUrls(job.error) } : {}),
            ...(job.detail ? { detail: withoutMediaUrls(job.detail) } : {}),
            ...(job.task ? { task: { id: withoutMediaUrls(job.task.id), provider: job.task.provider, model: withoutMediaUrls(job.task.model) } } : {}),
        })),
    };
}

function savedConversation(conversation: HomeConversation): HomeConversation {
    return {
        id: withoutMediaUrls(conversation.id), title: withoutMediaUrls(homeConversationTitle(conversation.messages)),
        createdAt: conversation.createdAt, updatedAt: conversation.updatedAt, ...savedContent(conversation),
    };
}

function savedState(state: HomeSavedState): HomeSavedState {
    const current = currentHomeConversation(state);
    return {
        ...savedContent(state), activeConversationId: withoutMediaUrls(state.activeConversationId),
        conversations: [...homeConversationList(state).filter((conversation) => conversation.id !== state.activeConversationId), current].map(savedConversation),
    };
}

function changeContent(state: HomeState, patch: Partial<Pick<HomeState, "messages" | "jobs" | "settings" | "draft">>): Partial<HomeState> {
    const conversation = currentHomeConversation({ ...state, ...patch });
    const now = new Date().toISOString();
    if (!state.conversations.some((item) => item.id === state.activeConversationId)) conversation.createdAt = now;
    conversation.updatedAt = now;
    return { ...patch, conversations: [...state.conversations.filter((item) => item.id !== state.activeConversationId), conversation] };
}

function restoredState(saved: Partial<HomeSavedState>, version = 2): HomeSavedState {
    const restore = (value: Partial<Pick<HomeConversation, "settings" | "jobs" | "messages" | "draft">>) => {
        const jobs = Array.isArray(value.jobs) ? recoverHomeJobs(value.jobs) : [];
        return savedContent({
            settings: snapshotHomeSettings({ ...DEFAULT_HOME_SETTINGS, ...value.settings, ...(version === 0 ? { kind: "chat" as const } : {}) }),
            jobs,
            messages: Array.isArray(value.messages) ? recoverHomeMessages(value.messages, jobs) : [],
            draft: { prompt: value.draft?.prompt || "", attachments: Array.isArray(value.draft?.attachments) ? value.draft.attachments : [] },
        });
    };
    const conversations = (Array.isArray(saved.conversations) ? saved.conversations : []).map((conversation) => savedConversation({ ...conversation, ...restore(conversation) }));
    const activeConversationId = saved.activeConversationId || nanoid();
    const active = conversations.find((conversation) => conversation.id === activeConversationId);
    const content = restore({ ...active, ...saved });
    const state = { ...content, conversations, activeConversationId };
    return savedState(state);
}

function canChangeConversation(state: HomeState) {
    return state.hydrated && !hydrationError && !activeRun && !resumePending && !state.busy && !state.jobs.some(homeJobIsActive);
}

function blankConversation(): HomeConversation {
    const now = new Date().toISOString();
    return { id: nanoid(), title: "", createdAt: now, updatedAt: now, settings: { ...DEFAULT_HOME_SETTINGS }, messages: [], jobs: [], draft: { prompt: "", attachments: [] } };
}

function newConversation(): boolean {
    const state = useHomeGenerationStore.getState();
    if (!canChangeConversation(state)) return false;
    if (!homeConversationHasContent(state)) {
        if (JSON.stringify(state.settings) !== JSON.stringify(DEFAULT_HOME_SETTINGS)) state.setSettings({ ...DEFAULT_HOME_SETTINGS });
        return true;
    }
    const next = blankConversation();
    useHomeGenerationStore.setState({
        conversations: [...homeConversationList(state), next], activeConversationId: next.id,
        messages: next.messages, jobs: next.jobs, settings: next.settings, draft: next.draft,
    });
    return true;
}

function selectConversation(id: string): boolean {
    const state = useHomeGenerationStore.getState();
    if (!canChangeConversation(state)) return false;
    if (id === state.activeConversationId) return true;
    const conversations = homeConversationList(state);
    const next = conversations.find((conversation) => conversation.id === id);
    if (!next) return false;
    // 仅当前工作副本会被 resume 轮询；归档中的旧视频等待该会话被选中。
    useHomeGenerationStore.setState({
        conversations, activeConversationId: next.id,
        messages: next.messages, jobs: next.jobs, settings: snapshotHomeSettings(next.settings), draft: { prompt: next.draft.prompt, attachments: [...next.draft.attachments] },
    });
    return true;
}

function updateJob(id: string, patch: Partial<HomeJob>) {
    useHomeGenerationStore.setState((state) => changeContent(state, { jobs: state.jobs.map((job) => job.id === id ? { ...job, ...patch } : job) }));
}

function updateMessage(id: string, patch: Partial<HomeMessage>) {
    useHomeGenerationStore.setState((state) => changeContent(state, { messages: state.messages.map((message) => message.id === id ? { ...message, ...patch } : message) }));
}

function assistantForJob(job: HomeJob): string {
    const messages = useHomeGenerationStore.getState().messages;
    const existing = messages.find((message) => message.role === "assistant" && message.jobId === job.id);
    if (existing) return existing.id;
    const id = nanoid();
    useHomeGenerationStore.setState((state) => changeContent(state, { messages: [...messages, { id, role: "assistant" as const, content: "", createdAt: new Date().toISOString(), jobId: job.id, ...(job.task ? { prompt: job.prompt } : {}), steps: [], assetIds: [...job.assetIds] }] }));
    return id;
}

function appendReply(run: Run, text: string) {
    if (run.conversationId !== useHomeGenerationStore.getState().activeConversationId) return;
    const content = useHomeGenerationStore.getState().messages.find((message) => message.id === run.assistantId)?.content || "";
    if (!content.split(/\n\s*\n/).some(paragraph => paragraph.trim() === text.trim())) updateMessage(run.assistantId, { content: [content, text].filter(Boolean).join("\n\n") });
}

function upsertStep(run: Run, step: HomeStep) {
    if (run.controller.signal.aborted || run.conversationId !== useHomeGenerationStore.getState().activeConversationId) return;
    const clean = { ...savedStep(step), id: safeText(step.id, run.originalConfig), title: safeText(step.title, run.originalConfig), ...(step.detail !== undefined ? { detail: safeText(step.detail, run.originalConfig) } : {}) };
    useHomeGenerationStore.setState((state) => changeContent(state, { messages: state.messages.map((message) => {
        if (message.id !== run.assistantId) return message;
        const steps = [...(message.steps || [])];
        const index = steps.findIndex((item) => item.id === clean.id);
        if (index >= 0) steps[index] = clean; else steps.push(clean);
        return { ...message, steps };
    }) }));
}

function localStep(run: Run, key: string, title: string, status: HomeStep["status"], detail?: string) {
    const id = `local:${key}`;
    const existing = useHomeGenerationStore.getState().messages.find((message) => message.id === run.assistantId)?.steps?.find((step) => step.id === id);
    const startedAt = existing && !(status === "running" && existing.status !== "running") ? existing.startedAt : new Date().toISOString();
    upsertStep(run, { id, kind: "tool", title, status, startedAt, ...(detail ? { detail } : {}), ...(status !== "running" ? { finishedAt: new Date().toISOString() } : {}) });
}

function closeActiveSteps(run: Run, status: "failed" | "cancelled", detail: string, agentOnly = false) {
    if (run.conversationId !== useHomeGenerationStore.getState().activeConversationId) return;
    const message = useHomeGenerationStore.getState().messages.find((item) => item.id === run.assistantId);
    if (!message?.steps) return;
    updateMessage(run.assistantId, { steps: message.steps.map((step) => step.status === "running" && (!agentOnly || step.id.startsWith("agent:")) ? { ...step, status, detail, finishedAt: new Date().toISOString() } : step) });
}

function throwIfStopped(run: Run) {
    if (run.controller.signal.aborted || run.conversationId !== useHomeGenerationStore.getState().activeConversationId) throw new DOMException("用户停止了请求", "AbortError");
}

function waitForAssets(signal: AbortSignal) {
    if (signal.aborted) return Promise.reject(new DOMException("用户停止了请求", "AbortError"));
    if (useAssetStore.getState().hydrated) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
        const finish = () => { unsubscribe(); signal.removeEventListener("abort", abort); };
        const abort = () => { finish(); reject(new DOMException("用户停止了请求", "AbortError")); };
        const unsubscribe = useAssetStore.subscribe((state) => { if (state.hydrated) { finish(); resolve(); } });
        signal.addEventListener("abort", abort, { once: true });
        if (useAssetStore.getState().hydrated) { finish(); resolve(); }
    });
}

function historyForAgent(prompt: string, config: AiConfig) {
    const state = useHomeGenerationStore.getState();
    const history = buildHomeChatMessages(state.messages, state.jobs).slice(-20).map((message) => ({
        role: message.role,
        // 不再从 job.prompt 推测编译结果：旧任务该字段可能只是用户的初始需求。
        content: safeText(message.role === "assistant" && message.prompt
            ? `${homeChatReply(message.content, message.prompt).slice(0, 1800)}\n本轮输出提示词（仅文本上下文，不代表当前已提供参考素材）：${message.prompt.slice(0, 6000)}`
            : message.content, config),
    }));
    let remaining = Math.max(0, 16000 - prompt.length);
    const selected: Array<{ role: HomeMessage["role"]; content: string }> = [];
    for (const message of history.reverse()) {
        const content = message.content.slice(0, Math.min(8000, remaining)).trim();
        if (!content) continue;
        selected.unshift({ role: message.role, content });
        remaining -= content.length;
    }
    return selected;
}

async function askHomeAgent(prompt: string, settings: HomeSettings, attachments: HomeAgentAttachment[], config: AiConfig, history: ReturnType<typeof historyForAgent>, run: Run) {
    const engine = config.promptApiEngine === "cloud" ? "cloud" : "local";
    const cloudApi = engine === "cloud" ? activePromptCloudApi(config) : null;
    if (engine === "cloud" && (!cloudApi?.baseUrl.trim() || !cloudApi.apiKey.trim() || !cloudApi.model.trim())) throw new Error("已选择云端 Agent，但当前云端 API 地址、密钥或模型未配置完整。请先完成配置，不会自动切换到本地。");
    const response = await fetch(`${LOCAL_GATEWAY_ORIGIN}/api/home/agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
        body: JSON.stringify({ prompt, settings, history, attachments, engine, ...(cloudApi ? { cloudApi } : {}) }),
        signal: run.controller.signal,
    });
    const result = await readHomeAgentResponse(response, run.controller.signal, (step) => upsertStep(run, { ...step, id: `agent:${step.id}` }));
    return { reply: safeText(result.reply, config), generate: settings.kind !== "chat" && result.generate, prompt: safeText(result.prompt, config) };
}

async function persistAssets(ids: string[]) {
    await flushAssetPersistence();
    const options = useAssetStore.persist.getOptions();
    const stored = options.name ? await options.storage?.getItem(options.name) : null;
    if (!stored || ids.some((id) => !stored.state.assets.some((asset) => asset.id === id))) throw new Error("产物已生成，但资产目录未能保存，请检查本地存储空间。");
}

async function archiveImage(job: HomeJob, outputIndex: number, input: string, run: Run) {
    await waitForAssets(run.controller.signal);
    const existing = findHomeOutput(useAssetStore.getState().assets, job.id, outputIndex);
    if (existing) return existing.id;
    const image = await uploadImage(input, { signal: run.controller.signal });
    throwIfStopped(run);
    if (!image.storageKey || !image.bytes) throw new Error("图片已生成，但未能保存到本地文件存储。");
    const duplicate = findHomeOutput(useAssetStore.getState().assets, job.id, outputIndex);
    if (duplicate) return duplicate.id;
    return useAssetStore.getState().addAsset({
        kind: "image", title: job.prompt.slice(0, 60), coverUrl: image.url, tags: ["AI生成"], source: "home-agent",
        metadata: { generationId: job.id, outputIndex, prompt: job.prompt, model: homeModelValue(job.settings), settings: snapshotHomeSettings(job.settings) },
        data: { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType },
    });
}

function samplingProgress(run: Run, { step, total }: { step: number; total: number }) {
    if (run.controller.signal.aborted || run.conversationId !== useHomeGenerationStore.getState().activeConversationId || !Number.isFinite(step) || !Number.isFinite(total) || total <= 0 || step < 0) return;
    localStep(run, "submit", "提交生成请求", "completed", "已收到真实采样进度。");
    const detail = `采样步骤 ${Math.min(step, total)}/${total}`;
    localStep(run, "sampling", "模型采样", "running", detail);
    updateJob(run.jobId, { status: "running", detail });
}

function completeSampling(run: Run) {
    const step = useHomeGenerationStore.getState().messages.find((message) => message.id === run.assistantId)?.steps?.find((item) => item.id === "local:sampling");
    if (step?.status === "running") localStep(run, "sampling", "模型采样", "completed", "已收到生成产物。");
}

async function completeAssets(job: HomeJob, run: Run, assetIds: string[], reply: string) {
    updateJob(job.id, { assetIds });
    updateMessage(run.assistantId, { assetIds });
    await persistAssets(assetIds);
    throwIfStopped(run);
    localStep(run, "archive", "写入资产库", "completed", "文件与资产目录已保存。");
    closeActiveSteps(run, "cancelled", "本轮已结束，该步骤未收到完成确认。");
    updateJob(job.id, { status: "completed", error: undefined, detail: reply });
    // The output section owns the archive confirmation; do not repeat it in prose.
    await flushHomePersistence();
}

async function finishVideo(job: HomeJob, run: Run) {
    if (job.settings.kind !== "video" || !run.task) throw new Error("视频任务编号或类型无效，未重新采样。");
    await waitForAssets(run.controller.signal);
    let assetId = findHomeOutput(useAssetStore.getState().assets, job.id, 0)?.id;
    if (!assetId) {
        updateJob(job.id, { detail: "正在查询远端任务状态。" });
        localStep(run, "poll", "查询视频任务", "running");
        const result = await waitForVideoGenerationTask(run.config, run.task, { signal: run.controller.signal, onSteps: (progress) => samplingProgress(run, progress) });
        throwIfStopped(run);
        if (!result?.url && !result?.blob?.size) throw new Error("视频任务没有返回有效产物。");
        localStep(run, "poll", "查询视频任务", "completed", "远端已返回完整视频。");
        completeSampling(run);
        updateJob(job.id, { detail: "视频已生成，正在保存到资产库。" });
        localStep(run, "archive", "写入资产库", "running");
        const media = await storeGeneratedVideo(result);
        throwIfStopped(run);
        if (!media.storageKey || !media.bytes || !media.mimeType.startsWith("video/")) throw new Error("视频已生成，但未能保存有效视频文件到本地存储。");
        assetId = findHomeOutput(useAssetStore.getState().assets, job.id, 0)?.id || useAssetStore.getState().addAsset({
            kind: "video", title: job.prompt.slice(0, 60), coverUrl: "", tags: ["AI生成"], source: "home-agent",
            metadata: { generationId: job.id, outputIndex: 0, prompt: job.prompt, model: homeModelValue(job.settings), settings: snapshotHomeSettings(job.settings) },
            data: { url: media.url, storageKey: media.storageKey, width: media.width || Number(run.config.size.split("x")[0]), height: media.height || Number(run.config.size.split("x")[1]), bytes: media.bytes, mimeType: media.mimeType },
        });
    } else localStep(run, "archive", "写入资产库", "running", "正在确认已有资产目录，避免重复写入。");
    await completeAssets(job, run, [assetId], "视频已生成并保存到资产库。");
}

async function cancelRunTask(run: Run) {
    if (!run.task) return;
    run.cancel ??= cancelVideoGenerationTask(run.config, run.task).then(() => undefined);
    await run.cancel;
}

async function failRun(run: Run, error: unknown) {
    if (run.conversationId !== useHomeGenerationStore.getState().activeConversationId) return;
    if (run.controller.signal.reason === "user-stop") {
        closeActiveSteps(run, "cancelled", "已停止本次请求。");
        try {
            await cancelRunTask(run);
            updateJob(run.jobId, { status: "cancelled", detail: "已停止；已有产物会保留在资产库。" });
            appendReply(run, "已停止本次请求。");
        } catch (cancelError) {
            const message = `远端取消未确认：${errorText(cancelError, run.originalConfig)}。任务可能仍在运行，请检查网关。`;
            updateJob(run.jobId, { status: "failed", error: message, detail: "取消失败" });
            appendReply(run, message);
        }
    } else {
        const message = errorText(error, run.originalConfig);
        closeActiveSteps(run, "failed", message);
        updateJob(run.jobId, { status: "failed", error: message, detail: "请求失败，未自动重新采样。" });
        appendReply(run, message);
    }
}

async function submit(prompt: string, attachments: HomeAttachment[], config: AiConfig) {
    const state = useHomeGenerationStore.getState();
    if (activeRun || resumePending || state.busy) return;
    if (!state.hydrated || hydrationError) throw new Error("首页历史尚未成功加载，请刷新后再试。");
    if (writeError || state.persistenceError) throw new Error("首页会话未能保存，请检查本地存储空间后重试。");
    if (state.jobs.some(homeJobIsActive)) throw new Error("有刷新前的视频任务等待恢复，请先恢复或停止该任务。");
    const text = prompt.trim();
    if (!text) throw new Error("请输入创作需求。");
    if (text.length > 6000) throw new Error("创作需求请控制在 6000 字符以内。");
    const settings = snapshotHomeSettings(state.settings);
    let refs: HomeAttachment[] = attachments.map((item) => ({ id: safeText(item.id, config), kind: item.kind, name: safeText(item.name, config), url: item.url, storageKey: item.storageKey ? safeText(item.storageKey, config) : undefined, mimeType: item.mimeType ? safeText(item.mimeType, config) : undefined }));
    const validation = validateHomeRequest(settings, refs);
    if (validation) throw new Error(validation);
    const history = historyForAgent(text, config);
    const id = nanoid();
    const userId = nanoid();
    const assistantId = nanoid();
    const createdAt = new Date().toISOString();
    const job: HomeJob = { id, prompt: "", settings, status: "planning", createdAt, assetIds: [], detail: "正在理解需求。" };
    // 普通对话从不构建生成配置，避免落到图片模型默认分支。
    const run: Run = { conversationId: state.activeConversationId, jobId: id, assistantId, controller: new AbortController(), config, originalConfig: config };
    activeRun = run;
    useHomeGenerationStore.setState({ busy: true, ...changeContent(state, { jobs: [job, ...state.jobs], messages: [...state.messages,
        { id: userId, role: "user", content: safeText(text, config), createdAt, jobId: id, attachments: refs },
        { id: assistantId, role: "assistant", content: settings.kind === "chat" && refs.some((item) => item.kind === "video") ? HOME_VIDEO_VISUAL_NOTICE : "", createdAt, jobId: id, steps: [], assetIds: [] },
    ] as HomeMessage[] }) });
    try {
        await flushHomePersistence();
        throwIfStopped(run);
        let agentAttachments: HomeAgentAttachment[] = [];
        if (refs.length) {
            localStep(run, "attachments", "准备输入素材", "running", settings.kind === "chat" ? "读取真实图片或抽样视频画面。" : "保存参考素材，仅向 Agent 提供素材名称。");
            const prepared = await prepareHomeAttachments(settings, refs, run.controller.signal);
            throwIfStopped(run);
            refs = prepared.attachments.map((item) => ({ ...item, name: safeText(item.name, config) }));
            agentAttachments = prepared.agentAttachments;
            updateMessage(userId, { attachments: refs });
            await flushHomePersistence();
            localStep(run, "attachments", "准备输入素材", "completed", settings.kind === "chat" && refs.some((item) => item.kind === "video") ? HOME_VIDEO_VISUAL_NOTICE : "输入素材已就绪。");
        }
        localStep(run, "agent", "请求 Agent", "running");
        const plan = await askHomeAgent(text, settings, agentAttachments, config, history, run);
        throwIfStopped(run);
        localStep(run, "agent", "请求 Agent", "completed");
        closeActiveSteps(run, "cancelled", "Agent 已返回结果，但未确认此步骤完成。", true);
        const reply = homeChatReply(plan.reply, plan.prompt);
        const notice = settings.kind === "chat" && refs.some((item) => item.kind === "video") && !reply.includes(HOME_VIDEO_VISUAL_NOTICE) ? HOME_VIDEO_VISUAL_NOTICE : "";
        updateMessage(assistantId, { content: [reply, notice].filter(Boolean).join("\n\n"), prompt: plan.prompt });
        job.prompt = plan.prompt;
        updateJob(id, { prompt: plan.prompt });
        // 即使服务端恶意返回 generate=true，也不能让 chat 触发任何采样。
        if (settings.kind === "chat" || !plan.generate) {
            updateJob(id, { status: "completed", detail: "Agent 已回复，本轮未启动生成。" });
            await flushHomePersistence();
            return;
        }
        run.config = homeGenerationConfig(config, settings, refs);
        updateJob(id, { status: "queued", detail: "正在提交本地生成请求。" });
        await flushHomePersistence();
        throwIfStopped(run);
        const references = homeReferences(refs);
        localStep(run, "submit", "提交生成请求", "running");
        if (settings.kind === "video") {
            // 提交阶段保留迟到的远端 ID，停止后仍要落盘并显式取消。
            run.task = await createVideoGenerationTask(run.config, job.prompt, references.images, { videos: references.videos, audios: references.audios });
            updateJob(id, { task: { id: run.task.id, provider: run.task.provider, model: run.task.model }, detail: "视频任务已提交，等待远端状态。" });
            await flushHomePersistence();
            throwIfStopped(run);
            localStep(run, "submit", "提交生成请求", "completed", "视频任务编号已保存。");
            await finishVideo(job, run);
        } else if (settings.kind === "image") {
            bindStepProgress(run.controller.signal, (progress) => samplingProgress(run, progress));
            const result = references.images.length
                ? await requestEdit(run.config, job.prompt, references.images, { signal: run.controller.signal })
                : await requestGeneration(run.config, job.prompt, { signal: run.controller.signal });
            unbindStepProgress(run.controller.signal);
            throwIfStopped(run);
            if (!result?.length || result.some((image) => !image.dataUrl)) throw new Error("图片生成没有返回有效产物。");
            localStep(run, "submit", "提交生成请求", "completed", "图像请求已返回有效产物。");
            completeSampling(run);
            updateJob(id, { detail: "图片已生成，正在保存到资产库。" });
            localStep(run, "archive", "写入资产库", "running");
            const assetIds: string[] = [];
            for (const [index, image] of result.entries()) {
                assetIds.push(await archiveImage(job, index, image.dataUrl, run));
                updateJob(id, { assetIds: [...assetIds] });
                updateMessage(assistantId, { assetIds: [...assetIds] });
            }
            await completeAssets(job, run, assetIds, `已生成 ${assetIds.length} 张图片并保存到资产库。`);
        }
    } catch (error) { await failRun(run, error); }
    finally {
        unbindStepProgress(run.controller.signal);
        if (activeRun === run) activeRun = null;
        useHomeGenerationStore.setState({ busy: false });
    }
}

async function resume(config: AiConfig) {
    const state = useHomeGenerationStore.getState();
    if (activeRun || resumePending || state.busy || !state.hydrated || hydrationError || !state.jobs.some(homeJobIsActive)) return;
    const conversationId = state.activeConversationId;
    resumePending = true;
    useHomeGenerationStore.setState({ busy: true });
    try {
        const jobs = recoverHomeJobs(state.jobs);
        useHomeGenerationStore.setState((current) => changeContent(current, { jobs, messages: recoverHomeMessages(current.messages, jobs) }));
        for (const job of jobs.filter(homeJobIsActive).reverse()) {
            if (!resumePending || useHomeGenerationStore.getState().activeConversationId !== conversationId) break;
            if (job.settings.kind !== "video" || !job.task) continue;
            const run: Run = { conversationId, jobId: job.id, assistantId: assistantForJob(job), controller: new AbortController(), config: homeGenerationConfig(config, job.settings), originalConfig: config, task: job.task };
            activeRun = run;
            try { await finishVideo(job, run); } catch (error) { await failRun(run, error); }
            finally { if (activeRun === run) activeRun = null; }
        }
    } finally { resumePending = false; useHomeGenerationStore.setState({ busy: false }); }
}

function stop() {
    resumePending = false;
    if (activeRun) {
        const run = activeRun;
        updateJob(run.jobId, { detail: "正在停止请求并取消远端任务。" });
        run.controller.abort("user-stop");
        closeActiveSteps(run, "cancelled", "已停止本次请求。");
        void cancelRunTask(run).catch(() => undefined);
        return;
    }
    const pending = useHomeGenerationStore.getState().jobs.filter(homeJobIsActive);
    if (!pending.length) return;
    useHomeGenerationStore.setState({ busy: true });
    void (async () => {
        try {
            for (const job of pending) {
                const localConfig = job.settings.kind === "chat" ? {} as AiConfig : homeGenerationConfig({} as AiConfig, job.settings);
                const run: Run = { conversationId: useHomeGenerationStore.getState().activeConversationId, jobId: job.id, assistantId: assistantForJob(job), controller: new AbortController(), config: localConfig, originalConfig: localConfig, ...(job.settings.kind === "video" ? { task: job.task } : {}) };
                activeRun = run;
                run.controller.abort("user-stop");
                await failRun(run, new DOMException("用户停止了请求", "AbortError"));
            }
        } finally { activeRun = null; useHomeGenerationStore.setState({ busy: false }); }
    })();
}

export const useHomeGenerationStore = create<HomeState>()(
    persist<HomeState, [], [], HomeSavedState>(
        (set) => {
            const initial = blankConversation();
            return {
                hydrated: false,
                settings: initial.settings,
                messages: [], jobs: [], busy: false, persistenceError: null,
                activeConversationId: initial.id, conversations: [initial], draft: initial.draft,
                setSettings: (patch) => set((state) => changeContent(state, { settings: snapshotHomeSettings({ ...state.settings, ...patch }) })),
                setDraft: (patch) => set((state) => changeContent(state, { draft: {
                    prompt: patch.prompt ?? state.draft.prompt,
                    attachments: patch.attachments ? patch.attachments.map((item) => ({ id: item.id, kind: item.kind, name: item.name, url: item.url, ...(item.storageKey ? { storageKey: item.storageKey } : {}), ...(item.mimeType ? { mimeType: item.mimeType } : {}) })) : state.draft.attachments,
                } })),
                submit, stop, resume, newConversation, selectConversation,
                clearMessages: () => { newConversation(); },
            };
        },
        {
            name: "infinite-canvas:home_generation",
            version: 2,
            storage: homeStorage,
            partialize: savedState,
            migrate: (saved, version) => restoredState(saved as Partial<HomeSavedState>, version),
            merge: (saved, current) => saved ? { ...current, ...restoredState(saved as Partial<HomeSavedState>), busy: false, persistenceError: null } : current,
            onRehydrateStorage: () => (_state, error) => {
                hydrationError = error;
                if (!error) queueMicrotask(() => useHomeGenerationStore.setState({ hydrated: true }));
            },
        },
    ),
);
