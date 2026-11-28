import { App, Modal } from "antd";
import { Check, ChevronRight, CircleAlert, Copy, Download, FileText, ImagePlus, LoaderCircle, Maximize2, RotateCcw, Sparkles, Square, Wrench } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { homeChatReply, homeChatSteps } from "@/lib/home-chat-presentation";
import type { HomeAttachment, HomeJob, HomeMessage, HomeStep } from "@/lib/home-generation";
import { resolveImageUrl } from "@/services/image-storage";
import { resolveMediaUrl } from "@/services/file-storage";
import { useAssetStore } from "@/stores/use-asset-store";

const ACTION = "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-stone-500 hover:bg-stone-100 disabled:opacity-40 dark:text-stone-400 dark:hover:bg-stone-800";
const MEDIA_ACTION = "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-stone-500 hover:bg-stone-100 disabled:opacity-40 dark:text-stone-400 dark:hover:bg-stone-800";

function ChatMedia({ item, label, onReference }: { item: HomeAttachment; label?: string; onReference: (item: HomeAttachment) => void }) {
    const { t } = useTranslation();
    const [url, setUrl] = useState("");
    const [failed, setFailed] = useState(false);
    const [open, setOpen] = useState(false);
    const inlineVideo = useRef<HTMLVideoElement>(null);
    const previewVideo = useRef<HTMLVideoElement>(null);
    const previewLabel = t("home.agent.previewMedia", { name: item.name });
    const openPreview = () => {
        inlineVideo.current?.pause();
        setOpen(true);
    };
    const closePreview = () => {
        previewVideo.current?.pause();
        setOpen(false);
    };
    useEffect(() => {
        let alive = true;
        setOpen(false);
        setUrl("");
        setFailed(false);
        const resolve = item.kind === "image" ? resolveImageUrl : resolveMediaUrl;
        void resolve(item.storageKey, item.url).then(value => {
            if (alive) {
                const valid = /^(blob:|https?:\/\/|data:(?:image|video|audio)\/)/i.test(value);
                setUrl(valid ? value : "");
                setFailed(!valid);
            }
        }).catch(() => { if (alive) setFailed(true); });
        return () => { alive = false; };
    }, [item.kind, item.storageKey, item.url]);
    return <figure className={`m-0 min-w-0 max-w-full self-start overflow-hidden rounded-lg border border-stone-200 bg-white dark:border-stone-700 dark:bg-stone-900 ${item.kind === "image" ? "w-44" : "w-60"}`}>
        {failed ? <div className="flex min-h-25 items-center justify-center gap-2 px-2 text-xs text-stone-500"><CircleAlert className="size-4 shrink-0" />{t("home.agent.mediaMissing")}</div> : !url ? <div className="grid min-h-25 place-items-center"><LoaderCircle className="size-4 animate-spin text-stone-400" /></div> : item.kind === "image" ? <button type="button" onClick={openPreview} aria-label={previewLabel} title={previewLabel} className="block w-full cursor-zoom-in bg-stone-50 dark:bg-stone-950"><img src={url} alt={item.name} onError={() => setFailed(true)} className="h-25 w-full object-contain" /></button> : item.kind === "video" ? <video src={url} controls ref={inlineVideo} playsInline preload="metadata" onError={() => setFailed(true)} className="h-[135px] w-full max-w-full bg-stone-50 object-contain dark:bg-stone-950" /> : <audio src={url} controls preload="metadata" onError={() => setFailed(true)} className="w-full max-w-full p-1" />}
        <figcaption className="flex min-w-0 items-center gap-1 px-1.5 py-1">
            <span className="min-w-0 flex-1 truncate text-[11px] text-stone-600 dark:text-stone-300" title={item.name}>{label || item.name}</span>
            <div className="flex shrink-0 items-center gap-0.5">
                {item.kind === "video" && <button type="button" disabled={!url || failed} onClick={openPreview} aria-label={previewLabel} title={previewLabel} className={MEDIA_ACTION}><Maximize2 aria-hidden="true" className="size-3" /></button>}
                <button type="button" disabled={!url || failed} onClick={() => onReference({ ...item, url })} aria-label={t("home.agent.reuse")} title={t("home.agent.reuse")} className={MEDIA_ACTION}><ImagePlus aria-hidden="true" className="size-3" /></button>
                {url && !failed && <a href={url} download={item.name} aria-label={t("home.agent.download")} title={t("home.agent.download")} className={MEDIA_ACTION}><Download aria-hidden="true" className="size-3" /></a>}
            </div>
        </figcaption>
        <Modal open={open} title={<span className="block truncate pr-6" title={item.name}>{label || item.name}</span>} onCancel={closePreview} footer={null} width={960} centered keyboard mask={{ closable: true }} destroyOnHidden styles={{ container: { maxHeight: "80dvh" }, body: { minHeight: 0 } }}>
            {url && !failed && (item.kind === "video" ? <video src={url} controls ref={previewVideo} playsInline preload="metadata" onPlay={() => inlineVideo.current?.pause()} onError={() => setFailed(true)} className="max-h-[calc(80dvh-96px)] w-full object-contain" /> : <img src={url} alt={item.name} onError={() => setFailed(true)} className="max-h-[calc(80dvh-96px)] w-full object-contain" />)}
            {failed && <p className="text-xs text-stone-500">{t("home.agent.mediaMissing")}</p>}
        </Modal>
    </figure>;
}

