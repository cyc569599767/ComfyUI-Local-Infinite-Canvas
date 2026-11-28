import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const composer = read("pages/home/home-composer.tsx");
const chat = read("pages/home/home-chat-message.tsx");
const panel = read("pages/home/home-panel.tsx");
const assets = read("stores/use-asset-store.ts");

test("首页生成开关允许取消且聊天时隐藏生成参数", () => {
    expect(composer).toContain('settings.kind === kind ? { kind: "chat" }');
    expect(composer).toContain('aria-pressed={settings.kind === kind}');
    expect(composer).toContain('settings.kind !== "chat" && <div');
    expect(composer).toContain('home.agent.chatOnly');
});

test("引用素材不隐式开启生图或视频，反推入口明确回到chat", () => {
    const effect = composer.slice(composer.indexOf("if (!reuse ||"), composer.indexOf("const addPayload"));
    expect(effect).not.toContain("setSettings(");
    const reuse = composer.slice(composer.indexOf("const useChatReference"), composer.indexOf("const reversePrompt"));
    expect(reuse).not.toContain("setSettings(");
    const reverse = composer.slice(composer.indexOf("const reversePrompt"), composer.indexOf("    return (", composer.indexOf("const reversePrompt")));
    expect(reverse).toContain('setSettings({ kind: "chat" })');
    expect(reverse).not.toContain("submit(");
});

test("消息内渲染真实步骤提示词与媒体，blob通过storageKey重建", () => {
    expect(chat).toContain("item.steps");
    expect(chat).toContain("data-step-status={step.status}");
    expect(chat).toContain("item.prompt");
    expect(chat).toContain("item.attachments");
    expect(chat).toContain("item.assetIds");
    expect(chat).toContain("resolve(item.storageKey, item.url)");
    expect(chat).toContain("<video src={url} controls");
    expect(chat).toContain("navigator.clipboard.writeText");
    expect(chat).not.toContain("dangerouslySetInnerHTML");
});

test("对话由同轮投影渲染，过程可展开且不再重复显示底部进度", () => {
    expect(composer).toContain("buildHomeChatMessages(messages, jobs)");
    expect(composer).toContain("chatMessages.map");
    expect(composer).toContain("busy && !hasVisibleProgress");
    expect(chat).toContain("homeChatReply(item.content, prompt");
    expect(chat).toContain("homeChatSteps(item.steps || [], content)");
    expect(chat).toContain("aria-expanded={expanded}");
    expect(chat).toContain("hidden={!expanded}");
    expect(chat).not.toContain("<details open");
    expect(chat).not.toContain("? job.assetIds : []");
});

test("首页固定高度仅对话滚动，输入区固定且素材管理不撑高页面", () => {
    const shell = read("pages/home/index.tsx");
    expect(shell).toContain('data-home-viewport className="flex min-h-0 flex-1 flex-col overflow-hidden"');
    expect(shell).not.toContain("overflow-y-auto");
    expect(panel).toContain("h-full min-h-0");
    expect(composer).toContain('className="flex min-h-0 flex-1 flex-col gap-2" data-home-composer');
    expect(composer).toContain("overflow-y-auto overscroll-contain");
    expect(composer).not.toContain("max-h-[62vh]");
    expect(composer).toContain('data-home-input className={`shrink-0');
    expect(composer).toContain("data-home-draft-media");
    expect(composer).not.toContain("<Popover");
    expect(chat).not.toContain("overflow-auto");
});

