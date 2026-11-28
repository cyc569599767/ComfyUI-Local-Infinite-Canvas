import { ArrowUp, ChevronLeft, ChevronRight, CircleAlert, FolderOpen, History, ImagePlus, Info, LoaderCircle, LockKeyhole, MessageSquareText, Music2, Paperclip, ScanEye, Settings2, Sparkles, Square, Video, X } from "lucide-react";
import { App, Button, Tooltip } from "antd";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { nanoid } from "nanoid";

import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { HomeChatMessage } from "@/pages/home/home-chat-message";
import { HomeConversationHistory } from "@/pages/home/home-conversation-history";
import { homeConversationList } from "@/lib/home-conversations";
import { buildHomeChatMessages, homeChatSteps } from "@/lib/home-chat-presentation";
import { CANVAS_ASSET_MIME, resolveDraggedAsset } from "@/lib/canvas/asset-drag";
import { HOME_VIDEO_MODEL, homeJobIsActive, homeOutputSize, validateHomeRequest, type HomeAttachment, type HomeSettings } from "@/lib/home-generation";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import { resolveMediaUrl, uploadMediaFile } from "@/services/file-storage";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useHomeGenerationStore } from "@/stores/use-home-generation-store";

export type HomeReuse = { asset: Asset; nonce: number };
export type HomePromptDraft = { text: string; nonce: number };
const MEDIA_KINDS = ["image", "video", "audio"] as const;
const CONTROL = "h-7 max-w-full cursor-pointer rounded-md border border-stone-200 bg-white px-1.5 text-[11px] text-stone-700 outline-none focus:border-stone-500 disabled:cursor-not-allowed dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200";

function DraftThumbnail({ item }: { item: HomeAttachment }) {
    const { t } = useTranslation();
    const [url, setUrl] = useState("");
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        let alive = true;
        setUrl("");
        setFailed(false);
        const resolve = item.kind === "image" ? resolveImageUrl : resolveMediaUrl;
        void resolve(item.storageKey, item.url).then(value => {
            if (!alive) return;
            const valid = /^(blob:|https?:\/\/|data:(?:image|video|audio)\/)/i.test(value);
            setUrl(valid ? value : "");
            setFailed(!valid);
        }).catch(() => { if (alive) setFailed(true); });
        return () => { alive = false; };
    }, [item.kind, item.storageKey, item.url]);
    if (failed) return <span role="img" aria-label={t("home.agent.mediaMissing")} className="grid size-full place-items-center"><CircleAlert className="size-4 text-stone-400" /></span>;
    if (!url) return <span className="grid size-full place-items-center"><LoaderCircle className="size-4 animate-spin text-stone-400" /></span>;
    if (item.kind === "image") return <img src={url} alt={item.name} onError={() => setFailed(true)} className="size-full object-cover" />;
    if (item.kind === "video") return <><video src={url} aria-label={item.name} muted playsInline preload="metadata" onError={() => setFailed(true)} className="size-full object-cover" /><Video aria-hidden="true" className="pointer-events-none absolute bottom-1 left-1 size-3 rounded-sm bg-white/90 p-0.5 text-stone-700" /></>;
    return <span role="img" aria-label={item.name} className="grid size-full place-items-center"><Music2 className="size-4 text-stone-400" /></span>;
}

function Parameter({ label, children }: { label: string; children: ReactNode }) {
    return <label className="flex items-center gap-1.5 text-xs text-stone-500 dark:text-stone-400"><span className="shrink-0">{label}</span>{children}</label>;
}

