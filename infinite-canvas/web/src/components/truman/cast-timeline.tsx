import { Pause, Play, Plus, SkipBack, Trash2 } from "lucide-react";
import { Button, Select, Tooltip } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { CastKeyframe, CastTrack, EaseName } from "@/lib/truman/animation";
import { EASES, resolveEase, trackCurvePaths } from "@/lib/truman/animation";
import { cn } from "@/lib/utils";

const EASE_LABEL_KEYS: Record<EaseName, string> = {
    linear: "truman.easeLinear",
    easeIn: "truman.easeIn",
    easeOut: "truman.easeOut",
    easeInOut: "truman.easeInOut",
    hold: "truman.easeHold",
};

/**
 * 走位时间轴：一条轨道一个角色，菱形是关键帧，顶部是播放头。
 *
 * 时间轴只负责「第几秒」这个标量，不碰场景数据 —— 采样与应用在
 * animation.ts 里，播放状态由编辑器持有。这样拖动播放头只是改一个数字，
 * 不需要重建整条场景。
 *
 * 缓动曲线挂在**起点帧**上（描述「从这一帧走到下一帧」），所以点中一个关键帧后，
 * 工具栏出现曲线下拉；末帧没有下一帧，曲线入口就置灰。
 */
export function CastTimeline({
    tracks,
    currentTime,
    duration,
    playing,
    selectedGroupIds,
    onSeek,
    onTogglePlay,
    onSelectGroup,
    onAddKeyframe,
    onRemoveKeyframe,
    onMoveKeyframe,
    onSetKeyframeEase,
    onRemoveFrameAt,
}: {
    tracks: CastTrack[];
    currentTime: number;
    /** 时间轴总长（秒） */
    duration: number;
    playing: boolean;
    /** 选中的角色组（可多选）。空数组表示还没选过，界面按「无选中」显示。 */
    selectedGroupIds: string[];
    onSeek: (time: number) => void;
    onTogglePlay: () => void;
    onSelectGroup: (groupId: string) => void;
    onAddKeyframe: () => void;
    onRemoveKeyframe: (frameId: string) => void;
    onMoveKeyframe: (frameId: string, time: number) => void;
    onSetKeyframeEase: (frameId: string, ease: EaseName) => void;
    /** 删掉当前时刻所有轨道的帧（「这一拍不要了」）。 */
    onRemoveFrameAt: (time: number) => void;
}) {
    const { t } = useTranslation();
    const trackRef = useRef<HTMLDivElement>(null);
    const [dragFrame, setDragFrame] = useState<string>("");
    const [selectedFrameId, setSelectedFrameId] = useState("");

    const ticks = useMemo(() => {
        // 每秒一条小刻度，整 5 秒一条大刻度；时间轴很长时只保留大刻度，避免糊成一片。
        const step = duration > 30 ? 5 : 1;
        const result: number[] = [];
        for (let second = 0; second <= duration; second += step) result.push(second);
        return result;
    }, [duration]);

    /** 选中的关键帧、它后面还有没有帧（决定曲线能不能调），以及它实际生效的曲线。 */
    const selected = useMemo(() => {
        for (const track of tracks) {
            const index = track.keyframes.findIndex((frame) => frame.id === selectedFrameId);
            if (index === -1) continue;
            return { frame: track.keyframes[index]!, index, frames: track.keyframes, hasNext: index < track.keyframes.length - 1 };
        }
        return null;
    }, [tracks, selectedFrameId]);

    // 被删掉的帧不该继续占着选中态，否则工具栏会显示一个不存在的帧的曲线。
    useEffect(() => {
        if (selectedFrameId && !selected) setSelectedFrameId("");
    }, [selected, selectedFrameId]);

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

    /** 悬停提示显示「实际生效」的曲线，而不是字段值 —— 缺省时字段是空的，但动画是有曲线的。 */
    /** 当前时刻有哪些轨道有帧 —— 决定「删除这一拍」能不能点。 */
    const framesHere = useMemo(() => tracks.flatMap((track) => track.keyframes.filter((frame) => Math.abs(frame.time - currentTime) <= 0.08)), [tracks, currentTime]);

    const frameTitle = (frames: CastKeyframe[], index: number) => {
        const frame = frames[index]!;
        const isLast = index === frames.length - 1;
        const ease = t(EASE_LABEL_KEYS[resolveEase(frames, index)]);
        const head = t("truman.keyframeAt", { time: frame.time.toFixed(1) });
        return isLast ? head : `${head} · ${t("truman.easeOnFrame", { ease })}`;
    };

    return (
        <div className="shrink-0 border-t border-stone-200 bg-white/60 px-4 py-2 dark:border-stone-800 dark:bg-white/[.03]">
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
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
                {/* 删「这一拍」而不是逐个点菱形：群戏里删一帧通常指所有角色在这一刻的记录，
                    只删其中一条会留下半拍。没有帧时置灰，避免点了没反应。 */}
                <Tooltip title={t("truman.removeFrameAt")}>
                    <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} disabled={!framesHere.length} onClick={() => onRemoveFrameAt(currentTime)} aria-label={t("truman.removeFrameAt")} />
                </Tooltip>

                {/* 缓动：选中关键帧后才出现。曲线属于「这一帧到下一帧」，末帧启用没有意义。 */}
                {selected ? (
                    <div className="ml-1 flex items-center gap-1.5">
                        <span className="text-[11px] text-stone-400">{t("truman.easeForSegment")}</span>
                        <Select
                            size="small"
                            value={resolveEase(selected.frames, selected.index)}
                            disabled={!selected.hasNext}
                            onChange={(value: EaseName) => onSetKeyframeEase(selected.frame.id, value)}
                            options={EASES.map((ease) => ({ value: ease, label: t(EASE_LABEL_KEYS[ease]) }))}
                            className="min-w-[104px]"
                            aria-label={t("truman.ease")}
                            popupMatchSelectWidth={false}
                        />
                        {selected.hasNext ? null : <span className="text-[11px] text-stone-400">{t("truman.easeLastFrame")}</span>}
                    </div>
                ) : null}

                {tracks.length === 0 ? <span className="text-[11px] text-stone-400">{t("truman.noTracks")}</span> : null}
            </div>

            <div className="flex gap-2">
                {/* 轨道名：点一下切换「当前在给谁打关键帧」。
                    这也是选中角色最可靠的入口 —— 人物在画面里只有几个小方块，
                    被前景建筑挡住时几乎点不到。 */}
                <div className="flex w-[76px] shrink-0 flex-col gap-1 pt-[14px]">
                    {tracks.map((track) => {
                        const checked = selectedGroupIds.includes(track.groupId);
                        return (
                            <button
                                key={track.groupId}
                                type="button"
                                onClick={() => onSelectGroup(track.groupId)}
                                aria-pressed={checked}
                                // 多选时仍显示哪些轨道参与：「记录走位」会同时给它们打帧。
                                title={checked ? `${track.label}（已选）` : track.label}
                                className={cn(
                                    "h-5 cursor-pointer truncate rounded px-1.5 text-left text-[11px] transition",
                                    checked ? "bg-stone-200/80 font-medium dark:bg-white/10" : "text-stone-500 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5",
                                )}
                            >
                                {track.label}
                            </button>
                        );
                    })}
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
                        {tracks.map((track) => {
                            // 曲线要贴住这条轨自己的首末关键帧，不能占满整条时间轴 ——
                            // 否则 0 秒才开始走位的角色，曲线会从 0 秒一直平到 2 秒。
                            const trackStart = track.keyframes.length ? Math.min(...track.keyframes.map((frame) => frame.time)) : 0;
                            const trackFinish = track.keyframes.length ? Math.max(...track.keyframes.map((frame) => frame.time)) : 0;
                            return (
                            <div key={track.groupId} className="relative h-5 rounded bg-stone-100/70 dark:bg-white/5">
                                {/* 走位曲线：y 是「已走完全程的百分之几」，x 是时间。
                                    线平 = 几乎不动（缓入的起步、hold 的保持），线陡 = 走得快。
                                    用 SVG 而不是 border：曲线形状才是要表达的信息，
                                    虚线/实线只能区分「是不是 hold」。 */}
                                {track.keyframes.length > 1 && trackFinish > trackStart ? (
                                    <span
                                        aria-hidden
                                        className="pointer-events-none absolute inset-y-0"
                                        style={{ left: `${(trackStart / duration) * 100}%`, width: `${((trackFinish - trackStart) / duration) * 100}%` }}
                                    >
                                        <svg viewBox="0 0 100 20" preserveAspectRatio="none" className="size-full overflow-visible">
                                            {trackCurvePaths(track.keyframes).map((segment, index) => (
                                                <path
                                                    key={index}
                                                    d={segment.path}
                                                    fill="none"
                                                    stroke="currentColor"
                                                    strokeWidth={1.4}
                                                    strokeLinecap="round"
                                                    strokeDasharray={segment.ease === "hold" ? "2 2" : undefined}
                                                    vectorEffect="non-scaling-stroke"
                                                    // 比轨道底色明显更深：淡一点就只剩「有条线」而读不出形状。
                                                    className={segment.ease === "hold" ? "text-stone-500 dark:text-stone-400" : "text-stone-600 dark:text-stone-300"}
                                                />
                                            ))}
                                        </svg>
                                    </span>
                                ) : null}
                                {track.keyframes.map((frame, frameIndex) => (
                                    <span
                                        key={frame.id}
                                        role="button"
                                        tabIndex={0}
                                        aria-label={frameTitle(track.keyframes, frameIndex)}
                                        title={frameTitle(track.keyframes, frameIndex)}
                                        aria-pressed={frame.id === selectedFrameId}
                                        onPointerDown={(event) => {
                                            event.stopPropagation();
                                            setDragFrame(frame.id);
                                            setSelectedFrameId(frame.id);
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
                                        className={cn(
                                            "absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 cursor-grab",
                                            // hold 渲染成小方块（不旋转），其余是菱形 —— 硬切和插值一眼可分。
                                            resolveEase(track.keyframes, frameIndex) === "hold" && frameIndex < track.keyframes.length - 1 ? "rounded-[1px]" : "rotate-45 rounded-[1px]",
                                            frame.id === selectedFrameId
                                                ? "bg-amber-500 ring-2 ring-amber-300 dark:bg-amber-400 dark:ring-amber-500/50"
                                                : "bg-stone-800 hover:bg-stone-950 dark:bg-stone-200 dark:hover:bg-white",
                                        )}
                                        style={{ left: `${(frame.time / duration) * 100}%` }}
                                    />
                                ))}
                            </div>
                            );
                        })}
                    </div>
                </div>
            </div>

            {tracks.length ? (
                <p className="mt-1 text-[11px] leading-4 text-stone-400">
                    {t("truman.timelineHint")} {t("truman.easeHint")}
                </p>
            ) : null}
        </div>
    );
}
