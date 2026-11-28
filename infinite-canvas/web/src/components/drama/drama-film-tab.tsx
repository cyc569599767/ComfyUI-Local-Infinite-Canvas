import { useMemo, useState } from "react";
import { Button, Checkbox, Empty, Input, Tag, Tooltip } from "antd";
import { Clapperboard, Download, Film, Plus, Trash2 } from "lucide-react";

import { useDramaDraft } from "@/lib/drama/use-drama-draft";
import { DramaVideo } from "@/components/drama/drama-media";
import { MediaDeleteDialog } from "@/components/media-delete-dialog";
import type { DramaFilm } from "@/services/api/drama";
import type { DramaController } from "@/lib/drama/use-drama-project";

/** 成片：选章节 → 按顺序拼镜头视频 → 留一条可下载的成片记录。 */
export function DramaFilmTab({ drama, onOpenStoryboard }: { drama: DramaController; onOpenStoryboard: () => void }) {
    const project = drama.project!;
    const [selected, setSelected] = useDramaDraft<string[]>(project.id, "film.selected", []);
    const [title, setTitle] = useDramaDraft(project.id, "film.title", "");
    const [fullClips, setFullClips] = useDramaDraft(project.id, "film.fullClips", false);
    const [deletingFilm, setDeletingFilm] = useState<DramaFilm | null>(null);

    const chapters = useMemo(
        () =>
            project.chapters.map((chapter) => {
                const shots = project.shots.filter((shot) => shot.chapterId === chapter.id);
                return { chapter, shots, ready: shots.filter((shot) => shot.videoStorageKey || shot.videoUrl).length };
            }),
        [project.chapters, project.shots],
    );

    const readyChapters = chapters.filter((item) => item.ready > 0);
    const chosen = selected.length ? selected : readyChapters.map((item) => item.chapter.id);
    const chosenShots = chapters.filter((item) => chosen.includes(item.chapter.id)).flatMap((item) => item.shots.filter((shot) => shot.videoStorageKey || shot.videoUrl));
    const totalSeconds = chosenShots.reduce((sum, shot) => sum + (Number(shot.duration) || 5), 0);

    const removeFilm = async (id: string) => {
        await drama.patch({ films: project.films.filter((film) => film.id !== id) });
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
            <section className="flex min-h-0 max-h-[55%] shrink-0 flex-col rounded-xl border border-border bg-card p-3">
                <div className="app-tab-toolbar" data-fixed-title>
                    <span className="flex items-center gap-2 text-sm font-medium">
                        <Clapperboard className="size-4 text-violet-600" />
                        合成成片
                    </span>
                    <div className="app-header-actions">
                    <Tag color="purple">{chosenShots.length} 段视频</Tag>
                    <Tag>{fullClips ? "按实际完整时长" : `${totalSeconds}s`}</Tag>
                    <Tooltip title="模型可能输出超出设定时长的语音。开启后读取真实视频时长完整拼接，避免按分镜时长截掉尾音；总时长可能变长。">
                        <Checkbox checked={fullClips} disabled={drama.running} onChange={(event) => setFullClips(event.target.checked)}>保留完整片段</Checkbox>
                    </Tooltip>
                    <div className="flex-1" />
                    <Input size="small" className="max-w-[220px]" value={title} onChange={(event) => setTitle(event.target.value)} placeholder={`成片 ${project.films.length + 1}`} maxLength={80} />
                    <Tooltip title="按章节顺序拼接选中章节里所有已生成的镜头视频（走网关 ffmpeg）">
                        <Button data-execute-action size="small" type="primary" icon={<Film className="size-3.5" />} disabled={drama.running || !chosenShots.length} loading={drama.running && Boolean(drama.progress?.includes("合成"))} onClick={() => void drama.mergeFilm(chosen, title.trim() || undefined, { fullClips })}>
                            开始合成（{chosenShots.length} 段）
                        </Button>
                    </Tooltip>
                    </div>
                </div>
                {drama.running || drama.progress ? <div className="mt-2 rounded-lg bg-violet-500/10 px-3 py-1.5 text-xs text-violet-700 dark:text-violet-300">{drama.progress || "处理中…"}</div> : null}

                <div className="thin-scrollbar mt-3 max-h-[220px] space-y-1 overflow-y-auto">
                    {chapters.length ? (
                        chapters.map(({ chapter, shots, ready }) => (
                            <label key={chapter.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-background">
                                <Checkbox checked={chosen.includes(chapter.id)} onChange={(event) => setSelected(event.target.checked ? [...new Set([...chosen, chapter.id])] : chosen.filter((id) => id !== chapter.id))} />
                                <span className="font-medium">
                                    第{chapter.seq}章 {chapter.title}
                                </span>
                                <span className="text-muted-foreground">
                                    {ready}/{shots.length} 段可合成
                                </span>
                                {ready === 0 ? <Tag className="!m-0">还没有视频</Tag> : null}
                            </label>
                        ))
                    ) : (
                        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有章节" />
                    )}
                </div>
            </section>

            <section className="flex min-h-0 flex-1 flex-col gap-2">
                <div className="flex shrink-0 items-center gap-2" data-fixed-title>
                    <span className="text-sm font-medium">成片库（{project.films.length}）</span>
                    <div className="flex-1" />
                    {!project.films.length ? <span className="text-[11px] text-muted-foreground">合成后的成片会留在这里，可直接播放或下载。</span> : null}
                </div>
                <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
                    {project.films.length ? (
                        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                            {project.films.map((film) => (
                                <article key={film.id} className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
                                    {film.storageKey || film.url ? <DramaVideo storageKey={film.storageKey} url={film.url} className="aspect-video w-full" label={film.title} /> : <div className="flex aspect-video items-center justify-center bg-muted text-muted-foreground/70"><Film className="size-6" /></div>}
                                    <div className="flex items-center gap-2 p-3">
                                        <div className="min-w-0 flex-1">
                                            <div className="truncate text-sm font-medium">{film.title}</div>
                                            <div className="text-[11px] text-muted-foreground">
                                                {film.shotCount} 段 · {film.duration}s · {new Date(film.createdAt).toLocaleString("zh-CN", { hour12: false })}
                                            </div>
                                        </div>
                                        <Button size="small" type="text" danger icon={<Trash2 className="size-3.5" />} aria-label="删除成片记录" disabled={drama.running} onClick={() => setDeletingFilm(film)} />
                                    </div>
                                </article>
                            ))}
                        </div>
                    ) : (
                        <div className="rounded-xl border border-dashed border-border bg-card py-14">
                            <Empty
                                image={Empty.PRESENTED_IMAGE_SIMPLE}
                                description={
                                    <div className="space-y-1">
                                        <div className="text-sm text-foreground/80">还没有成片</div>
                                        <div className="text-xs text-muted-foreground">先给镜头出视频，再在上面选章节合成。</div>
                                    </div>
                                }
                            >
                                <Button icon={<Plus className="size-4" />} onClick={onOpenStoryboard}>
                                    去生成镜头视频
                                </Button>
                            </Empty>
                        </div>
                    )}
                </div>
            </section>
            <MediaDeleteDialog targets={deletingFilm ? [{ kind: "video", storageKey: deletingFilm.storageKey, url: deletingFilm.url, label: deletingFilm.title }] : null} beforeDelete={() => { if (drama.running) throw new Error("生成中的项目不能删除媒体"); }} onCancel={() => setDeletingFilm(null)} onDeleted={async () => { if (deletingFilm) await removeFilm(deletingFilm.id); setDeletingFilm(null); }} />
        </div>
    );
}