test("素材入口仅图标并前置于生图，保留提示和无障碍名称", () => {
    const start = composer.indexOf("data-home-asset-actions");
    const end = composer.indexOf('role="group" aria-label={t("home.agent.generationMode")}', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const actions = composer.slice(start, end);
    expect(actions).toContain('aria-label={t("home.agent.upload")}');
    expect(actions).toContain('aria-label={t("home.agent.assets")}');
    expect(actions).toContain('Tooltip title=');
    expect(actions).toContain('fileInputRef.current?.click()');
    expect(actions).toContain('setPickerOpen(true)');
    expect(actions).not.toContain('>{t("home.agent.upload")}');
    expect(actions).not.toContain('>{t("home.agent.assets")}');
    const sendActions = composer.slice(composer.indexOf("data-home-send-actions"));
    expect(sendActions).not.toContain("fileInputRef.current?.click()");
    expect(sendActions).not.toContain("home.agent.manageReferences");
});

test("发送停止置于固定对话标题右侧，设置与模式仍在输入工具栏", () => {
    const toolbarStart = composer.indexOf("data-home-toolbar");
    const parameterStart = composer.indexOf('settings.kind !== "chat" && <div', toolbarStart);
    const toolbar = composer.slice(toolbarStart, parameterStart);
    expect(composer.match(/data-home-toolbar/g)).toHaveLength(1);
    expect(toolbar).toContain("data-home-asset-actions");
    expect(toolbar).toContain("home.agent.generationMode");
    expect(toolbar).toContain("data-home-send-actions");
    expect(toolbar).toContain("openConfigDialog(true)");
    const heading = composer.slice(composer.indexOf("data-fixed-title"), composer.indexOf('ref={chatRef}'));
    expect(heading).toContain("data-execute-action");
    expect(heading).toContain("onClick={stop}");
    expect(heading).toContain("onClick={() => void send()}");
    expect(toolbar).not.toContain("onClick={() => void send()}");
    expect(toolbar).toContain('Tooltip title={t("home.agent.chatOnly")}');
    expect(composer).not.toContain('className="mt-1 flex min-w-0 items-center gap-2 text-[10px]');
    expect(composer).toContain('(error || validation) && <p role="alert"');
});

test("输入左上素材小图可直接移除并保留首尾帧排序", () => {
    const start = composer.indexOf("data-home-draft-media");
    const textarea = composer.indexOf("<textarea");
    expect(start).toBeLessThan(textarea);
    const strip = composer.slice(start, textarea);
    expect(strip).toContain('role="list"');
    expect(strip).toContain('role="listitem"');
    expect(strip).toContain("DraftThumbnail item={item}");
    expect(strip).toContain("current.filter(candidate => candidate.id !== item.id)");
    expect(strip).toContain('aria-label={t("home.agent.remove", { name: item.name })}');
    expect(strip).toContain('className="absolute -right-1 -top-1');
    expect(strip).toContain("home.agent.firstFrame");
    expect(strip).toContain("home.agent.lastFrame");
    expect(strip).toContain("reorder(index, -1)");
    expect(strip).toContain("reorder(index, 1)");
    expect(strip).not.toContain("deleteAsset");
    expect(composer).toContain("resolve(item.storageKey, item.url)");
    expect(composer).toContain('muted playsInline preload="metadata"');
});

test("历史对话入口恢复上下文和会话草稿，新对话不清空记录", () => {
    const history = read("pages/home/home-conversation-history.tsx");
    expect(composer).toContain("HomeConversationHistory");
    expect(composer).toContain("selectConversation(id)");
    expect(composer).toContain("newConversation()");
    expect(composer).toContain("const { prompt, attachments } = draft");
    expect(composer).toContain("setDraft({ prompt: value })");
    expect(composer).toContain("historyLocked = busy || uploading || !hydrated");
    expect(composer).toContain('persistenceError && <p role="alert"');
    expect(composer).not.toContain("clearMessages()");
    expect(composer).not.toContain('const [prompt, setPrompt] = useState("")');
    expect(history).toContain("home.agent.historySearch");
    expect(history).toContain("item.messages.flatMap");
    expect(history).toContain("onSelect(item.id)");
    expect(history).toContain('disabled={locked && !current}');
    expect(panel).toContain("config, activeConversationId");
});

test("首页移除最近生成但保留视频恢复与对话资产清理保护", () => {
    expect(panel).not.toContain("home.recentTitle");
    expect(panel).not.toContain("pending.map");
    expect(panel).toContain("void resume(config)");
    expect(assets).toContain("homeMessages: useHomeGenerationStore.getState().messages");
    expect(assets).toContain("homeDraft: useHomeGenerationStore.getState().draft");
    expect(assets).toContain("homeConversations: useHomeGenerationStore.getState().conversations");
    expect(assets).toContain("if (!useHomeGenerationStore.getState().hydrated) return");
});