export function HomeComposer({ reuse, promptDraft }: { reuse?: HomeReuse | null; promptDraft?: HomePromptDraft | null }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const config = useEffectiveConfig();
    const openConfigDialog = useConfigStore(state => state.openConfigDialog);
    const homeState = useHomeGenerationStore();
    const { settings, messages, jobs, busy, hydrated, setSettings, submit, stop, persistenceError, draft, activeConversationId, setDraft, newConversation, selectConversation } = homeState;
    const { prompt, attachments } = draft;
    const setPrompt = (value: string) => setDraft({ prompt: value });
    const setAttachments = (value: HomeAttachment[] | ((current: HomeAttachment[]) => HomeAttachment[])) => {
        const current = useHomeGenerationStore.getState().draft.attachments;
        setDraft({ attachments: typeof value === "function" ? value(current) : value });
    };
    const conversations = homeConversationList(homeState);
    const conversationTitle = conversations.find(item => item.id === activeConversationId)?.title || t("home.agent.untitledConversation");
    const [historyOpen, setHistoryOpen] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [error, setError] = useState("");
    const fileInputRef = useRef<HTMLInputElement>(null);
    const textRef = useRef<HTMLTextAreaElement>(null);
    const chatRef = useRef<HTMLDivElement>(null);
    const addingRef = useRef(false);
    const aliveRef = useRef(true);
    const seenReuse = useRef<number | undefined>(undefined);
    const followChat = useRef(true);
    const validation = validateHomeRequest(settings, attachments);
    const size = homeOutputSize(settings);
    const chatMessages = useMemo(() => buildHomeChatMessages(messages, jobs), [messages, jobs]);
    const activeJob = jobs.find(job => ["planning", "queued", "running"].includes(job.status));
    const activeReply = chatMessages.find(item => item.role === "assistant" && item.jobId === activeJob?.id);
    const hasVisibleProgress = activeReply && homeChatSteps(activeReply.steps || [], activeReply.content).some(step => step.status === "running");
    const historyLocked = busy || uploading || !hydrated || jobs.some(homeJobIsActive);
    const openConversation = (id: string) => {
        if (id === activeConversationId) { setHistoryOpen(false); return; }
        if (historyLocked || !selectConversation(id)) { void message.info(t("home.agent.historyBusy")); return; }
        setHistoryOpen(false);
    };
    const startConversation = () => {
        if (historyLocked || !newConversation()) { void message.info(t("home.agent.historyBusy")); return; }
        setHistoryOpen(false);
    };

    useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; };
    }, []);
    useEffect(() => {
        followChat.current = true;
        setError("");
        setDragging(false);
        setPickerOpen(false);
        chatRef.current?.scrollTo({ top: chatRef.current.scrollHeight, behavior: "instant" });
    }, [activeConversationId]);
    useEffect(() => { if (followChat.current) chatRef.current?.scrollTo({ top: chatRef.current.scrollHeight, behavior: "smooth" }); }, [messages, jobs]);
    useEffect(() => {
        if (!promptDraft) return;
        setPrompt(promptDraft.text);
        textRef.current?.focus();
    }, [promptDraft]);
    useEffect(() => {
        if (!reuse || seenReuse.current === reuse.nonce || reuse.asset.kind === "text") return;
        seenReuse.current = reuse.nonce;
        const asset = reuse.asset;
        const item: HomeAttachment = { id: nanoid(), kind: asset.kind, name: asset.title, url: asset.kind === "image" ? asset.data.dataUrl : asset.data.url, storageKey: asset.data.storageKey, mimeType: asset.data.mimeType };
        setAttachments(current => current.length < 9 ? [...current, item] : current);
        // Linking media must never opt the user into generation.
        textRef.current?.focus();
    }, [reuse]);

    const addPayload = (payload: InsertAssetPayload) => {
        if (payload.kind === "text") return;
        if (attachments.length >= 9) { void message.warning(t("home.agent.tooMany")); return; }
        setAttachments(current => [...current, { id: nanoid(), kind: payload.kind, name: payload.title, url: payload.kind === "image" ? payload.dataUrl : payload.url, storageKey: payload.storageKey }].slice(0, 9));
        setPickerOpen(false);
    };
    const addFiles = async (files: File[]) => {
        if (addingRef.current || !files.length) return;
        if (attachments.length + files.length > 9) { void message.warning(t("home.agent.tooMany")); return; }
        if (files.some(file => !/^(image|video|audio)\//.test(file.type) || file.size > 100 * 1024 * 1024 || file.size === 0)) {
            void message.error(t("home.agent.fileError")); return;
        }
        addingRef.current = true;
        setUploading(true);
        setError("");
        try {
            const added: HomeAttachment[] = [];
            for (const file of files) {
                const kind = file.type.split("/")[0] as HomeAttachment["kind"];
                const media = kind === "image" ? await uploadImage(file) : await uploadMediaFile(file, kind);
                added.push({ id: nanoid(), kind, name: file.name, url: media.url, storageKey: media.storageKey, mimeType: file.type });
            }
            if (aliveRef.current) setAttachments(current => [...current, ...added].slice(0, 9));
        } catch (cause) {
            if (aliveRef.current) setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            addingRef.current = false;
            if (aliveRef.current) setUploading(false);
        }
    };
    const reorder = (index: number, delta: number) => setAttachments(current => {
        const next = [...current];
        const target = index + delta;
        if (target < 0 || target >= next.length) return current;
        [next[index], next[target]] = [next[target]!, next[index]!];
        return next;
    });
    const send = async () => {
        if (!hydrated || busy || uploading || !prompt.trim()) return;
        if (validation) { setError(validation); return; }
        const text = prompt.trim();
        setError("");
        followChat.current = true;
        setPrompt("");
        try { await submit(text, attachments, config); }
        catch (cause) { if (aliveRef.current) { setError(cause instanceof Error ? cause.message : String(cause)); setPrompt(text); } }
    };
    const changeKind = (kind: "image" | "video") => {
        setError("");
        setSettings(settings.kind === kind ? { kind: "chat" } : { kind, resolution: kind === "image" ? 1024 : 720 });
    };
    const hint = settings.kind === "chat" ? "chatHint" : settings.kind === "image" ? settings.imageModel === "krea2" ? "kreaHint" : "qwenHint" : `${settings.videoMode}Hint`;
    const allowedKinds = settings.kind === "chat" ? ["image", "video"] as const : settings.kind === "video" && settings.videoMode === "reference" ? MEDIA_KINDS : ["image"] as const;
    const useChatReference = (item: HomeAttachment) => {
        if (attachments.length >= 9) { void message.warning(t("home.agent.tooMany")); return; }
        setAttachments(current => [...current, { ...item, id: nanoid() }].slice(0, 9));
        textRef.current?.focus();
    };
    const reversePrompt = () => {
        setSettings({ kind: "chat" });
        setError("");
        setPrompt(t(attachments.some(item => item.kind === "video") ? "home.agent.reverseVideoRequest" : "home.agent.reverseImageRequest"));
        textRef.current?.focus();
        if (!attachments.length) void message.info(t("home.agent.reverseNeedsMedia"));
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-2" data-home-composer>
            <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-stone-200 bg-white/80 p-3 dark:border-stone-800 dark:bg-stone-900/80">
                <div className="mb-2 flex shrink-0 items-start justify-between gap-2 text-[11px] text-stone-500" data-fixed-title>
                    <span className="inline-flex min-w-0 items-center gap-1.5"><Sparkles className="size-3.5 shrink-0" /><span className="shrink-0">{t("home.agent.conversation")}</span><span className="min-w-0 truncate text-stone-400" title={conversationTitle} data-home-conversation-title>· {conversationTitle}</span></span>
                    <span className="app-header-actions">
                        {busy ? <Button data-execute-action size="small" danger icon={<Square className="size-3" />} onClick={stop}>{t("home.agent.stop")}</Button> : <Button data-execute-action size="small" type="primary" shape="round" icon={<ArrowUp className="size-3.5" />} disabled={!hydrated || !prompt.trim() || uploading} onClick={() => void send()}>{t("home.agent.send")}</Button>}
                        <button type="button" disabled={!hydrated} onClick={() => setHistoryOpen(true)} className="inline-flex cursor-pointer items-center gap-1 hover:text-stone-900 disabled:opacity-40 dark:hover:text-stone-100"><History className="size-3.5" />{t("home.agent.historyTitle")}</button>
                        <Tooltip title={historyLocked ? t("home.agent.historyBusy") : t("home.agent.newConversationHint")}><button type="button" disabled={historyLocked} onClick={startConversation} className="cursor-pointer hover:text-stone-900 disabled:opacity-40 dark:hover:text-stone-100">{t("home.agent.newChat")}</button></Tooltip>
                    </span>
                </div>
                {persistenceError && <p role="alert" className="mb-2 shrink-0 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-700 dark:bg-amber-950/30 dark:text-amber-300">{persistenceError}</p>}
                <div ref={chatRef} role="log" aria-label={t("home.agent.conversation")} aria-live="polite" onScroll={event => { const el = event.currentTarget; followChat.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96; }} className="thin-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain pr-1 [overflow-wrap:anywhere]">
                    {!messages.length && <div className="flex min-h-full flex-col items-center justify-center gap-2 px-5 py-4 text-center text-xs text-stone-400"><MessageSquareText className="size-6 shrink-0" /><p className="m-0 max-w-sm leading-5">{t("home.heroDescription")}</p></div>}
                    {chatMessages.map(item => <HomeChatMessage key={item.id} item={item} job={jobs.find(job => job.id === item.jobId)} onReference={useChatReference} onPrompt={text => { setPrompt(text); textRef.current?.focus(); }} />)}
                    {busy && !hasVisibleProgress && <div role="status" className="flex items-center gap-2 text-xs text-stone-500"><span className="size-2 animate-pulse rounded-full bg-amber-500" />{activeJob?.detail || t("home.agent.planning")}</div>}
                </div>
            </div>

            <div data-home-input className={`shrink-0 rounded-xl border bg-white/85 p-2 shadow-sm backdrop-blur transition focus-within:border-stone-400 dark:bg-stone-950/80 ${dragging ? "border-amber-500 ring-2 ring-amber-100" : "border-stone-200 dark:border-stone-800"}`}
                onDragOver={event => { if (event.dataTransfer.types.includes("Files") || event.dataTransfer.types.includes(CANVAS_ASSET_MIME)) { event.preventDefault(); setDragging(true); } }}
                onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
                onDrop={event => {
                    event.preventDefault(); setDragging(false);
                    const asset = resolveDraggedAsset(event.dataTransfer.getData(CANVAS_ASSET_MIME), useAssetStore.getState().assets);
                    if (asset && asset.kind !== "text") addPayload(asset.kind === "image" ? { kind: "image", dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, title: asset.title } : { kind: asset.kind, url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title });
                    else void addFiles(Array.from(event.dataTransfer.files));
                }}>
                <input ref={fileInputRef} type="file" accept={allowedKinds.map(kind => `${kind}/*`).join(",")} multiple className="hidden" aria-label={t("home.agent.upload")} onChange={event => { void addFiles(Array.from(event.target.files || [])); event.target.value = ""; }} />
                {attachments.length > 0 && <div data-home-draft-media role="list" aria-label={t("home.agent.references")} className="flex flex-wrap items-start gap-1.5 px-1 pb-1 pt-1">
                    {attachments.map((item, index) => {
                        const typeIndex = attachments.slice(0, index + 1).filter(candidate => candidate.kind === item.kind).length;
                        const label = settings.kind === "video" && settings.videoMode === "frames" && item.kind === "image" ? t(settings.frameMode === "last" || settings.frameMode === "both" && typeIndex === 2 ? "home.agent.lastFrame" : "home.agent.firstFrame") : t(`home.agent.${item.kind}Reference`, { count: typeIndex });
                        return <div key={item.id} role="listitem" data-draft-id={item.id} title={`${label} · ${item.name}`} className="group/draft relative w-12 shrink-0">
                            <div className="relative h-12 overflow-hidden rounded-md border border-stone-200 bg-stone-50 dark:border-stone-700 dark:bg-stone-900"><DraftThumbnail item={item} />
                                {attachments.length > 1 && <span className="absolute inset-x-0 bottom-0 flex justify-between bg-white/95 opacity-0 transition-opacity group-hover/draft:opacity-100 group-focus-within/draft:opacity-100 dark:bg-stone-900/95">
                                    <button type="button" disabled={index === 0} title={t("home.agent.previous", { name: item.name })} aria-label={t("home.agent.previous", { name: item.name })} onClick={() => reorder(index, -1)} className="cursor-pointer p-0.5 text-stone-500 disabled:opacity-25"><ChevronLeft className="size-3" /></button>
                                    <button type="button" disabled={index === attachments.length - 1} title={t("home.agent.next", { name: item.name })} aria-label={t("home.agent.next", { name: item.name })} onClick={() => reorder(index, 1)} className="cursor-pointer p-0.5 text-stone-500 disabled:opacity-25"><ChevronRight className="size-3" /></button>
                                </span>}
                            </div>
                            <button type="button" title={t("home.agent.remove", { name: item.name })} aria-label={t("home.agent.remove", { name: item.name })} onClick={() => setAttachments(current => current.filter(candidate => candidate.id !== item.id))} className="absolute -right-1 -top-1 grid size-4 cursor-pointer place-items-center rounded-full border border-stone-200 bg-white text-stone-500 shadow-sm hover:text-red-600 focus-visible:outline-2 dark:border-stone-600 dark:bg-stone-800 dark:text-stone-300"><X className="size-2.5" /></button>
                            <span className="mt-0.5 block truncate text-center text-[9px] leading-3 text-stone-400">{label}</span>
                        </div>;
                    })}
                </div>}
                <textarea ref={textRef} disabled={!hydrated} value={prompt} maxLength={6000} onChange={event => setPrompt(event.target.value)} rows={2}
                    onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }}
                    onPaste={event => { const files = Array.from(event.clipboardData.files); if (files.length) { event.preventDefault(); void addFiles(files); } }}
                    placeholder={t(settings.kind === "chat" ? "home.agent.chatPlaceholder" : "home.agent.placeholder")} aria-label={t("home.agent.inputLabel")}
                    className="block h-16 w-full resize-none bg-transparent px-2 py-1 text-sm leading-6 text-stone-900 outline-none placeholder:text-stone-400 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [@media(max-height:640px)]:h-12 dark:text-stone-100" />

                <div className="border-t border-stone-100 px-1 pt-2 dark:border-stone-800">
                    <div data-home-toolbar className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                        <div className="flex items-center gap-1" data-home-asset-actions>
                            <Tooltip title={t(uploading ? "home.agent.preparing" : "home.agent.upload")}><button type="button" disabled={uploading} aria-label={t("home.agent.upload")} onClick={() => fileInputRef.current?.click()} className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-stone-500 hover:bg-stone-100 disabled:opacity-40 dark:hover:bg-stone-800">{uploading ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <Paperclip aria-hidden="true" className="size-3.5" />}</button></Tooltip>
                            <Tooltip title={t("home.agent.assets")}><button type="button" aria-label={t("home.agent.assets")} onClick={() => setPickerOpen(true)} className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-stone-500 hover:bg-stone-100 dark:hover:bg-stone-800"><FolderOpen aria-hidden="true" className="size-3.5" /></button></Tooltip>
                        </div>
                        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("home.agent.generationMode")}>
                            {(["image", "video"] as const).map(kind => <button key={kind} type="button" aria-pressed={settings.kind === kind} title={t(settings.kind === kind ? "home.agent.deselectMode" : "home.agent.selectMode")} onClick={() => changeKind(kind)} className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${settings.kind === kind ? "border-stone-800 bg-stone-800 text-white dark:border-stone-200 dark:bg-stone-200 dark:text-stone-900" : "border-stone-200 text-stone-500 hover:border-stone-400 dark:border-stone-700 dark:text-stone-400"}`}>{kind === "image" ? <ImagePlus className="size-3.5" /> : <Video className="size-3.5" />}{t(`home.agent.${kind}`)}{settings.kind === kind && <X className="size-3" />}</button>)}
                        </div>
                        <button type="button" onClick={reversePrompt} disabled={busy} className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2 py-1.5 text-xs text-stone-500 hover:bg-stone-100 disabled:opacity-40 dark:hover:bg-stone-800"><ScanEye className="size-3.5" />{t("home.agent.reversePrompt")}</button>
                        {settings.kind === "chat" && <Tooltip title={t("home.agent.chatOnly")}><span className="inline-flex items-center gap-1.5 text-xs text-stone-400"><MessageSquareText className="size-3.5" />{t("home.agent.chatMode")}</span></Tooltip>}
                        <Tooltip title={<div className="max-w-xs space-y-1"><p className="m-0">{t(settings.kind === "chat" ? "home.agent.chatOnly" : "home.agent.autoSave")}</p><p className="m-0">{t(`home.agent.${hint}`)}</p>{settings.kind === "video" && <p className="m-0 break-all">{HOME_VIDEO_MODEL}</p>}{settings.kind !== "chat" && <p className="m-0">{t("home.agent.size", { size: size.replace("x", " × ") })} · {t("home.agent.aligned")}</p>}<p className="m-0">{t("home.agent.contextHint")}</p></div>}><button type="button" aria-label={t("home.agent.modeHelp")} className="cursor-help rounded-md p-1 text-stone-400 hover:bg-stone-100 dark:hover:bg-stone-800"><Info className="size-3.5" /></button></Tooltip>
                        <span data-home-send-actions className="ml-auto flex shrink-0 items-center gap-1">
                            <Tooltip title={t("home.agent.config")}><Button size="small" type="text" shape="circle" icon={<Settings2 className="size-3.5" />} aria-label={t("home.agent.config")} onClick={() => openConfigDialog(true)} /></Tooltip>
                        </span>
                    </div>
                    {settings.kind !== "chat" && <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg bg-stone-50 px-2 py-1.5 dark:bg-stone-900">
                        {settings.kind === "image" ? <Parameter label={t("home.agent.model")}><select aria-label={t("home.agent.model")} className={CONTROL} value={settings.imageModel} onChange={event => setSettings({ imageModel: event.target.value as HomeSettings["imageModel"] })}><option value="qwen21">Qwen 2.1</option><option value="krea2">Krea2</option></select></Parameter> : <>
                            <Parameter label={t("home.agent.mode")}><select aria-label={t("home.agent.mode")} className={CONTROL} value={settings.videoMode} onChange={event => setSettings({ videoMode: event.target.value as HomeSettings["videoMode"] })}>{(["text", "frames", "reference"] as const).map(mode => <option key={mode} value={mode}>{t(`home.agent.${mode}`)}</option>)}</select></Parameter>
                            {settings.videoMode === "frames" && <Parameter label={t("home.agent.frameMode")}><select aria-label={t("home.agent.frameMode")} className={CONTROL} value={settings.frameMode} onChange={event => setSettings({ frameMode: event.target.value as HomeSettings["frameMode"] })}>{(["both", "first", "last"] as const).map(mode => <option key={mode} value={mode}>{t(`home.agent.${mode}`)}</option>)}</select></Parameter>}
                        </>}
                        <Parameter label={t("home.agent.ratio")}><select aria-label={t("home.agent.ratio")} className={CONTROL} value={settings.ratio} onChange={event => setSettings({ ratio: event.target.value })}>{["16:9", "9:16", "1:1", "4:3", "3:4"].map(ratio => <option key={ratio}>{ratio}</option>)}</select></Parameter>
                        <Parameter label={t("home.agent.resolution")}><select aria-label={t("home.agent.resolution")} className={CONTROL} value={settings.resolution} onChange={event => setSettings({ resolution: Number(event.target.value) })}>{(settings.kind === "image" ? [512, 1024, 2048] : [480, 720, 1080]).map(resolution => <option key={resolution} value={resolution}>{t(settings.kind === "image" ? "home.agent.imageResolution" : "home.agent.videoResolution", { size: resolution })}</option>)}</select></Parameter>
                        {settings.kind === "video" && <Parameter label={t("home.agent.duration")}><select aria-label={t("home.agent.duration")} className={CONTROL} value={settings.seconds} onChange={event => setSettings({ seconds: Number(event.target.value) })}>{[4, 5, 6, 8, 10, 12, 15].map(seconds => <option key={seconds} value={seconds}>{t("home.agent.seconds", { count: seconds })}</option>)}</select></Parameter>}
                        {settings.kind === "video" && <Tooltip title={HOME_VIDEO_MODEL}><span className="inline-flex items-center gap-1 text-[10px] text-stone-400"><LockKeyhole className="size-2.5" />H3 HyperFlow</span></Tooltip>}
                    </div>}
                    {(error || validation) && <p role="alert" className="mb-0 mt-1.5 text-[11px] leading-4 text-amber-700 dark:text-amber-400">{error || validation}</p>}
                </div>
            </div>
            <HomeConversationHistory open={historyOpen} conversations={conversations} activeId={activeConversationId} locked={historyLocked} onSelect={openConversation} onClose={() => setHistoryOpen(false)} />
            <AssetPickerModal open={pickerOpen} kinds={allowedKinds} onInsert={addPayload} onClose={() => setPickerOpen(false)} />
        </div>
    );
}
