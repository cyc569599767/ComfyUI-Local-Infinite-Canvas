import { Pause, Play, Plus, SkipBack, Trash2 } from "lucide-react";
import { Button, Tooltip } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { CastTrack } from "@/lib/truman/animation";
import { timelineDuration } from "@/lib/truman/animation";
import { cn } from "@/lib/utils";

/**
 * 走位时间轴：一条轨道一个角色，菱形是关键帧，顶部是播放头。
 *
 * 时间轴只负责「第几秒」这个标量，不碰场景数据 —— 采样与应用在
 * animation.ts 里，播放状态由编辑器持有。这样拖动播放头只是改一个数字，
 * 不需要重建整条场景。
 */
export function CastTimeline({
    tracks,
    currentTime,
    duration,
    playing,
    selectedGroupId,
    onSeek,
    onTogglePlay,
    onSelectGroup,
    onAddKeyframe,
    onRemoveKeyframe,
    onMoveKeyframe,
}: {
    tracks: CastTrack[];
    currentTime: number;
    /** 时间轴总长（秒） */
    duration: number;
    playing: boolean;
    selectedGroupId: string;
    onSeek: (time: number) => void;
    onTogglePlay: () => void;
    onSelectGroup: (groupId: string) => void;
    onAddKeyframe: () => void;
    onRemoveKeyframe: (frameId: string) => void;
    onMoveKeyframe: (frameId: string, time: number) => void;
}) {
    const { t } = useTranslation();
    const trackRef = useRef<HTMLDivElement>(null);
    const [dragFrame, setDragFrame] = useState<string>("");

    const ticks = useMemo(() => {
        // 每秒一条小刻度，整 5 秒一条大刻度；时间轴很长时只保留大刻度，避免糊成一片。
        const step = duration > 30 ? 5 : 1;
        const result: number[] = [];
        for (let second = 0; second <= duration; second += step) result.push(second);
        return result;
    }, [duration]);

    const timeFromEvent = (clientX: number) => {
        const element = trackRef.current;
        if (!element) return 0;
        const rect = element.getBoundingClientRect();
        const ratio = (clientX - rect.left) / Math.max(1, rect.width);
        return Math.max(0, Math.min(duration, ratio * duration));
    };

    // 拖动关键帧时全局监听松手，避免鼠标移出时间轴就卡住。
    useEffect(() => {
        if (!dragFrame) return;
        const up = () => setDragFrame("");
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", up);
        return () => {
            window.removeEventListener("pointerup", up);
            window.removeEventListener("pointercancel", up);
        };
    }, [dragFrame]);

    return (
        <div className="shrink-0 border-t border-stone-200 bg-white/60 px-4 py-2 dark:border-stone-800 dark:bg-white/[.03]">
            <div className="mb-1.5 flex items-center gap-2">
                <Tooltip title={t("truman.play")}>
                    <Button type="text" size="small" shape="circle" icon={playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />} onClick={onTogglePlay} aria-label={playing ? t("truman.pause") : t("truman.play")} />
                </Tooltip>
                <Tooltip title={t("truman.rewind")}>
                    <Button type="text" size="small" shape="circle" icon={<SkipBack className="size-3.5" />} onClick={() => onSeek(0)} aria-label={t("truman.rewind")} />
                </Tooltip>
                <span className="min-w-[64px] tabular-nums text-xs text-stone-500 dark:text-stone-400">
                    {currentTime.toFixed(1)}s / {duration.toFixed(0)}s
                </span>
                <Tooltip title={t("truman.addKeyframe")}>
                    <Button type="text" size="small" icon={<Plus className="size-3.5" />} onClick={onAddKeyframe} aria-label={t("truman.addKeyframe")}>
                        <span className="text-xs">{t("truman.addKeyframe")}</span>
                    </Button>
                </Tooltip>
                {tracks.length === 0 ? <span className="text-[11px] text-stone-400">{t("truman.noTracks")}</span> : null}
            </div>

            <div className="flex gap-2">
                {/* 轨道名：点一下切换「当前在给谁打关键帧」。
                    这也是选中角色最可靠的入口 —— 人物在画面里只有几个小方块，
                    被前景建筑挡住时几乎点不到。 */}
                <div className="flex w-[76px] shrink-0 flex-col gap-1 pt-[14px]">
                    {tracks.map((track) => (
                        <button
                            key={track.groupId}
                            type="button"
                            onClick={() => onSelectGroup(track.groupId)}
                            aria-pressed={track.groupId === selectedGroupId}
                            title={track.label}
                            className={cn(
                                "h-5 cursor-pointer truncate rounded px-1.5 text-left text-[11px] transition",
                                track.groupId === selectedGroupId ? "bg-stone-200/80 font-medium dark:bg-white/10" : "text-stone-500 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5",
                            )}
                        >
                            {track.label}
                        </button>
                    ))}
                </div>

                <div className="min-w-0 flex-1">
                    {/* 刻度 + 播放头，点击任意位置跳转。 */}
                    <div
                        ref={trackRef}
                        className="relative h-[14px] cursor-pointer"
                        onPointerDown={(event) => onSeek(timeFromEvent(event.clientX))}
                        onPointerMove={(event) => {
                            if (event.buttons !== 1 || dragFrame) return;
                            onSeek(timeFromEvent(event.clientX));
                        }}
                        role="slider"
                        aria-label={t("truman.timeline")}
                        aria-valuemin={0}
                        aria-valuemax={Math.round(duration)}
                        aria-valuenow={Math.round(currentTime)}
                        tabIndex={0}
                    >
                        {ticks.map((second) => (
                            <span key={second} className="absolute top-0 h-2 w-px bg-stone-300 dark:bg-stone-600" style={{ left: `${(second / duration) * 100}%`, height: second % 5 === 0 ? 8 : 4 }} />
                        ))}
                        <span className="absolute top-0 h-full w-px bg-stone-900 dark:bg-stone-100" style={{ left: `${(currentTime / duration) * 100}%` }} />
                    </div>

                    <div className="flex flex-col gap-1 pt-0.5">
                        {tracks.map((track) => (
                            <div key={track.groupId} className="relative h-5 rounded bg-stone-100/70 dark:bg-white/5">
                                {track.keyframes.map((frame) => (
                                    <span
                                        key={frame.id}
                                        role="button"
                                        tabIndex={0}
                                        aria-label={t("truman.keyframeAt", { time: frame.time.toFixed(1) })}
                                        title={t("truman.keyframeAt", { time: frame.time.toFixed(1) })}
                                        onPointerDown={(event) => {
                                            event.stopPropagation();
                                            setDragFrame(frame.id);
                                            onSelectGroup(track.groupId);
                                            onSeek(frame.time);
                                        }}
                                        onPointerMove={(event) => {
                                            if (dragFrame !== frame.id) return;
                                            event.stopPropagation();
                                            onMoveKeyframe(frame.id, timeFromEvent(event.clientX));
                                        }}
                                        onDoubleClick={(event) => {
                                            event.stopPropagation();
                                            onRemoveKeyframe(frame.id);
                                        }}
                                        className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45 cursor-grab rounded-[1px] bg-stone-800 hover:bg-stone-950 dark:bg-stone-200 dark:hover:bg-white"
                                        style={{ left: `${(frame.time / duration) * 100}%` }}
                                    />
                                ))}
                            </div>
                        ))}
                    </div>
                </div>
            </div>

            {tracks.length ? (
                <p className="mt-1 text-[11px] leading-4 text-stone-400">{t("truman.timelineHint")}</p>
            ) : null}
        </div>
    );
}