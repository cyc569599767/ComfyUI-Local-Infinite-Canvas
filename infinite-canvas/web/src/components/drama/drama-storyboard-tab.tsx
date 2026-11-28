import { useMemo, useState } from "react";
import { App, Button, Empty, Input, Select, Tag, Tooltip } from "antd";
import { ImagePlus, PauseCircle, Play, RefreshCw, Trash2, Video } from "lucide-react";

import { DramaImage, DramaVideo } from "@/components/drama/drama-media";
import { MediaDeleteDialog } from "@/components/media-delete-dialog";
import type { DramaController } from "@/lib/drama/use-drama-project";
import { useDramaDraft } from "@/lib/drama/use-drama-draft";
import { useDramaSelection } from "@/lib/drama/use-drama-selection";
import type { DramaShot } from "@/services/api/drama";
import { previousContinuityShot, takePreviousCutFrame } from "@/lib/drama/continuity";

const STATUS_META: Record<string, { label: string; color: string }> = {
    idle: { label: "待生成", color: "default" },
    queued: { label: "排队中", color: "warning" },
    running: { label: "生成中", color: "processing" },
    done: { label: "已完成", color: "green" },
    failed: { label: "失败", color: "error" },
    cancelled: { label: "已停止", color: "default" },
};

/**
 * 分镜台。
 *
 * 按章筛选，逐镜推进：出首帧 → 出视频。队列顺序执行（本地 ComfyUI 一次只跑一条），
 * 中断后已完成的结果都在，点「继续未完成」接着跑 —— 这就是断续生成。
 */
