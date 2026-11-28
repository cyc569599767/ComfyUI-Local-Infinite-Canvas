import { useMemo } from "react";
import { App, Button, Empty, Input, InputNumber, Select, Tag, Tooltip } from "antd";
import { BookOpen, FileText, RefreshCw, Save, Sparkles, Wand2 } from "lucide-react";

import type { DramaChapter } from "@/services/api/drama";
import type { DramaController } from "@/lib/drama/use-drama-project";
import { useDramaDraft } from "@/lib/drama/use-drama-draft";
import { useDramaSelection } from "@/lib/drama/use-drama-selection";

const STATUS_META: Record<string, { label: string; color: string }> = {
    pending: { label: "待写章纲", color: "default" },
    outlined: { label: "有章纲", color: "blue" },
    written: { label: "已写正文", color: "cyan" },
    storyboarded: { label: "已出分镜", color: "purple" },
    producing: { label: "生产中", color: "processing" },
    done: { label: "已完成", color: "green" },
};

/** 分辨率档：出图按档位换算像素，视频只认 480/720/1080，768p 会落到 720p。 */
const RESOLUTION_OPTIONS = [
    { value: "540p", label: "540p" },
    { value: "720p", label: "720p" },
    { value: "768p", label: "768p" },
    { value: "1080p", label: "1080p" },
];

