import { ArrowLeft, Camera, Clapperboard, Download, Plus, Redo2, RotateCcw, RotateCw, Trash2, Undo2 } from "lucide-react";
import { App, Button, Input, Select, Slider, Tooltip } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { BlockoutCanvas } from "@/components/truman/blockout-canvas";
import { BlockoutSvg } from "@/components/truman/blockout-svg";
import { CastTimeline } from "@/components/truman/cast-timeline";
import { useTrumanHistory, type TrumanSnapshot } from "@/components/truman/use-truman-history";
import { useTrumanStore, type TrumanScene } from "@/stores/use-truman-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { applyAnimation, castAnchor, castFacingOf, castGroups, moveKeyframe, movedCastGroups, removeKeyframe, removeKeyframesAt, seedTracks, setKeyframeEase, timelineDuration, trackAnchorAt, upsertKeyframe, upsertKeyframes } from "@/lib/truman/animation";
import { PRIMITIVES, addCamera, addPrimitive, buildSceneFromPrompt, faceCastGroup, moveCastGroup, removeBlock, removeCamera, rotateObject, scaleObject, type BlockoutPrimitive } from "@/lib/truman/scene-builder";
import { selectedBounds } from "@/lib/truman/pick";
import type { CastFacing } from "@/lib/truman/cast-geometry";
import { canRecordVideo, downloadBlob, recordBlockoutVideo } from "@/lib/truman/video-export";
import type { BlockoutCamera } from "@/lib/truman/blockout";
import { cn } from "@/lib/utils";

const ASPECTS = ["16:9", "9:16", "2.39:1", "1.85:1", "4:3"];
const DURATIONS = ["auto", "5", "10", "15"];
/** 场景尚未加载时给历史栈用的占位快照；永远等于初始值，不会记出历史。 */
const EMPTY_SNAPSHOT: TrumanSnapshot = { scene: { blocks: [], cameras: [] }, tracks: [] };
const PRIMITIVE_LABEL_KEYS: Record<BlockoutPrimitive, string> = {
    building: "truman.primBuilding",
    wall: "truman.primWall",
    box: "truman.primBox",
    road: "truman.primRoad",
    person: "truman.primPerson",
    car: "truman.primCar",
    tree: "truman.primTree",
    lamp: "truman.primLamp",
};

/**
 * 场景编辑器：左边是可点选/拖动的白模画面，右边是机位、参数与物件控制。
 *
 * 原版 Toonflow 是弹出一个远程插件渲染的三维编辑器；本项目改成
 * 「二维白模 + 参数化机位」：镜头全部是数据（方位角/俯仰/距离/焦距），
 * 滑块一动就重算投影，没有任何 3D 运行时开销，也方便导出成图。
 *
 * 新增的编辑能力（原版靠 3D 编辑器提供）：
 * - 点选方块，拖动改位置（按整组移动，不会把人拆散）；
 * - 添加预设物件（建筑/墙/体块/路面/人物/车/树/路灯）；
 * - 删除选中的物件与机位。
 */
