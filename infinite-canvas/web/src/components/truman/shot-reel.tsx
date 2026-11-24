import { BlockoutSvg } from "@/components/truman/blockout-svg";
import { cn } from "@/lib/utils";
import type { BlockoutScene } from "@/lib/truman/blockout";

/**
 * 镜头条：同一处片场的多机位并排陈列，中间那格是当前机位。
 *
 * 两处刻意做成「像监视器」：
 * 1. 两侧用遮罩渐隐，暗示这是一条可以横向拖的时间线，不是卡片列表；
 * 2. 当前格右上角有 REC 闪烁点 —— 让人一眼看出「现在拍的是这个机位」。
 * 装饰性大于功能性：真正的机位切换在下面的场景编辑器里。
 */
export function ShotReel({ scene, aspect, accent, activeIndex, onSelect }: { scene: BlockoutScene; aspect: string; accent: string; activeIndex: number; onSelect?: (index: number) => void }) {
    return (
        <div className="relative mb-6 mt-1" aria-hidden={!onSelect}>
            <div
                className="flex items-center justify-center gap-3 overflow-hidden px-2 pb-4 pt-2"
                style={{ maskImage: "linear-gradient(90deg, transparent, #000 14%, #000 86%, transparent)", WebkitMaskImage: "linear-gradient(90deg, transparent, #000 14%, #000 86%, transparent)" }}
            >
                {scene.cameras.map((camera, index) => {
                    const active = index === activeIndex;
                    return (
                        <button
                            key={camera.id}
                            type="button"
                            onClick={() => onSelect?.(index)}
                            aria-label={camera.name}
                            aria-pressed={active}
                            disabled={!onSelect}
                            className={cn(
                                "group relative shrink-0 overflow-hidden rounded-[10px] border transition-all duration-300",
                                active ? "border-stone-900/60 opacity-100 shadow-lg dark:border-stone-100/60" : "border-stone-900/10 opacity-70 hover:opacity-90 dark:border-white/10",
                                onSelect ? "cursor-pointer" : "cursor-default",
                            )}
                            style={{ width: active ? 224 : 176, aspectRatio: "16 / 9" }}
                        >
                            <BlockoutSvg scene={scene} camera={camera} aspect={aspect} accent={accent} className="absolute inset-0 size-full bg-gradient-to-b from-stone-300 to-stone-100 text-stone-500 dark:from-stone-900 dark:to-stone-800 dark:text-stone-400" />
                            <span className="absolute bottom-1.5 left-1.5 rounded bg-black/45 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums tracking-wider text-white/85">
                                {String(index + 1).padStart(2, "0")}&nbsp;&nbsp;{camera.name}
                            </span>
                            {active ? (
                                <span className="absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded bg-black/45 px-1.5 py-0.5 text-[10px] font-semibold tracking-wider text-white/85">
                                    <span className="size-1.5 rounded-full bg-red-500 motion-safe:animate-pulse" />
                                    REC
                                </span>
                            ) : null}
                        </button>
                    );
                })}
            </div>

            {/* 刻度条：只是视觉参照，不代表真实时长。 */}
            <div className="relative -mt-2 h-8">
                <span
                    className="absolute inset-x-0 top-0 h-2.5"
                    style={{
                        backgroundImage:
                            "repeating-linear-gradient(90deg, currentColor 0 1px, transparent 1px 48px), repeating-linear-gradient(90deg, currentColor 0 1px, transparent 1px 12px)",
                        backgroundSize: "100% 10px, 100% 5px",
                        backgroundRepeat: "no-repeat",
                        opacity: 0.3,
                        maskImage: "linear-gradient(90deg, transparent, #000 14%, #000 86%, transparent)",
                        WebkitMaskImage: "linear-gradient(90deg, transparent, #000 14%, #000 86%, transparent)",
                    }}
                />
                <span className="absolute left-1/2 top-3.5 -translate-x-1/2 whitespace-nowrap rounded-full bg-stone-900 px-2 py-0.5 text-[10px] font-semibold tabular-nums tracking-wide text-white dark:bg-stone-100 dark:text-stone-900">
                    00:00:12:08
                    <span className="absolute bottom-full left-1/2 -ml-px h-5 w-0.5 bg-stone-900 dark:bg-stone-100" />
                </span>
            </div>
        </div>
    );
}