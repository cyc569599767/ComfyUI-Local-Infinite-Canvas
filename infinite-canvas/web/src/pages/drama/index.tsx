import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Button, Empty, Input, InputNumber, Modal, Popconfirm, Select, Skeleton, Tag } from "antd";
import { Clapperboard, Film, Layers, Plus, RefreshCw, Sparkles, Trash2, Wand2 } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { resolveImageUrl } from "@/services/image-storage";
import { createDrama, deleteDrama, listDramas, type DramaSummary } from "@/services/api/drama";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { forgetLastDrama, readDramaProjectPath } from "@/lib/drama/navigation";
import { dramaDraftKey, useDramaDraft, writeDramaDraft } from "@/lib/drama/use-drama-draft";
import { isPersistedDramaMedia, resolveDramaMediaUrl } from "@/services/api/drama-jobs";

/** 漫剧封面：storageKey 存在 IndexedDB 里，取出来是 blob URL，用完要回收。 */
function DramaCover({ storageKey, url, name }: { storageKey?: string; url?: string; name: string }) {
    const config = useEffectiveConfig();
    const fallback = resolveDramaMediaUrl(config.baseUrl, url);
    const [src, setSrc] = useState(fallback);
    useEffect(() => {
        let alive = true;
        if (isPersistedDramaMedia(url, config.baseUrl) || !storageKey) {
            setSrc(fallback);
            return;
        }
        void resolveImageUrl(storageKey, fallback).then((resolved) => {
            // storageKey → blob URL 的映射在 image-storage 里是全局缓存，
            // 这里 revoke 会把别处正在显示的同一张图一起废掉。
            if (alive) setSrc(resolved || fallback);
        });
        return () => {
            alive = false;
        };
    }, [storageKey, url, fallback, config.baseUrl]);
    if (!src) {
        return (
            <div className="flex aspect-video w-full items-center justify-center rounded-lg bg-gradient-to-br from-muted via-muted to-muted text-muted-foreground/70">
                <Clapperboard className="size-8" />
            </div>
        );
    }
    return <img src={src} alt={name} className="aspect-video w-full rounded-lg object-cover" />;
}

const RESOLUTION_OPTIONS = [
    { value: "540p", label: "540p（最省显存）" },
    { value: "720p", label: "720p" },
    { value: "768p", label: "768p（默认）" },
    { value: "1080p", label: "1080p（最清晰，出片最慢）" },
];

// 短剧 H3 规范默认竖屏、无 BGM；用户可以在表单里显式改。
const DEFAULT_FORM = { name: "", idea: "", style: "", aspectRatio: "9:16", resolution: "768p", musicEnabled: false, chapterCount: 6, agent: true };

const STAGE_COLORS: Record<string, string> = { 章节已就绪: "blue", 分镜已就绪: "purple", 素材已抽取: "gold", 章节正文: "cyan" };