export function TrumanSceneEditor({ sceneId, onBack }: { sceneId: string; onBack: () => void }) {
    const { t } = useTranslation();
    // 用 App.useApp 取 message 而不是 antd 的静态 message：
    // 静态版脱离 ConfigProvider，在暗色主题下会是白底黑字，很跳。
    const { message } = App.useApp();
    const theme = useThemeStore((state) => state.theme);
    const accent = theme === "dark" ? "#a5b4fc" : "#4f46e5";
    const scenes = useTrumanStore((state) => state.scenes);
    const updateScene = useTrumanStore((state) => state.updateScene);
    const scene = scenes.find((item) => item.id === sceneId);
    const [aspect, setAspect] = useState(scene?.aspect || "16:9");
    const [activeCameraId, setActiveCameraId] = useState(scene?.activeCameraId || scene?.scene.cameras[0]?.id || "");
    const [selectedBlockId, setSelectedBlockId] = useState("");
    const [exporting, setExporting] = useState(false);
    // 视频导出：进度 0..1，null 表示没在录。
    const [videoProgress, setVideoProgress] = useState<number | null>(null);
    // 播放状态：时间点、是否在播、当前给哪个角色打关键帧。
    const [time, setTime] = useState(0);
    const [playing, setPlaying] = useState(false);
    /**
     * 选中的角色组（可多选）。
     *
     * 群戏里「所有人一起停下 / 一起开走」是常态，逐个点「记录走位」既慢
     * 又容易漏掉一个 —— 漏掉的那个会在别人停住时继续走，剪出来才发现。
     *
     * 第一个元素是「主选中」：右侧选中面板、单角色操作都跟着它走。
     * 这样多选不会把「我现在在改谁」这件事弄丢。
     */
    const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
    const selectedGroupId = selectedGroupIds[0] || "";

    useEffect(() => {
        if (!scene) return;
        setAspect(scene.aspect);
        setActiveCameraId(scene.activeCameraId || scene.scene.cameras[0]?.id || "");
        setSelectedBlockId("");
        setTime(0);
        setPlaying(false);
        setSelectedGroupIds([castGroups(scene.scene)[0]?.groupId || ""]);
    }, [scene?.id]);

    const camera = useMemo(() => scene?.scene.cameras.find((item) => item.id === activeCameraId) || scene?.scene.cameras[0], [scene, activeCameraId]);
    const selectedBlock = useMemo(() => scene?.scene.blocks.find((item) => item.id === selectedBlockId), [scene, selectedBlockId]);
    const selectedInfo = useMemo(() => (scene && selectedBlock ? selectedBounds(scene.scene, selectedBlock) : null), [scene, selectedBlock]);
    const tracks = scene?.tracks || [];
    const groups = useMemo(() => (scene ? castGroups(scene.scene) : []), [scene]);
    // 画面按当前时间采样后再渲染：暂停时就是一张静帧，播放时逐帧前进。
    const animatedScene = useMemo(() => (scene ? applyAnimation(scene.scene, tracks, time) : null), [scene, tracks, time]);
    const timeline = useMemo(() => timelineDuration(tracks, scene?.duration || "auto"), [tracks, scene?.duration]);

    /**
     * 撤销 / 重做。
     *
     * 只把「场景 + 关键帧」纳入历史：画幅、场景名、当前机位这些改了也不影响画面，
     * 把它们也记进去只会让用户按十几次撤销才回到想回的那一步。
     *
     * scene 可能还没加载出来（下面有早返回），hook 不能条件调用，
     * 所以这里用一个模块级空场景兜底 —— 它永远等于初始值，不会记出历史。
     */
    const historySnapshot = useMemo(() => ({ scene: scene?.scene || EMPTY_SNAPSHOT.scene, tracks }), [scene?.scene, tracks]);
    const history = useTrumanHistory(scene?.id || "", historySnapshot, (snapshot) => {
        if (!scene) return;
        updateScene(scene.id, { scene: snapshot.scene, tracks: snapshot.tracks });
        // 撤销掉「添加物件」时那个方块已经不存在了，右侧面板会指向空 -> 清掉；
        // 但如果只是撤销了一次拖动，物件还在，就不该把选中弄丢（用户还要接着调）。
        setSelectedBlockId((current) => (snapshot.scene.blocks.some((item) => item.id === current) ? current : ""));
    });

    // 播放循环：用 requestAnimationFrame 而不是 setInterval，
    // 掉帧时按真实经过时间推进，动画不会越播越慢。
    const frameRef = useRef<number>(0);
    const lastTickRef = useRef<number>(0);
    useEffect(() => {
        if (!playing) return;
        lastTickRef.current = performance.now();
        const step = (now: number) => {
            const delta = (now - lastTickRef.current) / 1000;
            lastTickRef.current = now;
            setTime((current) => {
                const next = current + delta;
                // 播到末尾停住并回到 0：预演是循环看走位，不是线性播放器。
                if (next >= timeline) {
                    setPlaying(false);
                    return 0;
                }
                return next;
            });
            frameRef.current = requestAnimationFrame(step);
        };
        frameRef.current = requestAnimationFrame(step);
        return () => cancelAnimationFrame(frameRef.current);
    }, [playing, timeline]);

    if (!scene || !camera) {
        return (
            <div className="grid h-full place-items-center text-sm text-stone-500">
                <div className="flex flex-col items-center gap-3">
                    <span>{t("truman.sceneMissing")}</span>
                    <Button onClick={onBack}>{t("truman.backToLibrary")}</Button>
                </div>
            </div>
        );
    }

    const patchCamera = (patch: Partial<BlockoutCamera>) => {
        updateScene(scene.id, { scene: { ...scene.scene, cameras: scene.scene.cameras.map((item) => (item.id === camera.id ? { ...item, ...patch } : item)) } });
    };
    /**
     * 走位按钮（前后左右/转向）。
     *
     * 语义与「拖角色」一致：动的是**当前时刻的画面**，因此写进关键帧而不是基准场景。
     * 一开始这里直接改基准场景，结果 t=3 时点「向前」画面纹丝不动 ——
     * 因为画面读的是关键帧采样，而按钮改的是另一份数据。
     */
    const setCast = (action: "advance" | "back" | "left" | "right" | "turn") => {
        const targets = activeCastIds();
        if (!targets.length) return;
        const delta = 40;
        let base = animatedScene || scene.scene;
        const entries: Array<{ groupId: string; anchor: { x: number; y: number }; label: string; facing: CastFacing }> = [];
        // 逐个角色在**同一份基准画面**上连续推进，最后一次性写回：
        // 若每个角色都各自 updateScene，后一个会覆盖前一个的状态。
        for (const groupId of targets) {
            // 「转向」是**切换**朝向，不是「转到朝北」：调用 faceCastGroup 的默认参数
            // 会每次都转到 ns，于是在 ns 上连点两次毫无反应。这里显式传反向。
            const flipped: CastFacing = castFacingOf(base, groupId) === "ns" ? "ew" : "ns";
            base =
                action === "advance"
                    ? moveCastGroup(base, groupId, 0, -delta)
                    : action === "back"
                      ? moveCastGroup(base, groupId, 0, delta)
                      : action === "left"
                        ? moveCastGroup(base, groupId, -delta, 0)
                        : action === "right"
                          ? moveCastGroup(base, groupId, delta, 0)
                          : faceCastGroup(base, groupId, flipped === "ns" ? "north" : "east");
            const anchor = castAnchor(base, groupId);
            if (!anchor) continue;
            // 朝向必须一起写进关键帧：渲染是按关键帧重新摆位的，
            // 只存 x/y 的话「转向」的宽深变化会被覆盖率掉，点了纹丝不动。
            entries.push({ groupId, anchor, label: castLabel(groupId), facing: castFacingOf(base, groupId) });
        }
        if (!entries.length) return;
        updateScene(scene.id, { tracks: upsertKeyframes(tracks.length ? tracks : seedTracks(scene.scene, []), time, entries) });
    };
    const resetScene = () => {
        // 恢复成「按原描述重新生成」的状态：改坏了不必重建整个场景。
        const { scene: rebuilt } = buildSceneFromPrompt(scene.prompt || scene.title);
        updateScene(scene.id, { scene: rebuilt, tracks: [], activeCameraId: rebuilt.cameras[0]?.id || "" });
        setActiveCameraId(rebuilt.cameras[0]?.id || "");
        setSelectedBlockId("");
        setSelectedGroupIds([castGroups(rebuilt)[0]?.groupId || ""]);
        setTime(0);
        setPlaying(false);
    };
    const insertPrimitive = (primitive: BlockoutPrimitive) => {
        // 摆在新物件不重叠的位置：沿场地中心附近找一处空位，逐次外移。
        const base = selectedInfo ? { x: selectedInfo.maxX + 40, y: selectedInfo.minY } : { x: 420, y: 640 };
        updateScene(scene.id, { scene: addPrimitive(scene.scene, primitive, base.x, base.y) });
    };
    const deleteSelected = () => {
        if (!selectedBlockId) return;
        const result = removeBlock(scene.scene, selectedBlockId);
        updateScene(scene.id, { scene: result.scene });
        setSelectedBlockId("");
    };

    /** 角色组的显示名（「角色 1」而不是 cast-0）。 */
    const castLabel = (groupId: string) => groups.find((group) => group.groupId === groupId)?.label || groupId;

    /**
     * 当前要操作的角色组。
     *
     * 多选为空时退到第一个角色：用户可能还没点过角色就按了「向前」，
     * 这时什么都不做会让人以为按钮坏了。选过一个就只作用于选区。
     */
    const activeCastIds = () => {
        const picked = selectedGroupIds.filter((id) => groups.some((group) => group.groupId === id));
        return picked.length ? picked : groups[0]?.groupId ? [groups[0].groupId] : [];
    };

    /**
     * 「记录走位」按钮：把当前时刻的角色站位写成关键帧。
     *
     * 场景里还没有任何关键帧时先「播种」：给每个角色补一条 t=0 的起始帧，
     * 否则第一条关键帧落在 t=3s 会让角色在 0–3s 一直停在终点，看起来像瞬移。
     */
    const addKeyframeAtCursor = () => {
        const shown = animatedScene || scene.scene;
        // 一次把所有选中角色都记下来：群戏里漏掉一个，它就会在别人停住时继续走。
        const entries = activeCastIds()
            .map((groupId) => {
                // 有轨道时用「轨道在此时刻的位置」，而不是画面上的位置 ——
                // 画面上是避让之后的结果，两人挨得近时可能被推开几个单位，
                // 把这个偏移记进关键帧会让误差一帧帧累积（角色自己往旁边漂）。
                // 首次打帧（还没有轨道）时没有轨道可查，只能取画面位置。
                const fromTrack = trackAnchorAt(tracks, groupId, time);
                const anchor = fromTrack || castAnchor(shown, groupId);
                return anchor ? { groupId, anchor, label: castLabel(groupId), facing: castFacingOf(shown, groupId) } : null;
            })
            .filter((entry): entry is { groupId: string; anchor: { x: number; y: number }; label: string; facing: CastFacing } => Boolean(entry));
        if (!entries.length) return;
        updateScene(scene.id, { tracks: upsertKeyframes(tracks.length ? tracks : seedTracks(scene.scene, []), time, entries) });
    };

    /**
     * 画布拖动结束。
     *
     * 两种语义，取决于拖的是谁：
     * - 拖角色且已有/可建关键帧 → 记成本时刻的关键帧（走位），基准场景不动；
     * - 拖建筑、车、树等非角色物件 → 直接改基准场景（那是布景，不是表演）。
     * 之前一刀切「time > 0 时禁止拖动」，等于把「拖角色打关键帧」这条路封死了。
     */
    const handleMoveBlock = (next: typeof scene.scene) => {
        const movedGroups = movedCastGroups(scene.scene, next);
        // 拖动发生在采样后的画面上，非角色物件的位移要从「采样画面」换回基准场景；
        // 角色物件的位移直接进关键帧，所以两者分开处理。
        if (!movedGroups.length) {
            updateScene(scene.id, { scene: next });
            return;
        }
        const withoutCast = (source: typeof scene.scene) => {
            // 把角色位置还原成基准值，只保留非角色物件的改动。
            const base = new Map(scene.scene.blocks.map((item) => [item.id, item]));
            return {
                ...source,
                blocks: source.blocks.map((item) => {
                    if (!item.part) return item;
                    const original = base.get(item.id);
                    return original ? { ...item, x: original.x, y: original.y, z: original.z } : item;
                }),
            };
        };
        updateScene(scene.id, { scene: withoutCast(next) });
        let nextTracks = tracks.length ? tracks : seedTracks(scene.scene, []);
        const shown = animatedScene || scene.scene;
        for (const groupId of movedGroups) {
            const dragged = castAnchor(next, groupId);
            if (!dragged) continue;
            // 拖动量 = 拖完的位置 − 拖动前画面上的位置。把它叠到「轨道位置」上，
            // 而不是直接把拖完的画面位置写进关键帧 —— 画面位置里含避让偏移，
            // 直接写会把偏移固化进数据，之后每帧再算一次避让，误差就累积了。
            const before = castAnchor(shown, groupId);
            const onTrack = trackAnchorAt(nextTracks, groupId, time);
            const anchor = before && onTrack ? { x: onTrack.x + (dragged.x - before.x), y: onTrack.y + (dragged.y - before.y) } : dragged;
            nextTracks = upsertKeyframe(nextTracks, groupId, time, anchor, { label: castLabel(groupId), facing: castFacingOf(next, groupId) });
        }
        updateScene(scene.id, { tracks: nextTracks });
    };

    /** 导出当前机位的 PNG：SVG 序列化后画到 canvas，再下载。 */
    const exportFrame = async () => {
        setExporting(true);
        try {
            const svg = document.querySelector<SVGSVGElement>(`[data-blockout-frame="${scene.id}"] svg`);
            if (!svg) return;
            const clone = svg.cloneNode(true) as SVGSVGElement;
            const { width, height } = svg.viewBox.baseVal;
            clone.setAttribute("width", String(width * 4));
            clone.setAttribute("height", String(height * 4));
            clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
            // 纯色底：白模导出给别人看时不该带透明通道，也不该带选中虚线框。
            const background = document.createElementNS("http://www.w3.org/2000/svg", "rect");
            background.setAttribute("width", "100%");
            background.setAttribute("height", "100%");
            background.setAttribute("fill", theme === "dark" ? "#181715" : "#f4f2ed");
            clone.insertBefore(background, clone.firstChild);
            clone.querySelectorAll("[data-selection-box]").forEach((node) => node.remove());
            const blob = new Blob([new XMLSerializer().serializeToString(clone)], { type: "image/svg+xml;charset=utf-8" });
            const url = URL.createObjectURL(blob);
            const image = new Image();
            image.src = url;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = width * 4;
            canvas.height = height * 4;
            const context = canvas.getContext("2d");
            if (!context) return;
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            URL.revokeObjectURL(url);
            const link = document.createElement("a");
            link.href = canvas.toDataURL("image/png");
            link.download = `${scene.title}-${camera.name}.png`;
            link.click();
        } finally {
            setExporting(false);
        }
    };

    /**
     * 导出整段走位视频。
     *
     * 时长取时间轴长度（而不是用户设定的 duration）：用户可能把关键帧拖到设定时长之外，
     * 按设定时长录会把后半段走位截掉 —— 那个关键帧在界面上明明看得见。
     */
    const exportVideo = async () => {
        if (!canRecordVideo()) return;
        setVideoProgress(0);
        try {
            const { blob, extension } = await recordBlockoutVideo(
                {
                    scene: scene.scene,
                    tracks,
                    camera,
                    aspect,
                    duration: timeline,
                    scale: 3,
                    style: {
                        background: theme === "dark" ? "#181715" : "#f4f2ed",
                        accent,
                        // SVG 里网格用 currentColor（stone-500 / stone-400），Canvas 要给具体色。
                        gridColor: theme === "dark" ? "#a8a29e" : "#78716c",
                    },
                },
                (ratio) => setVideoProgress(ratio),
            );
            downloadBlob(blob, `${scene.title}-${camera.name}.${extension}`);
        } catch (error) {
            // 必须在界面上说出来。编码器可能因为分辨率、GPU 内存、
            // 不支持的档位而拒绝配置，失败是静默的（只在控制台留一行）——
            // 用户看到的只是进度条消失、没有文件，会以为按钮坏了。
            console.error("[truman] 导出视频失败", error);
            message.error(t("truman.exportVideoFailed", { reason: error instanceof Error ? error.message : String(error) }));
        } finally {
            setVideoProgress(null);
        }
    };

    return (
        <div className="flex h-full min-h-0 flex-col overflow-hidden">
            <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-stone-200 px-6 py-3 dark:border-stone-800">
                <div className="flex min-w-0 items-center gap-3">
                    <Button type="text" size="small" icon={<ArrowLeft className="size-4" />} onClick={onBack} aria-label={t("truman.backToLibrary")} />
                    <Input
                        value={scene.title}
                        onChange={(event) => updateScene(scene.id, { title: event.target.value })}
                        variant="borderless"
                        className="max-w-[280px] !text-base !font-semibold"
                        aria-label={t("truman.sceneName")}
                    />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {/* 撤销/重做：拖坏了不必整场重置。按钮 disabled 时也保留占位，
                        否则图标会随历史有无左右跳动。 */}
                    <Tooltip title={t("truman.undo")}>
                        <Button type="text" icon={<Undo2 className="size-4" />} disabled={!history.canUndo} onClick={history.undo} aria-label={t("truman.undo")} />
                    </Tooltip>
                    <Tooltip title={t("truman.redo")}>
                        <Button type="text" icon={<Redo2 className="size-4" />} disabled={!history.canRedo} onClick={history.redo} aria-label={t("truman.redo")} />
                    </Tooltip>
                    <Select
                        value={aspect}
                        onChange={(value) => {
                            setAspect(value);
                            updateScene(scene.id, { aspect: value });
                        }}
                        options={ASPECTS.map((value) => ({ value, label: value }))}
                        className="min-w-[92px]"
                        aria-label={t("truman.aspect")}
                    />
                    <Tooltip title={t("truman.resetScene")}>
                        <Button icon={<RotateCcw className="size-4" />} onClick={resetScene}>
                            {t("truman.resetScene")}
                        </Button>
                    </Tooltip>
                    {/* 视频导出比单帧慢得多，按钮上直接显示进度百分比，
                        否则用户会以为卡死了又点一次。没有关键帧时禁用并说明原因，
                        而不是点了没反应。 */}
                    <Tooltip title={tracks.length ? t("truman.exportVideoHint") : t("truman.exportVideoNoTrack")}>
                        <Button
                            icon={<Clapperboard className="size-4" />}
                            loading={videoProgress !== null}
                            disabled={!canRecordVideo() || !tracks.length}
                            onClick={() => void exportVideo()}
                            aria-label={t("truman.exportVideo")}
                        >
                            {videoProgress !== null ? `${Math.round(videoProgress * 100)}%` : t("truman.exportVideo")}
                        </Button>
                    </Tooltip>
                    <Button type="primary" icon={<Download className="size-4" />} loading={exporting} onClick={() => void exportFrame()}>
                        {t("truman.exportFrame")}
                    </Button>
                </div>
            </header>

            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
                <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-stone-100 dark:bg-black/30">
                    <div className="flex min-h-0 flex-1 items-center justify-center p-6" data-blockout-frame={scene.id}>
                        <div
                            className="max-h-full w-full max-w-4xl overflow-hidden rounded-xl border border-stone-300 bg-gradient-to-b from-stone-200 to-stone-50 shadow-inner dark:border-stone-700 dark:from-stone-900 dark:to-stone-800"
                            style={{ aspectRatio: aspect.replace(":", " / ") }}
                        >
                            <BlockoutCanvas
                                scene={animatedScene || scene.scene}
                                camera={camera}
                                aspect={aspect}
                                accent={accent}
                                selectedBlockId={selectedBlockId}
                                onSelectBlock={setSelectedBlockId}
                                onMoveBlock={handleMoveBlock}
                                ariaLabel={`${scene.title} ${camera.name}`}
                                className="size-full text-stone-500 dark:text-stone-400"
                            />
                        </div>
                    </div>
                    <CastTimeline
                        tracks={tracks}
                        currentTime={time}
                        duration={timeline}
                        playing={playing}
                        selectedGroupIds={selectedGroupIds}
                        onSeek={setTime}
                        onTogglePlay={() => setPlaying((value) => !value)}
                        // 时间轴上的轨道名点击是「单选」语义：点名字就是「我要改这一个」。
                        // 想多选去右侧角色区按 Shift 点。
                        onSelectGroup={(groupId) => setSelectedGroupIds([groupId])}
                        onAddKeyframe={addKeyframeAtCursor}
                        onRemoveKeyframe={(frameId) => updateScene(scene.id, { tracks: removeKeyframe(tracks, frameId) })}
                        onMoveKeyframe={(frameId, nextTime) => updateScene(scene.id, { tracks: moveKeyframe(tracks, frameId, nextTime) })}
                        onSetKeyframeEase={(frameId, ease) => updateScene(scene.id, { tracks: setKeyframeEase(tracks, frameId, ease) })}
                        onRemoveFrameAt={(at) => updateScene(scene.id, { tracks: removeKeyframesAt(tracks, at) })}
                    />
                </div>

                <aside className="flex w-full shrink-0 flex-col gap-5 overflow-y-auto border-t border-stone-200 p-5 lg:w-[320px] lg:border-l lg:border-t-0 dark:border-stone-800">
                    <section>
                        <div className="mb-2 flex items-center justify-between">
                            <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-400">{t("truman.cameras")}</h3>
                            <Tooltip title={t("truman.addCamera")}>
                                <Button
                                    type="text"
                                    size="small"
                                    icon={<Plus className="size-3.5" />}
                                    onClick={() => {
                                        const next = addCamera(scene.scene, camera);
                                        updateScene(scene.id, { scene: next });
                                        setActiveCameraId(next.cameras[next.cameras.length - 1]!.id);
                                    }}
                                    aria-label={t("truman.addCamera")}
                                />
                            </Tooltip>
                        </div>
                        <div className="flex flex-col gap-1">
                            {scene.scene.cameras.map((item) => (
                                <div key={item.id} className="flex items-center gap-1">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setActiveCameraId(item.id);
                                            updateScene(scene.id, { activeCameraId: item.id });
                                        }}
                                        aria-pressed={item.id === camera.id}
                                        className={cn(
                                            "flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition",
                                            item.id === camera.id ? "bg-stone-200/70 font-medium dark:bg-white/10" : "text-stone-600 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/5",
                                        )}
                                    >
                                        <Camera className="size-3.5 shrink-0 opacity-60" />
                                        <span className="truncate">{item.name}</span>
                                    </button>
                                    {scene.scene.cameras.length > 1 ? (
                                        <Button
                                            type="text"
                                            size="small"
                                            shape="circle"
                                            danger
                                            icon={<Trash2 className="size-3" />}
                                            onClick={() => {
                                                const next = removeCamera(scene.scene, item.id);
                                                updateScene(scene.id, { scene: next });
                                                if (item.id === camera.id) setActiveCameraId(next.cameras[0]!.id);
                                            }}
                                            aria-label={t("truman.removeCamera")}
                                        />
                                    ) : null}
                                </div>
                            ))}
                        </div>
                    </section>

                    <section className="flex flex-col gap-3">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-400">{t("truman.cameraParams")}</h3>
                        <CameraSlider label={t("truman.azimuth")} value={camera.azimuth} min={0} max={360} step={1} onChange={(value) => patchCamera({ azimuth: value })} hint={`${camera.azimuth}°`} />
                        <CameraSlider label={t("truman.elevation")} value={camera.elevation} min={-40} max={89} step={1} onChange={(value) => patchCamera({ elevation: value })} hint={`${camera.elevation}°`} />
                        <CameraSlider label={t("truman.distance")} value={camera.distance} min={40} max={1400} step={10} onChange={(value) => patchCamera({ distance: value })} hint={`${camera.distance}`} />
                        <CameraSlider label={t("truman.focal")} value={camera.focal} min={0.8} max={3} step={0.1} onChange={(value) => patchCamera({ focal: value })} hint={`${camera.focal.toFixed(1)}x`} />
                    </section>

                    <section className="flex flex-col gap-2">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-400">{t("truman.selection")}</h3>
                        {selectedInfo && selectedBlock ? (
                            <div className="flex flex-col gap-2">
                                <div className="flex items-center justify-between gap-2 rounded-lg border border-stone-200 bg-white/60 px-2.5 py-2 dark:border-stone-700 dark:bg-white/5">
                                    <div className="min-w-0">
                                        <p className="truncate text-sm font-medium">{selectedBlock.label || t("truman.unnamedBlock")}</p>
                                        <p className="truncate text-[11px] text-stone-400">
                                            {t("truman.selectionInfo", { x: Math.round(selectedInfo.minX), y: Math.round(selectedInfo.minY), w: Math.round(selectedInfo.width), d: Math.round(selectedInfo.depth) })}
                                        </p>
                                    </div>
                                    <Button danger size="small" icon={<Trash2 className="size-3.5" />} onClick={deleteSelected} aria-label={t("truman.deleteBlock")} />
                                </div>
                                {/* 旋转与缩放：按钮给的是**增量**，不是绝对值。
                                    白模里没有「原始尺寸」可参照，绝对滑块会让人不知道
                                    到底是相对什么在缩。旋转只能 90° —— 渲染器只吃 AABB。 */}
                                <div className="grid grid-cols-2 gap-1.5">
                                    <button
                                        type="button"
                                        onClick={() => selectedBlock && updateScene(scene.id, { scene: rotateObject(scene.scene, selectedBlock) })}
                                        className="flex cursor-pointer items-center justify-center gap-1 rounded-lg border border-stone-200 bg-white/60 py-1.5 text-xs text-stone-600 transition hover:border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:bg-white/5 dark:text-stone-300 dark:hover:bg-white/10"
                                    >
                                        <RotateCw className="size-3.5" />
                                        {t("truman.rotate90")}
                                    </button>
                                    <div className="grid grid-cols-2 gap-1">
                                        <button
                                            type="button"
                                            onClick={() => selectedBlock && updateScene(scene.id, { scene: scaleObject(scene.scene, selectedBlock, 1.1) })}
                                            className="cursor-pointer rounded-lg border border-stone-200 bg-white/60 py-1.5 text-xs text-stone-600 transition hover:border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:bg-white/5 dark:text-stone-300 dark:hover:bg-white/10"
                                            aria-label={t("truman.scaleUp")}
                                        >
                                            {t("truman.scaleUpShort")}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => selectedBlock && updateScene(scene.id, { scene: scaleObject(scene.scene, selectedBlock, 1 / 1.1) })}
                                            className="cursor-pointer rounded-lg border border-stone-200 bg-white/60 py-1.5 text-xs text-stone-600 transition hover:border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:bg-white/5 dark:text-stone-300 dark:hover:bg-white/10"
                                            aria-label={t("truman.scaleDown")}
                                        >
                                            {t("truman.scaleDownShort")}
                                        </button>
                                    </div>
                                </div>
                                <p className="text-[11px] leading-4 text-stone-400">{t("truman.transformHint")}</p>
                            </div>
                        ) : (
                            <p className="text-[11px] leading-5 text-stone-400">{t("truman.selectionEmpty")}</p>
                        )}
                    </section>

                    <section className="flex flex-col gap-2">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-400">{t("truman.addBlock")}</h3>
                        <div className="grid grid-cols-2 gap-1.5">
                            {PRIMITIVES.map((primitive) => (
                                <button
                                    key={primitive}
                                    type="button"
                                    onClick={() => insertPrimitive(primitive)}
                                    className="cursor-pointer rounded-lg border border-stone-200 bg-white/60 py-1.5 text-xs text-stone-600 transition hover:border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:bg-white/5 dark:text-stone-300 dark:hover:bg-white/10"
                                >
                                    {t(PRIMITIVE_LABEL_KEYS[primitive])}
                                </button>
                            ))}
                        </div>
                        <p className="text-[11px] leading-5 text-stone-400">{t("truman.addBlockHint")}</p>
                    </section>

                    <section className="flex flex-col gap-2">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-400">{t("truman.cast")}</h3>
                        {groups.length ? (
                            <div className="flex flex-wrap gap-1.5">
                                {groups.map((group) => {
                                    const checked = selectedGroupIds.includes(group.groupId);
                                    return (
                                        <button
                                            key={group.groupId}
                                            type="button"
                                            onClick={(event) => {
                                                // 按住 Shift / Cmd / Ctrl 点 = 加选或取消，否则单选。
                                                // 用按修饰键而不是「点一下就切换」：群戏里最常做的
                                                // 还是「切到某个角色」，变成多选后想切回去要多点一次。
                                                const additive = event.shiftKey || event.metaKey || event.ctrlKey;
                                                setSelectedGroupIds((current) => {
                                                    if (!additive) return [group.groupId];
                                                    const without = current.filter((id) => id !== group.groupId);
                                                    // 取消最后一个会变成空选区，那样「向前」等按钮就没目标了 ——
                                                    // 允许清空更符合「我要只选别人」的预期，退回由 activeCastIds 兜底。
                                                    return without.length === current.length ? [...current, group.groupId] : without;
                                                });
                                                // 同时选中角色组和它的一个方块：组用于打关键帧，
                                                // 方块用于右侧「选中物件」面板显示坐标。
                                                const member = scene.scene.blocks.find((item) => item.groupId === group.groupId && item.part === "torso") || scene.scene.blocks.find((item) => item.groupId === group.groupId);
                                                setSelectedBlockId(member?.id || "");
                                            }}
                                            aria-pressed={checked}
                                            // 多选状态用 title 说清楚怎么加选，否则用户不会发现。
                                            title={checked ? `${group.label}（已选，Shift 点击可加选）` : `${group.label}（Shift 点击可加选）`}
                                            className={cn(
                                                "cursor-pointer rounded-lg border px-2 py-1 text-xs transition",
                                                checked
                                                    ? "border-stone-400 bg-stone-200/70 font-medium dark:border-stone-500 dark:bg-white/10"
                                                    : "border-stone-200 bg-white/60 text-stone-600 hover:border-stone-300 dark:border-stone-700 dark:bg-white/5 dark:text-stone-300",
                                            )}
                                        >
                                            {group.label}
                                        </button>
                                    );
                                })}
                            </div>
                        ) : (
                            <p className="text-[11px] leading-5 text-stone-400">{t("truman.noCast")}</p>
                        )}
                        <p className="text-[11px] leading-5 text-stone-400">{t("truman.castHint")}</p>
                    </section>

                    <section className="flex flex-col gap-2">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-400">{t("truman.blocking")}</h3>
                        <div className="grid grid-cols-2 gap-2">
                            {/* 不用 antd Button：两字中文会被它自动插空格，显示成「向 前」。 */}
                            {[
                                { key: "advance", label: t("truman.moveForward") },
                                { key: "back", label: t("truman.moveBack") },
                                { key: "left", label: t("truman.moveLeft") },
                                { key: "right", label: t("truman.moveRight") },
                            ].map((item) => (
                                <button
                                    key={item.key}
                                    type="button"
                                    onClick={() => setCast(item.key as "advance" | "back" | "left" | "right")}
                                    className="cursor-pointer rounded-lg border border-stone-200 bg-white/60 py-1.5 text-sm text-stone-600 transition hover:border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:bg-white/5 dark:text-stone-300 dark:hover:bg-white/10"
                                >
                                    {item.label}
                                </button>
                            ))}
                            <button
                                type="button"
                                onClick={() => setCast("turn")}
                                className="col-span-2 cursor-pointer rounded-lg border border-stone-200 bg-white/60 py-1.5 text-sm text-stone-600 transition hover:border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:bg-white/5 dark:text-stone-300 dark:hover:bg-white/10"
                            >
                                {t("truman.turnAround")}
                            </button>
                        </div>
                        <p className="text-[11px] leading-5 text-stone-400">{t("truman.blockingHint")}</p>
                    </section>

                    <section className="flex items-center justify-between gap-2 border-t border-stone-200 pt-4 dark:border-stone-800">
                        <span className="text-xs text-stone-400">{t("truman.duration")}</span>
                        <Select
                            size="small"
                            value={scene.duration}
                            onChange={(value) => updateScene(scene.id, { duration: value })}
                            options={DURATIONS.map((value) => ({ value, label: value === "auto" ? t("truman.autoDuration") : `${value}s` }))}
                            className="min-w-[96px]"
                        />
                    </section>
                </aside>
            </div>
        </div>
    );
}

