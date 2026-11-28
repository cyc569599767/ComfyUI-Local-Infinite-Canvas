import { Input, Modal } from "antd";
import { ArrowRight, Check, MessageSquareText, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import type { HomeConversation } from "@/lib/home-conversations";

export function HomeConversationHistory({ open, conversations, activeId, locked, onSelect, onClose }: {
    open: boolean;
    conversations: HomeConversation[];
    activeId: string;
    locked: boolean;
    onSelect: (id: string) => void;
    onClose: () => void;
}) {
    const { t, i18n } = useTranslation();
    const [query, setQuery] = useState("");
    const visible = useMemo(() => {
        const term = query.trim().toLocaleLowerCase();
        return term ? conversations.filter(item => [item.title, item.draft.prompt, ...item.messages.flatMap(message => [message.content, message.prompt || ""])].some(text => text.toLocaleLowerCase().includes(term))) : conversations;
    }, [conversations, query]);
    const formatTime = (time: string) => {
        const date = new Date(time);
        return Number.isFinite(date.getTime()) ? date.toLocaleString(i18n.resolvedLanguage, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
    };
    return <Modal open={open} title={t("home.agent.historyTitle")} onCancel={onClose} footer={null} width={540} centered destroyOnHidden afterClose={() => setQuery("")}>
        <div className="flex min-h-0 flex-col gap-3" data-home-history>
            <p className="m-0 text-xs leading-5 text-stone-500 dark:text-stone-400">{t(locked ? "home.agent.historyBusy" : "home.agent.historyDescription")}</p>
            <Input aria-label={t("home.agent.historySearch")} placeholder={t("home.agent.historySearch")} prefix={<Search className="size-3.5 text-stone-400" />} value={query} onChange={event => setQuery(event.target.value)} allowClear />
            <div className="thin-scrollbar max-h-[50dvh] space-y-1.5 overflow-y-auto overscroll-contain pr-1" role="list" aria-label={t("home.agent.historyTitle")}>
                {visible.map(item => {
                    const title = item.title || t("home.agent.untitledConversation");
                    const current = item.id === activeId;
                    const snippet = item.draft.prompt || [...item.messages].reverse().find(message => message.content.trim())?.content || "";
                    return <div key={item.id} role="listitem">
                        <button type="button" data-home-conversation-id={item.id} aria-current={current ? "true" : undefined} aria-label={t("home.agent.continueConversation", { title })} disabled={locked && !current} onClick={() => onSelect(item.id)} className={`flex w-full cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${current ? "border-stone-300 bg-stone-100/70 dark:border-stone-600 dark:bg-stone-800" : "border-stone-200 hover:bg-stone-50 dark:border-stone-700 dark:hover:bg-stone-800/60"}`}>
                            <MessageSquareText className="mt-0.5 size-4 shrink-0 text-stone-400" />
                            <span className="min-w-0 flex-1">
                                <span className="block truncate text-xs font-medium text-stone-800 dark:text-stone-200" title={title}>{title}</span>
                                {snippet && <span className="mt-1 line-clamp-2 break-words text-[11px] leading-4 text-stone-500 dark:text-stone-400">{snippet}</span>}
                                <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-stone-400"><time dateTime={item.updatedAt}>{formatTime(item.updatedAt)}</time><span>{t("home.agent.historyTurns", { count: item.messages.filter(message => message.role === "user").length })}</span>{(item.draft.prompt || item.draft.attachments.length > 0) && <span>{t("home.agent.historyDraft")}</span>}{current && <span className="inline-flex items-center gap-0.5"><Check className="size-2.5" />{t("home.agent.currentConversation")}</span>}</span>
                            </span>
                            <ArrowRight className="mt-0.5 size-3.5 shrink-0 text-stone-400" />
                        </button>
                    </div>;
                })}
                {!visible.length && <p className="m-0 py-8 text-center text-xs text-stone-400">{t(query.trim() ? "home.agent.historyNoResults" : "home.agent.historyEmpty")}</p>}
            </div>
        </div>
    </Modal>;
}