function ExecutionSteps({ steps }: { steps: HomeStep[] }) {
    const { t } = useTranslation();
    const [expanded, setExpanded] = useState(false);
    const detailId = useId();
    const current = [...steps].reverse().find(step => step.status === "running");
    const failed = steps.some(step => step.status === "failed");
    const cancelled = steps.some(step => step.status === "cancelled");
    const status = current ? "running" : failed ? "failed" : cancelled ? "cancelled" : "completed";
    const runningLabel = current ? [current.title, current.detail].filter(Boolean).join(" · ") : "";
    const statusIcon = current ? <LoaderCircle className="size-3.5 animate-spin text-amber-600 dark:text-amber-400" /> : failed ? <CircleAlert className="size-3.5 text-red-500" /> : cancelled ? <Square className="size-3.5 text-stone-400" /> : <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />;
    return <div className="mb-2 min-w-0 overflow-hidden rounded-lg border border-stone-200 bg-stone-50/60 text-xs dark:border-stone-700 dark:bg-stone-900/60">
        <button type="button" onClick={() => setExpanded(value => !value)} aria-expanded={expanded} aria-controls={detailId} className="flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-stone-600 dark:text-stone-300">
            {statusIcon}<span title={expanded ? undefined : runningLabel || undefined} className="min-w-0 flex-1 truncate font-medium">{expanded ? t("home.agent.execution") : current ? runningLabel : t("home.agent.executionSummary", { count: steps.length })}</span><span className="shrink-0 text-[10px] text-stone-400">{t(`home.agent.stepState.${status}`)}</span><ChevronRight className={`size-3.5 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`} />
        </button>
        <ol id={detailId} hidden={!expanded} className="m-0 list-none space-y-1.5 border-t border-stone-200 px-2.5 py-2 dark:border-stone-700">
            {steps.map(step => <li key={step.id} data-step-id={step.id} data-step-status={step.status} className="flex items-start gap-2">
                <span className="mt-0.5 shrink-0">{step.status === "running" ? <LoaderCircle className="size-3.5 animate-spin text-amber-600 dark:text-amber-400" /> : step.status === "completed" ? <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" /> : step.status === "failed" ? <CircleAlert className="size-3.5 text-red-500" /> : <Square className="size-3.5 text-stone-400" />}</span>
                <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="min-w-0 [overflow-wrap:anywhere] font-medium text-stone-700 dark:text-stone-200">{step.title}</span><span className="inline-flex items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[10px] text-stone-500 dark:bg-stone-800 dark:text-stone-400">{step.kind === "skill" ? <Sparkles className="size-2.5" /> : <Wrench className="size-2.5" />}{t(`home.agent.stepKind.${step.kind}`)}</span><span className="text-[10px] text-stone-400">{t(`home.agent.stepState.${step.status}`)}</span></div>
                    {step.detail && <p className="mb-0 mt-0.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[11px] leading-4 text-stone-500 dark:text-stone-400">{step.detail}</p>}
                </div>
            </li>)}
        </ol>
    </div>;
}

export function HomeChatMessage({ item, job, onReference, onPrompt }: { item: HomeMessage; job?: HomeJob; onReference: (item: HomeAttachment) => void; onPrompt: (text: string) => void }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const assets = useAssetStore(state => state.assets);
    // Legacy fallback is resolved once per turn by buildHomeChatMessages.
    const ids = [...new Set(item.assetIds || [])];
    const output = ids.map(id => assets.find(asset => asset.id === id));
    const prompt = item.prompt || "";
    const content = item.role === "assistant" ? homeChatReply(item.content, prompt, ids.length > 0 && job?.status === "completed") : item.content;
    const steps = homeChatSteps(item.steps || [], content);
    const outputLabel = t(job?.status === "completed" ? "home.agent.outputMedia" : "home.agent.outputPending");
    const copy = async () => {
        try { await navigator.clipboard.writeText(prompt || ""); void message.success(t("home.agent.copied")); }
        catch { void message.warning(t("home.agent.copyFailed")); }
    };
    return <div className={`flex min-w-0 max-w-full ${item.role === "user" ? "justify-end" : "justify-start"}`} data-chat-role={item.role}>
        <div className={`min-w-0 ${item.role === "user" ? "max-w-[90%] rounded-xl bg-stone-100 px-3 py-2 dark:bg-stone-800" : "w-full px-1 py-1.5"}`}>
            <span className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold tracking-wider text-stone-400">{item.role === "assistant" && <Sparkles className="size-3" />}{item.role === "assistant" ? "AGENT" : t("home.agent.you")}</span>
            {steps.length > 0 && <ExecutionSteps steps={steps} />}
            {content && <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[13px] leading-5 text-stone-700 dark:text-stone-200" data-chat-content>{content}</div>}
            {item.attachments && item.attachments.length > 0 && <div className="mt-2 flex min-w-0 max-w-full flex-wrap items-start gap-2" aria-label={t("home.agent.inputMedia")}>{item.attachments.map(media => <ChatMedia key={media.id} item={media} onReference={onReference} />)}</div>}
            {prompt && <section className="mt-2 min-w-0 max-w-full rounded-lg border border-stone-200 bg-stone-50 dark:border-stone-700 dark:bg-stone-900" aria-label={t("home.agent.promptResult")}>
                <div className="flex flex-wrap items-center justify-between gap-1 border-b border-stone-200 px-2.5 py-1.5 dark:border-stone-700"><span className="flex items-center gap-1.5 text-xs font-medium text-stone-600 dark:text-stone-300"><FileText className="size-3.5" />{t("home.agent.promptResult")}</span><span className="flex flex-wrap gap-1"><button type="button" onClick={() => void copy()} className={ACTION}><Copy className="size-3" />{t("home.agent.copyPrompt")}</button><button type="button" onClick={() => onPrompt(prompt)} className={ACTION}><RotateCcw className="size-3" />{t("home.agent.restorePrompt")}</button></span></div>
                <pre tabIndex={0} className="m-0 min-w-0 max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere] px-2.5 py-2 font-mono text-xs leading-5 text-stone-700 dark:text-stone-300">{prompt}</pre>
            </section>}
            {output.length > 0 && <section className="mt-2 min-w-0 max-w-full" aria-label={outputLabel}><p className="mb-1.5 flex items-center gap-1 text-xs text-stone-500"><Check className="size-3" />{outputLabel}</p><div className="flex min-w-0 max-w-full flex-wrap items-start gap-2">{output.map((asset, index) => asset && asset.kind !== "text" ? <ChatMedia key={asset.id} label={t(`home.agent.${asset.kind}Reference`, { count: index + 1 })} item={{ id: asset.id, kind: asset.kind, name: asset.title, url: asset.kind === "image" ? asset.data.dataUrl : asset.data.url, storageKey: asset.data.storageKey, mimeType: asset.data.mimeType }} onReference={onReference} /> : <div key={ids[index]} className="max-w-full rounded-lg border border-dashed border-stone-200 p-2 text-xs text-stone-500 dark:border-stone-700">{t("home.agent.assetMissing")}</div>)}</div></section>}
        </div>
    </div>;
}