function CameraSlider({ label, value, min, max, step, onChange, hint }: { label: string; value: number; min: number; max: number; step: number; onChange: (value: number) => void; hint: string }) {
    return (
        <label className="flex flex-col gap-1">
            <span className="flex items-center justify-between text-xs text-stone-500 dark:text-stone-400">
                <span>{label}</span>
                <span className="tabular-nums">{hint}</span>
            </span>
            <Slider value={value} min={min} max={max} step={step} onChange={onChange} tooltip={{ open: false }} />
        </label>
    );
}

/** 场景卡片：缩略图用第一台机位渲染，标题下面标方块/机位数量。 */
export function TrumanSceneCard({ scene, onOpen, onDelete, onDuplicate }: { scene: TrumanScene; onOpen: () => void; onDelete: () => void; onDuplicate: () => void }) {
    const { t } = useTranslation();
    // 用 App.useApp 取 message 而不是 antd 的静态 message：
    // 静态版脱离 ConfigProvider，在暗色主题下会是白底黑字，很跳。
    const { message } = App.useApp();
    const theme = useThemeStore((state) => state.theme);
    const accent = theme === "dark" ? "#a5b4fc" : "#4f46e5";
    const camera = scene.scene.cameras.find((item) => item.id === scene.activeCameraId) || scene.scene.cameras[0];

    return (
        <article className="group relative flex flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white/60 transition hover:border-stone-300 dark:border-stone-800 dark:bg-white/[.03] dark:hover:border-stone-700">
            <button type="button" onClick={onOpen} className="relative block w-full cursor-pointer overflow-hidden" style={{ aspectRatio: "16 / 10" }} aria-label={t("truman.openScene", { name: scene.title })}>
                {camera ? (
                    <BlockoutSvg scene={scene.scene} camera={camera} aspect={scene.aspect} accent={accent} className="size-full bg-gradient-to-b from-stone-200 to-stone-50 text-stone-400 dark:from-stone-900 dark:to-stone-800 dark:text-stone-500" />
                ) : (
                    <span className="grid size-full place-items-center text-sm text-stone-400">{t("truman.noCamera")}</span>
                )}
            </button>
            <div className="flex items-center justify-between gap-2 border-t border-stone-200 px-3 py-2 dark:border-stone-800">
                <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{scene.title}</p>
                    <p className="truncate text-[11px] text-stone-400">{t("truman.sceneStats", { blocks: scene.scene.blocks.length, cameras: scene.scene.cameras.length })}</p>
                </div>
                <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
                    <Tooltip title={t("truman.duplicate")}>
                        <Button type="text" size="small" shape="circle" icon={<Plus className="size-3.5" />} onClick={onDuplicate} aria-label={t("truman.duplicate")} />
                    </Tooltip>
                    <Tooltip title={t("common.delete")}>
                        <Button type="text" size="small" shape="circle" danger icon={<Trash2 className="size-3.5" />} onClick={onDelete} aria-label={t("common.delete")} />
                    </Tooltip>
                </div>
            </div>
        </article>
    );
}