export function DramaStoryboardTab({ drama, onOpenH3 }: { drama: DramaController; onOpenH3: () => void }) {
    const { message } = App.useApp();
    const project = drama.project!;
    const [chapterId, setChapterId] = useDramaSelection("storyboardChapter", ["all", ...project.chapters.map((chapter) => chapter.id)], "all");
    const [drafts, setDrafts] = useDramaDraft<Record<string, Partial<DramaShot>>>(project.id, "storyboard.drafts", {});
    const [deletingShot, setDeletingShot] = useState<DramaShot | null>(null);
    const [transferring, setTransferring] = useState("");
    const transferCutFrame = async (shot: DramaShot, fullClip = false) => {
        if (transferring || drama.running || drama.busy) return;
        setTransferring(shot.id);
        try {
            await flushDraft(shot.id);
            const frame = await takePreviousCutFrame(project, shot, { fullClip });
            await drama.updateShot(shot.id, { imageStorageKey: frame.storageKey, imageUrl: frame.url });
            message.success("已接入上一镜剪切点画面；原视频保留，需要时再重出视频");
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : String(cause));
        } finally {
            setTransferring("");
        }
    };

    const shots = useMemo(() => {
        const list = project.shots.map((shot) => ({ ...shot, ...drafts[shot.id] }));
        const filtered = chapterId === "all" ? list : list.filter((shot) => shot.chapterId === chapterId);
        return filtered.sort((a, b) => {
            const chapterA = project.chapters.find((chapter) => chapter.id === a.chapterId)?.seq || 0;
            const chapterB = project.chapters.find((chapter) => chapter.id === b.chapterId)?.seq || 0;
            return chapterA === chapterB ? a.seq - b.seq : chapterA - chapterB;
        });
    }, [project.shots, project.chapters, chapterId, drafts]);

    const planChapter = project.chapters.find((chapter) => (chapterId === "all" || chapter.id === chapterId) && chapter.h3Plan?.length && chapter.h3Generation?.done !== false && !project.shots.some((shot) => shot.chapterId === chapter.id));
    const pendingImage = shots.filter((shot) => !shot.imageStorageKey && !shot.imageUrl).map((shot) => shot.id);
    const pendingVideo = shots.filter((shot) => (shot.imageStorageKey || shot.imageUrl) && !shot.videoStorageKey && !shot.videoUrl).map((shot) => shot.id);
    const failed = shots.filter((shot) => shot.status === "failed").map((shot) => shot.id);
    // 重生成的候选：已有成片视频的镜头。空镜没有首帧就没法重出视频，排除掉少一堆失败。
    const regenerableVideo = shots.filter((shot) => (shot.videoStorageKey || shot.videoUrl) && (shot.imageStorageKey || shot.imageUrl)).map((shot) => shot.id);

    const deleteShot = async (shotId: string) => {
        const next = project.shots.filter((shot) => shot.id !== shotId);
        await drama.patch({ shots: next });
    };

    const flushDraft = async (shotId: string) => {
        const patch = drafts[shotId];
        if (!patch) return;
        try { await drama.updateShot(shotId, patch); } catch { return; }
        setDrafts((current) => {
            if (JSON.stringify(current[shotId]) !== JSON.stringify(patch)) return current;
            const next = { ...current };
            delete next[shotId];
            return next;
        });
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <MediaDeleteDialog targets={deletingShot ? [{ kind: "image", storageKey: deletingShot.imageStorageKey, url: deletingShot.imageUrl, label: `${deletingShot.title} / 首帧` }, { kind: "video", storageKey: deletingShot.videoStorageKey, url: deletingShot.videoUrl, label: `${deletingShot.title} / 视频` }] : null} beforeDelete={() => { if (drama.running) throw new Error("生成中的项目不能删除媒体"); }} onCancel={() => setDeletingShot(null)} onDeleted={async () => { if (deletingShot) await deleteShot(deletingShot.id); setDeletingShot(null); }} />
            <div className="app-tab-toolbar" data-fixed-title>
                <h2 className="app-section-title">分镜</h2>
                <div className="app-header-actions">
                <Select
                    size="small"
                    value={chapterId}
                    onChange={setChapterId}
                    style={{ minWidth: 200 }}
                    options={[{ value: "all", label: `全部章节（${project.shots.length} 镜）` }, ...project.chapters.map((chapter) => ({ value: chapter.id, label: `第${chapter.seq}章 ${chapter.title}（${project.shots.filter((shot) => shot.chapterId === chapter.id).length} 镜）` }))]}
                />
                <div className="flex-1" />
                <Tooltip title={planChapter ? `将「${planChapter.title}」的 H3 草案落成分镜，不调用模型` : "请先在 H3 提示词页生成草案；已有分镜保留"}>
                    <Button size="small" disabled={Boolean(transferring) || drama.running || Boolean(drama.busy) || !planChapter} onClick={() => planChapter && void drama.generate({ step: "storyboard", chapterId: planChapter.id })}>根据 H3 草案生成分镜</Button>
                </Tooltip>
                <Tooltip title="只给缺首帧的镜头出图，已有图的跳过">
                    <Button size="small" icon={<ImagePlus className="size-3.5" />} disabled={Boolean(transferring) || drama.running || !pendingImage.length} onClick={() => void drama.runShotMedia(pendingImage, { image: true, video: false }, { imageModel: project.settings.imageModel })}>
                        出首帧（{pendingImage.length}）
                    </Button>
                </Tooltip>
                <Tooltip title="按首帧生成视频；没有首帧的镜头先出图">
                    <Button size="small" icon={<Video className="size-3.5" />} disabled={Boolean(transferring) || drama.running || !pendingVideo.length} onClick={() => void drama.runShotMedia(pendingVideo, { image: false, video: true }, { videoModel: project.settings.videoModel })}>
                        出视频（{pendingVideo.length}）
                    </Button>
                </Tooltip>
                <Button size="small" icon={<Play className="size-3.5" />} disabled={Boolean(transferring) || drama.running || !(pendingImage.length || pendingVideo.length)} onClick={() => void drama.runShotMedia([...pendingImage, ...pendingVideo], { image: true, video: true }, { imageModel: project.settings.imageModel, videoModel: project.settings.videoModel })}>
                    断续生成（图+视频）
                </Button>
                <Tooltip title="把已有视频的镜头整批重出一遍，旧视频在成功后自动清掉">
                    <Button
                        size="small"
                        icon={<RefreshCw className="size-3.5" />}
                        disabled={Boolean(transferring) || drama.running || !regenerableVideo.length}
                        onClick={() => void drama.runShotMedia(regenerableVideo, { image: false, video: true }, { videoModel: project.settings.videoModel, force: true })}
                    >
                        重生成视频（{regenerableVideo.length}）
                    </Button>
                </Tooltip>
                {failed.length ? (
                    <Button size="small" icon={<RefreshCw className="size-3.5" />} disabled={Boolean(transferring) || drama.running} onClick={() => void drama.runShotMedia(failed, { image: true, video: true }, { imageModel: project.settings.imageModel, videoModel: project.settings.videoModel })}>
                        重试失败（{failed.length}）
                    </Button>
                ) : null}
                {drama.running || project.shots.some((shot) => shot.videoTask && ["pending", "running", "cancelling"].includes(shot.videoTask.status)) ? (
                    <Button size="small" danger icon={<PauseCircle className="size-3.5" />} onClick={drama.stop}>
                        停止
                    </Button>
                ) : null}
                </div>
            </div>

            {drama.running || drama.progress ? <div className="rounded-lg bg-violet-500/10 px-3 py-1.5 text-xs text-violet-700 dark:text-violet-300">{drama.progress || "正在生成…"}</div> : null}

            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
                {shots.length ? (
                    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                        {shots.map((shot) => {
                            const meta = STATUS_META[shot.status] || STATUS_META.idle;
                            const chapter = project.chapters.find((item) => item.id === shot.chapterId);
                            return (
                                <article key={shot.id} className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
                                    <div className="relative aspect-video w-full bg-muted">
                                        {shot.videoStorageKey || shot.videoUrl ? (
                                            <DramaVideo storageKey={shot.videoStorageKey} url={shot.videoUrl} className="h-full w-full" label={shot.title} />
                                        ) : (
                                            <DramaImage storageKey={shot.imageStorageKey} url={shot.imageUrl} alt={shot.title} className="h-full w-full" />
                                        )}
                                        <div className="absolute left-2 top-2 flex items-center gap-1">
                                            <Tag color={meta.color} className="!m-0">
                                                {meta.label}
                                            </Tag>
                                            {chapter ? <Tag className="!m-0">{`第${chapter.seq}章 · ${shot.seq}`}</Tag> : null}
                                        </div>
                                        {/* 有视频时主画面被视频占了；首帧单独缩略，「换首帧」才能看到效果。
                                            放右上角：左下是视频控制条，左上被状态标签占着。 */}
                                        {shot.videoStorageKey || shot.videoUrl ? (
                                            shot.imageStorageKey || shot.imageUrl ? (
                                                <div className="absolute right-2 top-2 w-16 overflow-hidden rounded border border-white/50 shadow-md" title="当前首帧">
                                                    <DramaImage storageKey={shot.imageStorageKey} url={shot.imageUrl} alt={`${shot.title} 首帧`} className="aspect-video w-full" />
                                                </div>
                                            ) : null
                                        ) : null}
                                    </div>
                                    <div className="flex flex-1 flex-col gap-2 p-3">
                                        <div className="order-first flex items-center gap-2">
                                            <Input size="small" value={shot.title} onChange={(event) => setDrafts((current) => ({ ...current, [shot.id]: { ...current[shot.id], title: event.target.value } }))} onBlur={() => void flushDraft(shot.id)} maxLength={160} />
                                            <span className="shrink-0 text-[11px] text-muted-foreground">{shot.duration}s</span>
                                        </div>
                                        <div className="flex flex-wrap gap-1 text-[11px] text-muted-foreground">
                                            {shot.shotType ? <span className="rounded bg-muted px-1.5 py-0.5">{shot.shotType}</span> : null}
                                            {shot.cameraAngle ? <span className="rounded bg-muted px-1.5 py-0.5">{shot.cameraAngle}</span> : null}
                                            {shot.videoMode ? <span className="rounded bg-muted px-1.5 py-0.5">{shot.videoMode}</span> : null}
                                        </div>
                                        <Input.TextArea
                                            size="small"
                                            className="text-xs"
                                            autoSize={{ minRows: 3, maxRows: 6 }}
                                            value={shot.positive}
                                            onChange={(event) => setDrafts((current) => ({ ...current, [shot.id]: { ...current[shot.id], positive: event.target.value } }))}
                                            onBlur={() => void flushDraft(shot.id)}
                                            placeholder="画面提示词"
                                        />
                                        {shot.dialogue ? <div className="line-clamp-2 text-[11px] text-muted-foreground">台词：{shot.dialogue}</div> : null}
                                        {shot.error ? <div className="line-clamp-2 text-[11px] text-red-500">{shot.error}</div> : null}
                                        <div className="order-first flex flex-wrap items-center justify-end gap-1" aria-label="镜头执行操作">
                                            {(() => {
                                                const previous = previousContinuityShot(project, shot);
                                                return previous?.videoStorageKey || previous?.videoUrl ? (
                                                    <>
                                                        <Tooltip title="同场景连续动作：提取上一镜在设定时长剪切点的画面作为本镜首帧，不调用图像模型。请核对开场动作与机位。">
                                                            <Button size="small" loading={transferring === shot.id} disabled={Boolean(transferring) || drama.running || Boolean(drama.busy)} onClick={() => void transferCutFrame(shot)}>接上一镜</Button>
                                                        </Tooltip>
                                                        <Tooltip title="提取上一镜实际视频尾帧，不截掉模型多生成的尾段。合成时请勾选「保留完整片段」；已有视频保留。">
                                                            <Button size="small" disabled={Boolean(transferring) || drama.running || Boolean(drama.busy)} onClick={() => void transferCutFrame(shot, true)}>接完整尾帧</Button>
                                                        </Tooltip>
                                                    </>
                                                ) : null;
                                            })()}

                                            {shot.imageStorageKey || shot.imageUrl ? (
                                                <Tooltip title="换一张首帧；已有视频会与新首帧不一致，需要的话再重出视频">
                                                    <Button size="small" icon={<RefreshCw className="size-3.5" />} disabled={Boolean(transferring) || drama.running} onClick={() => void drama.runShotMedia([shot.id], { image: true, video: false }, { imageModel: project.settings.imageModel, force: true })}>
                                                        换首帧
                                                    </Button>
                                                </Tooltip>
                                            ) : (
                                                <Button size="small" disabled={Boolean(transferring) || drama.running} onClick={() => void drama.runShotMedia([shot.id], { image: true, video: false }, { imageModel: project.settings.imageModel })}>
                                                    出图
                                                </Button>
                                            )}
                                            {shot.videoStorageKey || shot.videoUrl ? (
                                                <Tooltip title="用当前首帧重出这一镜的视频；旧视频在成功后自动清掉">
                                                    <Button size="small" icon={<RefreshCw className="size-3.5" />} disabled={Boolean(transferring) || drama.running || !(shot.imageStorageKey || shot.imageUrl)} onClick={() => void drama.runShotMedia([shot.id], { image: false, video: true }, { videoModel: project.settings.videoModel, force: true })}>
                                                        重出视频
                                                    </Button>
                                                </Tooltip>
                                            ) : (
                                                <Button size="small" disabled={Boolean(transferring) || drama.running} onClick={() => void drama.runShotMedia([shot.id], { image: true, video: true }, { imageModel: project.settings.imageModel, videoModel: project.settings.videoModel })}>
                                                    出视频
                                                </Button>
                                            )}
                                            <Button className="ml-auto" size="small" type="text" danger disabled={Boolean(transferring) || drama.running} icon={<Trash2 className="size-3.5" />} aria-label="删除镜头" onClick={() => setDeletingShot(shot)} />
                                        </div>
                                    </div>
                                </article>
                            );
                        })}
                    </div>
                ) : (
                    <div className="rounded-xl border border-dashed border-border bg-card py-16">
                        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有分镜，请先按「素材 → H3 提示词」生成草案，再落成分镜；分镜步骤不调用模型">
                            <Button onClick={onOpenH3}>去 H3 提示词页</Button>
                        </Empty>
                    </div>
                )}
            </div>
        </div>
    );
}