/** 小说与章纲可选；后续按素材 → H3 草案 → 分镜推进。 */
export function DramaNovelTab({ drama }: { drama: DramaController }) {
    const { message } = App.useApp();
    const project = drama.project!;
    const [chapterCount, setChapterCount] = useDramaDraft(project.id, "novel.chapterCount", Math.max(6, project.chapters.length || 6));
    const [targetWords, setTargetWords] = useDramaDraft(project.id, "novel.targetWords", 1200);
    const [activeId, setActiveId] = useDramaSelection("novelChapter", project.chapters.map((chapter) => chapter.id), project.chapters[0]?.id || "");
    const [draft, setDraft] = useDramaDraft<Record<string, Partial<DramaChapter>>>(project.id, "novel.chapters", {});
    const [ideaDraft, setIdeaDraft] = useDramaDraft<string | null>(project.id, "novel.idea", null);
    const [synopsisDraft, setSynopsisDraft] = useDramaDraft<string | null>(project.id, "novel.synopsis", null);

    // 旧草稿可能保存了整章，恢复时只覆盖可编辑字段，不能冲掉后台新 H3/分镜状态。
    const editable = (value: Partial<DramaChapter> = {}): Partial<DramaChapter> => Object.fromEntries(Object.entries(value).filter(([key]) => ["title", "outline", "content", "status"].includes(key)));
    const chapters = useMemo(() => project.chapters.map((chapter) => ({ ...chapter, ...editable(draft[chapter.id]) })), [project.chapters, draft]);
    const active = chapters.find((chapter) => chapter.id === activeId) || chapters[0] || null;
    const edited = active ? draft[active.id] : undefined;
    const chapter = active || null;

    const patchChapter = (id: string, patch: Partial<DramaChapter>) => {
        setDraft((current) => {
            if (!project.chapters.some((item) => item.id === id)) return current;
            return { ...current, [id]: { ...editable(current[id]), ...patch } };
        });
    };

    const flush = async () => {
        if (!Object.keys(draft).length) return;
        const submitted = draft;
        const merged = project.chapters.map((item) => ({ ...item, ...editable(submitted[item.id]) }));
        try {
            await drama.patch({ chapters: merged });
            setDraft((current) => Object.fromEntries(Object.entries(current).filter(([id, value]) => JSON.stringify(value) !== JSON.stringify(submitted[id]))));
            message.success("章节已保存");
        } catch { /* 保存失败保留草稿，控制器展示错误。 */ }
    };

    const settings = { ...project.settings, ...drama.unsavedPatch.settings };
    const saveSettings = (patch: Partial<typeof project.settings>) => void drama.patch({ settings: { ...settings, ...patch } }).catch(() => undefined);

    /**
     * 选了云端大模型却没配好：这里的按钮都会发到网关的云端链路，直接禁用并给出入口，
     * 比让用户点下去吃到一句 502 更有用。引擎本身与 Agent 面板共用项目设置。
     */
    const cloudBlocked = project.settings.engine === "cloud" && !drama.cloudConfigured;

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
            <header className="app-tab-toolbar" data-fixed-title>
                <h2 className="app-section-title">小说与章节</h2>
                <div className="app-header-actions">
                    <Button data-execute-action type="primary" loading={drama.busy === "生成故事设定与章节"} disabled={Boolean(drama.busy) || drama.running || cloudBlocked} icon={<Sparkles className="size-4" />} onClick={() => void drama.generate({ step: "novel", chapterCount, restart: project.textGeneration?.chapters?.done !== false })}>{project.textGeneration?.chapters?.done === false ? "继续生成章节" : "生成设定与章节"}</Button>
                    <Button loading={drama.busy === "重排章节"} disabled={Boolean(drama.busy) || drama.running || cloudBlocked} icon={<RefreshCw className="size-4" />} onClick={() => void drama.generate({ step: "chapters", chapterCount, restart: project.textGeneration?.chapters?.done !== false })}>{project.textGeneration?.chapters?.done === false ? "继续章节" : "重排章节"}</Button>
                    <Button data-execute-action size="small" loading={drama.busy === "抽取素材"} disabled={Boolean(drama.busy) || drama.running || cloudBlocked} onClick={() => void drama.generate({ step: "assets", restart: project.textGeneration?.assets?.done !== false })}>抽素材库</Button>
                </div>
            </header>
            <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,0.65fr)_minmax(0,1.35fr)] gap-3 overflow-hidden xl:grid-cols-[340px_minmax(0,1fr)] xl:grid-rows-1">
            {/* 左：故事设定与生成入口 */}
            <div className="thin-scrollbar flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto pr-1">
                <section className="rounded-xl border border-border bg-card p-4">
                    <div className="app-sticky-heading mb-2 flex items-center gap-2 text-sm font-medium">
                        <BookOpen className="size-4 text-violet-600" />
                        故事想法
                    </div>
                    <Input.TextArea value={ideaDraft ?? project.idea} onChange={(event) => { const value = event.target.value; setIdeaDraft(value); void drama.patch({ idea: value }).then(() => setIdeaDraft((current) => current === value ? null : current)).catch(() => undefined); }} autoSize={{ minRows: 5, maxRows: 12 }} placeholder="主角是谁、遇到什么、要拍出什么场面。" maxLength={20000} />
                    <div className="mt-2 text-xs text-muted-foreground">梗概（生成后可手改，Agent 会按它写章节）</div>
                    <Input.TextArea className="mt-1" value={synopsisDraft ?? project.synopsis} onChange={(event) => { const value = event.target.value; setSynopsisDraft(value); void drama.patch({ synopsis: value }).then(() => setSynopsisDraft((current) => current === value ? null : current)).catch(() => undefined); }} autoSize={{ minRows: 3, maxRows: 8 }} maxLength={6000} />
                </section>

                <section className="rounded-xl border border-border bg-card p-4">
                    <div className="app-sticky-heading mb-2 flex items-center justify-between">
                        <span className="flex items-center gap-2 text-sm font-medium">
                            <Sparkles className="size-4 text-amber-500" />
                            小说与章节
                        </span>
                        <Select size="small" value={settings.engine} onChange={(engine) => saveSettings({ engine })} options={[{ value: "local", label: "本地模型" }, { value: "cloud", label: "云端模型" }]} style={{ width: 104 }} />
                    </div>
                    {cloudBlocked ? (
                        <div className="mt-2 flex items-start gap-2 rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11px] leading-4 text-amber-700 dark:text-amber-300">
                            <span className="flex-1">选中的云端大模型没配好，生成会失败。补全 Base URL / Key / 模型，或切回本地模型。</span>
                            <Button size="small" type="link" className="shrink-0 px-1" onClick={() => drama.openCloudSettings()}>
                                去配置
                            </Button>
                        </div>
                    ) : null}
                    <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                        章节数
                        <InputNumber size="small" min={1} max={60} value={chapterCount} onChange={(value) => setChapterCount(Number(value) || 6)} style={{ width: 72 }} />
                    </div>
                    <div className="mt-2 text-xs text-muted-foreground">章纲逐章生成，正文按约 400 字分段，H3 按单镜生成；每项保存后自动继续，失败保留已完成项。</div>
                    <div className="mt-3 grid grid-cols-2 gap-2 border-t border-border/60 pt-3">
                        <label className="text-[11px] text-muted-foreground">
                            画面比例
                            <Select size="small" className="mt-1 w-full" value={settings.aspectRatio} onChange={(aspectRatio) => saveSettings({ aspectRatio })} options={["16:9", "9:16", "1:1", "4:3", "3:4"].map((value) => ({ value, label: value }))} />
                        </label>
                        <label className="text-[11px] text-muted-foreground">
                            分辨率
                            <Select size="small" className="mt-1 w-full" value={settings.resolution} onChange={(resolution) => saveSettings({ resolution })} options={RESOLUTION_OPTIONS} />
                        </label>
                        <label className="text-[11px] text-muted-foreground">
                            单镜最长（秒）
                            <InputNumber size="small" className="mt-1 w-full" min={1} max={30} value={settings.maxShotSeconds} onChange={(value) => saveSettings({ maxShotSeconds: Number(value) || 8 })} />
                        </label>
                        <label className="flex cursor-pointer items-end gap-2 pb-0.5 text-[11px] text-muted-foreground">
                            <input type="checkbox" checked={settings.musicEnabled !== false} onChange={(event) => saveSettings({ musicEnabled: event.target.checked })} />
                            背景音乐
                        </label>
                    </div>
                    <label className="mt-2 block text-[11px] text-muted-foreground">
                        画面风格
                        <Input size="small" className="mt-1" value={settings.style} onChange={(event) => saveSettings({ style: event.target.value })} placeholder="国漫 / 厚涂 / 赛博" maxLength={200} />
                    </label>
                </section>

                <section className="rounded-xl border border-border bg-card p-4 text-xs leading-5 text-muted-foreground">
                    <div className="mb-1 flex items-center gap-2 text-sm font-medium text-foreground">
                        <FileText className="size-4 text-sky-600" />
                        推进顺序
                    </div>
                    核心顺序：素材 → H3 提示词草案 → 分镜 → 首帧 / 视频。正文可选，有章纲即可；分镜根据 H3 草案落地，不再调用模型，已有结果自动跳过。
                </section>
            </div>

            {/* 右：章节表 + 当前章 */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden">
                <div className="flex shrink-0 flex-wrap items-center gap-2" data-fixed-title>
                    <span className="text-sm font-medium">章节（{chapters.length}）</span>
                    <Tag color="cyan">{chapters.filter((item) => item.content).length} 章有正文</Tag>
                    <Tag color="purple">{chapters.reduce((sum, item) => sum + item.shotCount, 0)} 镜</Tag>
                    <div className="flex-1" />
                    <Button size="small" icon={<Save className="size-3.5" />} disabled={!Object.keys(draft).length} onClick={() => void flush()}>
                        保存章节
                    </Button>
                </div>

                <div className="thin-scrollbar min-h-0 flex-[0.6] overflow-auto rounded-xl border border-border bg-card">
                    {chapters.length ? (
                        <table className="w-full border-collapse text-xs">
                            <thead className="sticky top-0 z-10 bg-background text-muted-foreground">
                                <tr>
                                    <th className="w-12 p-2 text-left">#</th>
                                    <th className="w-48 p-2 text-left">章节名</th>
                                    <th className="p-2 text-left">章纲</th>
                                    <th className="w-24 p-2 text-center">正文</th>
                                    <th className="w-24 p-2 text-center">分镜</th>
                                    <th className="w-24 p-2 text-center">状态</th>
                                </tr>
                            </thead>
                            <tbody>
                                {chapters.map((item) => {
                                    const meta = STATUS_META[item.status] || STATUS_META.pending;
                                    return (
                                        <tr key={item.id} onClick={() => setActiveId(item.id)} className={`cursor-pointer border-t border-border/60 align-top hover:bg-background ${item.id === chapter?.id ? "bg-violet-500/100/10" : ""}`}>
                                            <td className="p-2 text-muted-foreground">{item.seq}</td>
                                            <td className="p-2 font-medium">{item.title}</td>
                                            <td className="p-2 text-muted-foreground">
                                                <div className="line-clamp-2">{item.outline || "—"}</div>
                                            </td>
                                            <td className="p-2 text-center tabular-nums text-muted-foreground">{item.content ? `${Math.round(item.content.length / 100) / 10}k` : "—"}</td>
                                            <td className="p-2 text-center tabular-nums text-muted-foreground">{item.shotCount || "—"}</td>
                                            <td className="p-2 text-center">
                                                <Tag color={meta.color}>{meta.label}</Tag>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    ) : (
                        <div className="flex h-40 items-center justify-center">
                            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有章节，可生成设定与章节；也可在 Agent 填写故事想法，直接建立单章并按「素材 → H3 → 分镜」推进" />
                        </div>
                    )}
                </div>

                {chapter ? (
                    <section className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden rounded-xl border border-border bg-card p-3">
                        <div className="app-tab-toolbar" data-fixed-title>
                            <span className="text-sm font-medium">第{chapter.seq}章</span>
                            <div className="app-header-actions">
                            <Button size="small" loading={drama.busy === "写正文"} disabled={Boolean(drama.busy) || drama.running || cloudBlocked} icon={<FileText className="size-3.5" />} onClick={() => void drama.generate({ step: "write", chapterId: chapter.id, targetWords })}>
                                {chapter.writing?.done === false ? `继续正文 (${chapter.writing.completedParts}/${chapter.writing.totalParts})` : "写正文"}
                            </Button>
                            <Tooltip title={!chapter.h3Plan?.length ? "请先到素材页生成素材，再到 H3 提示词页生成本章草案" : "根据 H3 草案生成分镜，不调用模型；已有分镜保留"}>
                                <Button size="small" type="primary" loading={drama.busy === "生成分镜"} disabled={Boolean(drama.busy) || drama.running || !chapter.h3Plan?.length || chapter.h3Generation?.done === false || project.shots.some((shot) => shot.chapterId === chapter.id)} icon={<Wand2 className="size-3.5" />} onClick={() => void drama.generate({ step: "storyboard", chapterId: chapter.id })}>
                                    从 H3 草案生成分镜
                                </Button>
                            </Tooltip>
                            </div>
                        </div>
                        <div className="app-scroll-body thin-scrollbar space-y-2" data-scroll-body>
                        <div className="flex flex-wrap items-center gap-2">
                            <Input aria-label="章节名称" size="small" className="min-w-[100px] max-w-[240px] flex-1" value={chapter.title} onChange={(event) => patchChapter(chapter.id, { title: event.target.value })} />
                            <Tag color={STATUS_META[chapter.status]?.color}>{STATUS_META[chapter.status]?.label}</Tag>
                            <InputNumber aria-label="正文目标字数" size="small" min={300} max={6000} step={100} value={targetWords} onChange={(value) => setTargetWords(Number(value) || 1200)} style={{ width: 78 }} />
                        </div>
                        <div className="grid min-h-[180px] grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-2">
                            <Input.TextArea value={chapter.outline} onChange={(event) => patchChapter(chapter.id, { outline: event.target.value })} placeholder="本章章纲：目标 / 阻碍 / 变化 / 章末钩子" className="h-full resize-none text-xs" />
                            <Input.TextArea value={chapter.content} onChange={(event) => patchChapter(chapter.id, { content: event.target.value, status: event.target.value ? "written" : "outlined" })} placeholder="本章正文（可直接编辑，Agent 生成的也能改）" className="h-full resize-none text-xs" />
                        </div>
                        {edited ? <div className="text-[11px] text-amber-600">本章有未保存的修改，点右上「保存章节」写入网关。</div> : null}
                        </div>
                    </section>
                ) : null}
            </div>
            </div>
        </div>
    );
}