export default function DramaListPage() {
    const config = useEffectiveConfig();
    const navigate = useNavigate();
    const { message } = App.useApp();
    const [items, setItems] = useState<DramaSummary[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [createOpen, setCreateOpen] = useDramaDraft("_new", "create.open", false);
    const [creating, setCreating] = useState(false);
    const [form, setForm] = useDramaDraft("_new", "create.form", DEFAULT_FORM);
    useEffect(() => {
        const fail = (event: Event) => setError(String((event as CustomEvent).detail || "编辑草稿保存失败"));
        window.addEventListener("drama-draft-storage-error", fail);
        return () => window.removeEventListener("drama-draft-storage-error", fail);
    }, []);

    const refresh = useCallback(async () => {
        setLoading(true);
        setError("");
        try {
            setItems(await listDramas(config));
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            setLoading(false);
        }
    }, [config]);

    useEffect(() => {
        void refresh();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const stats = useMemo(
        () => ({
            chapters: items.reduce((sum, item) => sum + item.chapterCount, 0),
            shots: items.reduce((sum, item) => sum + item.shotCount, 0),
            films: items.reduce((sum, item) => sum + item.filmCount, 0),
        }),
        [items],
    );

    const create = async () => {
        if (!form.name.trim() && !form.idea.trim()) {
            message.warning("剧名和故事想法至少填一个");
            return;
        }
        setCreating(true);
        try {
            const project = await createDrama(config, {
                name: form.name.trim(),
                idea: form.idea.trim(),
                settings: {
                    style: form.style.trim(),
                    aspectRatio: form.aspectRatio,
                    resolution: form.resolution,
                    musicEnabled: form.musicEnabled,
                },
            });
            writeDramaDraft(dramaDraftKey(config.baseUrl, project.id, "agent.chapterCount"), form.chapterCount);
            message.success("漫剧项目已创建");
            setCreateOpen(false);
            setForm(DEFAULT_FORM);
            navigate(`/drama/${project.id}${form.agent ? "?tab=agent" : ""}`);
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : String(cause));
        } finally {
            setCreating(false);
        }
    };

    const remove = async (id: string) => {
        try {
            await deleteDrama(config, id);
            forgetLastDrama(config.baseUrl, id);
            setItems((current) => current.filter((item) => item.id !== id));
            message.success("已删除");
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : String(cause));
        }
    };

    return (
        <div className="app-fixed-layout bg-background">
            <div className="app-page-content app-fixed-layout text-foreground">
                <header className="app-page-header app-fixed-header mb-3" data-fixed-title>
                    <h1 className="app-page-title flex items-center gap-2">
                        <Clapperboard className="size-5 text-muted-foreground" />
                        AI 漫剧
                    </h1>
                    <div className="flex items-center gap-2">
                        <Button icon={<RefreshCw className="size-4" />} onClick={() => void refresh()}>
                            刷新
                        </Button>
                        <Button type="primary" icon={<Plus className="size-4" />} onClick={() => setCreateOpen(true)}>
                            新建漫剧项目
                        </Button>
                    </div>
                </header>

                <div className="app-scroll-body thin-scrollbar" data-scroll-body>
                <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
                    {[
                        { label: "漫剧项目", value: items.length, icon: Layers, color: "text-violet-600" },
                        { label: "章节总数", value: stats.chapters, icon: Clapperboard, color: "text-amber-600" },
                        { label: "分镜总数", value: stats.shots, icon: Wand2, color: "text-sky-600" },
                        { label: "成片数量", value: stats.films, icon: Film, color: "text-emerald-600" },
                    ].map((card) => {
                        const Icon = card.icon;
                        return (
                            <div key={card.label} className="app-panel">
                                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                                    <Icon className={`size-4 ${card.color}`} />
                                    {card.label}
                                </div>
                                <div className="mt-2 text-2xl font-semibold tabular-nums">{card.value}</div>
                            </div>
                        );
                    })}
                </div>

                {error ? <div className="mb-4 rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">{error}</div> : null}

                {loading ? (
                    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                        {[0, 1, 2].map((key) => (
                            <div key={key} className="app-panel">
                                <Skeleton active paragraph={{ rows: 3 }} />
                            </div>
                        ))}
                    </div>
                ) : items.length ? (
                    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                        {items.map((item) => (
                            <div key={item.id} className="group flex flex-col overflow-hidden rounded-xl border border-border bg-card transition hover:border-violet-300 hover:shadow-sm">
                                <button type="button" className="cursor-pointer p-3 pb-0 text-left" onClick={() => navigate(readDramaProjectPath(config.baseUrl, item.id))}>
                                    <DramaCover storageKey={item.coverKey} url={item.coverUrl} name={item.name} />
                                </button>
                                <div className="flex min-h-0 flex-1 flex-col gap-2 p-4">
                                    <div className="flex items-start justify-between gap-2">
                                        <button type="button" className="cursor-pointer truncate text-left text-base font-semibold hover:text-violet-700" onClick={() => navigate(readDramaProjectPath(config.baseUrl, item.id))}>
                                            {item.name}
                                        </button>
                                        <Tag color={STAGE_COLORS[item.stage] || "default"} className="shrink-0">
                                            {item.stage || "待创作"}
                                        </Tag>
                                    </div>
                                    <p className="line-clamp-2 min-h-[2.5rem] text-xs leading-5 text-muted-foreground">{item.synopsis || "还没有梗概，进入项目后先写故事想法。"}</p>
                                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                                        <span>{item.aspectRatio}</span>
                                        <span>{item.resolution || "768p"}</span>
                                        {item.musicEnabled === false ? <span className="text-muted-foreground/70">无 BGM</span> : null}
                                        <span>{item.chapterCount} 章（已写 {item.chapterWritten}）</span>
                                        <span>{item.shotCount} 镜</span>
                                        <span>{item.shotVideoCount} 段视频</span>
                                        <span>{item.filmCount} 成片</span>
                                    </div>
                                    <div className="mt-auto flex items-center justify-between pt-2">
                                        <span className="text-[11px] text-muted-foreground/70">{new Date(item.updatedAt).toLocaleString("zh-CN", { hour12: false })}</span>
                                        <div className="flex items-center gap-1">
                                            <Popconfirm title={`删除「${item.name}」？`} description="章节、分镜、素材和成片记录会一起删除。" okButtonProps={{ danger: true }} onConfirm={() => void remove(item.id)}>
                                                <Button size="small" type="text" danger icon={<Trash2 className="size-3.5" />} aria-label="删除项目" />
                                            </Popconfirm>
                                            <Button size="small" type="primary" onClick={() => navigate(readDramaProjectPath(config.baseUrl, item.id))}>
                                                进入制作
                                            </Button>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="rounded-xl border border-dashed border-border bg-card py-16">
                        <Empty
                            image={Empty.PRESENTED_IMAGE_SIMPLE}
                            description={
                                <div className="space-y-1">
                                    <div className="text-sm font-medium text-foreground/80">还没有漫剧项目</div>
                                    <div className="text-xs text-muted-foreground">写一句故事想法，Agent 会把它拆成章节、分镜和成片。</div>
                                </div>
                            }
                        >
                            <Button type="primary" icon={<Sparkles className="size-4" />} onClick={() => setCreateOpen(true)}>
                                新建漫剧项目
                            </Button>
                        </Empty>
                    </div>
                )}
                </div>
            </div>

            <Modal open={createOpen} title="新建漫剧项目" okText="创建并进入" confirmLoading={creating} onOk={() => void create()} onCancel={() => setCreateOpen(false)} destroyOnHidden width={640}>
                <div className="flex flex-col gap-3 pt-2">
                    <label className="text-xs text-foreground/70">
                        剧名
                        <Input className="mt-1" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="例如：夜行档案" maxLength={80} />
                    </label>
                    <label className="text-xs text-foreground/70">
                        故事想法（主角、处境、核心冲突、要拍的场面）
                        <Input.TextArea className="mt-1" value={form.idea} onChange={(event) => setForm({ ...form, idea: event.target.value })} autoSize={{ minRows: 5, maxRows: 10 }} placeholder="一句话或一段原文都可以。越具体，拆出来的分镜越能拍。" maxLength={20000} />
                    </label>
                    <div className="grid gap-3 sm:grid-cols-3">
                        <label className="text-xs text-foreground/70">
                            画面风格
                            <Input className="mt-1" value={form.style} onChange={(event) => setForm({ ...form, style: event.target.value })} placeholder="国漫 / 厚涂 / 赛博" maxLength={120} />
                        </label>
                        <label className="text-xs text-foreground/70">
                            画面比例
                            <Select className="mt-1 w-full" value={form.aspectRatio} onChange={(value) => setForm({ ...form, aspectRatio: value })} options={["16:9", "9:16", "1:1", "4:3", "3:4"].map((value) => ({ value, label: value }))} />
                        </label>
                        <label className="text-xs text-foreground/70">
                            首轮章节数
                            <InputNumber className="mt-1 w-full" min={1} max={60} value={form.chapterCount} onChange={(value) => setForm({ ...form, chapterCount: Number(value) || 6 })} />
                        </label>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                        <label className="text-xs text-foreground/70">
                            分辨率
                            <Select className="mt-1 w-full" value={form.resolution} onChange={(resolution) => setForm({ ...form, resolution })} options={RESOLUTION_OPTIONS} />
                            <span className="mt-1 block text-[11px] text-muted-foreground">成片与镜头按这个档出图出片；出片时长与显存占用随档位上升。</span>
                        </label>
                        <div className="text-xs text-foreground/70">
                            背景音乐
                            <button
                                type="button"
                                onClick={() => setForm({ ...form, musicEnabled: !form.musicEnabled })}
                                className={`mt-1 flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left transition ${
                                    form.musicEnabled ? "border-violet-400/60 bg-violet-500/10" : "border-border bg-muted"
                                }`}
                            >
                                <span>
                                    <span className="block text-sm font-medium text-foreground">{form.musicEnabled ? "需要 BGM" : "不要 BGM"}</span>
                                    <span className="mt-0.5 block text-[11px] text-muted-foreground">{form.musicEnabled ? "抽取素材时一并生成配乐提示词，成片带背景音乐" : "短剧规范默认：H3 提示词只保留环境音，后期自己配乐"}</span>
                                </span>
                                <span className={`relative h-5 w-9 shrink-0 rounded-full transition ${form.musicEnabled ? "bg-violet-600" : "bg-muted-foreground/40"}`}>
                                    <span className={`absolute top-0.5 size-4 rounded-full bg-white transition-all ${form.musicEnabled ? "left-4.5" : "left-0.5"}`} />
                                </span>
                            </button>
                        </div>
                    </div>
                    <label className="flex items-start gap-2 rounded-lg bg-violet-500/10 px-3 py-2 text-xs leading-5 text-violet-800 dark:text-violet-100">
                        <input type="checkbox" className="mt-1" checked={form.agent} onChange={(event) => setForm({ ...form, agent: event.target.checked })} />
                        <span>
                            创建后直接进入 <b>Agent 无限创作</b>：自动跑设定 → 素材 → 正文 → 分镜 → 首帧 → 视频 → 成片。
                            <span className="mt-0.5 block text-[11px] text-violet-700">生成需要本地 ComfyUI 网关；先看过效果可以取消勾选，手动逐步推进。</span>
                        </span>
                    </label>
                </div>
            </Modal>
        </div>
    );
}
