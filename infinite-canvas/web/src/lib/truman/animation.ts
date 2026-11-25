import { nanoid } from "nanoid";

import type { BlockoutBlock, BlockoutScene } from "@/lib/truman/blockout";
import { castBodies, resolveCastOverlaps } from "@/lib/truman/avoidance";
import { faceGroup, groupAnchorOf, groupFacingOf, translateGroupOf, type CastFacing } from "@/lib/truman/cast-geometry";

/**
 * 白模预演的走位关键帧与行走动画。
 *
 * 两层分开：
 * 1. **关键帧**只是「某个角色在第 t 秒应该站在哪」，纯数据，可增删拖动；
 * 2. **走路姿势**在采样后叠加 —— 因为渲染器只吃轴对齐盒子（AABB），
 *    没有骨骼和旋转，所以「迈腿」是用沿行进方向的位移 + 抬脚高度伪造的。
 *
 * 为什么不做真旋转：blockout.ts 的画家算法假设互不穿插的轴对齐方块，
 * 一旦允许旋转就得换 three.js 那条路，镜头条那 7 个缩略图会变成
 * 7 个 WebGL 上下文，得不偿失。用位移伪造的走姿在缩略图尺寸下足够读。
 */

/**
 * 关键帧之间的插值曲线。
 *
 * 每条曲线描述「从本帧走到下一帧」的过程，而不是进入本帧的过程 ——
 * 这样动画师改某一帧的曲线时，影响的是它后面那一段，符合直觉。
 */
export type EaseName = "linear" | "easeIn" | "easeOut" | "easeInOut" | "hold";

/** 下拉框里的顺序：默认项放第一个。 */
export const EASES: EaseName[] = ["easeInOut", "linear", "easeIn", "easeOut", "hold"];

/**
 * 缺省曲线。
 *
 * 用 easeInOut 而不是线性：白模里绝大多数走位是「从 A 走到 B」，
 * 线性起步和刹车都是瞬间到全速，看着像贴地滑行；两端各缓一下才像人走路。
 * 旧数据没有这个字段，正好全部落到这个默认值上，不必写迁移。
 */
export const DEFAULT_EASE: EaseName = "easeInOut";

/**
 * 某一段（第 index 帧 → 第 index+1 帧）实际用的曲线。
 *
 * 没显式设置时**不是**一律 easeInOut。连套 easeInOut 的问题是每段两端速度都为 0，
 * 角色走一条多段折线时会在每个中间关键帧停一下再起步 —— 一顿一顿。
 *
 * 规则按「整条走位的起停」而不是「每段的起停」来定：
 * - 一段到底（两帧）：easeInOut，两头都缓；
 * - 首段：easeIn —— 只缓起步，段末速度正高，直接接上下一段；
 * - 末段：easeOut —— 只缓刹车，段初速度正高，从上一段接过来；
 * - 中间段：linear —— 匀速通过，转角不停顿。
 *
 * 用户显式设置过的帧优先，怎么调都不受这条规则影响。
 */
export function resolveEase(frames: CastKeyframe[], index: number): EaseName {
    const explicit = frames[index]?.ease;
    if (explicit) return explicit;
    if (frames.length < 2) return DEFAULT_EASE;
    if (frames.length === 2) return DEFAULT_EASE;
    if (index === 0) return "easeIn";
    if (index === frames.length - 2) return "easeOut";
    return "linear";
}

/**
 * 把 0..1 的线性进度映射成缓动后的进度。
 *
 * 用的是二次和 smoothstep，不引贝塞尔求解器：这些曲线单调、端点精确为 0/1，
 * 而且和画布上真实的 CSS 曲线不需要一致 —— 只要视觉上够顺。
 *
 * `hold` 是「保持到下一帧再瞬移」，用来做有意的硬切；
 * 它不是插值，所以 t<1 时进度恒为 0。
 */
export function easeProgress(ease: EaseName | undefined, progress: number): number {
    const t = progress <= 0 ? 0 : progress >= 1 ? 1 : progress;
    switch (ease ?? DEFAULT_EASE) {
        case "linear":
            return t;
        case "easeIn":
            return t * t;
        case "easeOut":
            return 1 - (1 - t) * (1 - t);
        case "hold":
            return t >= 1 ? 1 : 0;
        case "easeInOut":
        default:
            // smoothstep：两端导数为 0，所以起步与刹车都是渐进的。
            return t * t * (3 - 2 * t);
    }
}

export type CastKeyframe = {
    id: string;
    /** 角色组（cast-0 / cast-1 …），与方块上的 groupId 对应。 */
    groupId: string;
    /** 时间点（秒）。 */
    time: number;
    /** 该时刻角色包围盒左上角的位置；用组锚点而不是中心，避免尺寸变化时抖动。 */
    x: number;
    y: number;
    /**
     * 该时刻的朝向（肩膀跨哪个轴）。
     *
     * 不存朝向的后果是「转向」按钮在有关键帧时完全失效：旋转只改了画面上的块，
     * 而渲染是「按关键帧重新摆位」的，宽深没被记录就被覆盖率掉 ——
     * 点了转向纹丝不动。缺省视为不干预朝向（保持基准场景的姿态）。
     */
    facing?: CastFacing;
    /** 本帧到下一帧之间的插值曲线；缺省按 DEFAULT_EASE 处理。 */
    ease?: EaseName;
};

export type CastTrack = {
    groupId: string;
    label: string;
    keyframes: CastKeyframe[];
};

/** 采样结果：某角色的位置、行进速度（决定要不要摆腿）、累计步程与朝向。 */
export type CastSample = { groupId: string; x: number; y: number; vx: number; vy: number; traveled: number; facing?: CastFacing };

const LEG_SWING = 2.6; // 腿沿行进方向的最大位移
const ARM_SWING = 2.2;
const LEG_LIFT = 1.6; // 抬脚高度
const BOB = 0.5; // 躯干上下起伏
/**
 * 摆幅达到满值所需的步速（单位/秒）。
 *
 * 早期版本用「速度低于 0.5 直接不摆腿」的硬阈值，问题是缓动把速度压到阈值那一刻，
 * 腿会从接近满摆幅瞬间弹回原位 —— 停止时看得见一下抽动。
 * 改成按速度线性收幅：速度降到 0 时摆幅也刚好是 0，动作是收敛的。
 * 正常步速有几十单位/秒，6 这个阈值只在收尾那一瞬起作用。
 */
const FULL_SWING_SPEED = 6;
/**
 * 一个完整步态周期走多远（场景单位）。
 *
 * 步频按「走了多远」而不是「过了多久」推进：加了缓动之后速度是变的，
 * 若仍按时间固定 2.2Hz 摆腿，角色减速时脚还在原速划水 —— 也就是溜冰。
 * 按步程推进时，慢下来腿自然跟着慢下来，停住腿也停下。
 * 24 单位约合原来 50 单位/秒 × 2.2Hz 的观感。
 */
const STRIDE = 24;

/**
 * 场景可用的角色组。
 *
 * 只认带 part 标记的组：人物有 part/side，建筑和车没有，
 * 否则「角色走位」会把整栋楼当演员。
 */
export function castGroups(scene: BlockoutScene): Array<{ groupId: string; label: string }> {
    const groups = new Map<string, string>();
    for (const block of scene.blocks) {
        if (!block.groupId || !block.part) continue;
        if (!groups.has(block.groupId)) groups.set(block.groupId, block.label || block.groupId);
    }
    return [...groups.entries()].map(([groupId, label]) => ({ groupId, label }));
}

/** 角色组当前的包围盒左上角，用于「在当前位置打一个关键帧」。 */
export function castAnchor(scene: BlockoutScene, groupId: string): { x: number; y: number } | null {
    return groupAnchorOf(scene.blocks, groupId);
}

/**
 * 某一时刻「关键帧说角色该在哪」，不含互相避让的修正。
 *
 * 打帧时必须用这个而不是看画面。画面上的位置是**避让之后**的结果 ——
 * 两人在交叉点附近时可能被推开 5 个单位，若把这个偏移记进关键帧，
 * 下一帧的避让又在偏移后的位置上再算一遍，误差会一帧帧累积，
 * 表现为「角色走着走着自己往旁边漂」。
 *
 * 打帧的语义始终是「我要它在这个时刻待在这里」，而避让是渲染期的表现，
 * 不该被反向写回数据。
 */
export function trackAnchorAt(tracks: CastTrack[], groupId: string, time: number): { x: number; y: number } | null {
    const track = tracks.find((item) => item.groupId === groupId);
    if (!track) return null;
    const frames = sortKeyframes(track.keyframes);
    if (!frames.length) return null;
    return sampleTrackAt(frames, time);
}

/** 角色组当前朝向；渲染端与编辑器都用它判断「要不要转向」。 */
export function castFacingOf(scene: BlockoutScene, groupId: string): CastFacing {
    return groupFacingOf(scene.blocks, groupId);
}

/** 按时间排序的关键帧；存的时候就排好，采样时不再每次排序。 */
export function sortKeyframes(frames: CastKeyframe[]) {
    return [...frames].sort((left, right) => left.time - right.time);
}

/**
 * 在某一时刻采样所有角色的位置。
 *
 * 端点外沿用首/末关键帧（不做循环，也不会突然跳回原点）；
 * 速度用 ±0.05 秒的前后差分算，这样「停住」和「移动」能区分开。
 */
export function sampleTracks(tracks: CastTrack[], time: number): CastSample[] {
    const epsilon = 0.05;
    return tracks.flatMap((track) => {
        const frames = sortKeyframes(track.keyframes);
        if (!frames.length) return [];
        const now = sampleTrackAt(frames, time);
        const ahead = sampleTrackAt(frames, time + epsilon);
        const behind = sampleTrackAt(frames, time - epsilon);
        return [
            {
                groupId: track.groupId,
                x: now.x,
                y: now.y,
                vx: (ahead.x - behind.x) / (2 * epsilon),
                vy: (ahead.y - behind.y) / (2 * epsilon),
                traveled: traveledAt(frames, time),
                facing: facingAt(frames, time),
            },
        ];
    });
}

/**
 * 某一时刻的朝向。
 *
 * 朝向是**离散**的（只有两种），所以不做插值 —— 插值会得出「半转」这种
 * AABB 表达不了的中间态。取「当前所处那一段的起点帧」的朝向：
 * 用户在 2 秒处设成东西向，就从 2 秒起转向，之前保持原样。
 * 帧上没有 facing 时不干预（返回 undefined，渲染端保留基准姿态）。
 */
function facingAt(frames: CastKeyframe[], time: number): CastFacing | undefined {
    let current: CastFacing | undefined;
    for (const frame of frames) {
        if (frame.time > time) break;
        if (frame.facing) current = frame.facing;
    }
    // 首帧之前的时刻：沿用第一帧的朝向，避免片头是另一种姿态再突然转。
    if (!current) current = frames.find((frame) => frame.facing)?.facing;
    return current;
}

/**
 * 从首帧起累计走了多远（场景单位）。
 *
 * 每段都是直线，所以「段内已走距离 = 段长 × 缓动进度」，是精确值而不是近似 ——
 * 不必对曲线做数值积分。步态相位拿它来算，减速时腿自然慢下来。
 */
function traveledAt(frames: CastKeyframe[], time: number): number {
    if (time <= frames[0]!.time) return 0;
    let total = 0;
    for (let index = 0; index < frames.length - 1; index++) {
        const from = frames[index]!;
        const to = frames[index + 1]!;
        const length = Math.hypot(to.x - from.x, to.y - from.y);
        const span = to.time - from.time;
        if (span <= 0) continue;
        if (time >= to.time) {
            total += length;
            continue;
        }
        if (time > from.time) total += length * easeProgress(resolveEase(frames, index), (time - from.time) / span);
        break;
    }
    return total;
}

function sampleTrackAt(frames: CastKeyframe[], time: number) {
    if (time <= frames[0]!.time) return { x: frames[0]!.x, y: frames[0]!.y };
    const last = frames[frames.length - 1]!;
    if (time >= last.time) return { x: last.x, y: last.y };
    for (let index = 0; index < frames.length - 1; index++) {
        const from = frames[index]!;
        const to = frames[index + 1]!;
        if (time < from.time || time > to.time) continue;
        const span = to.time - from.time;
        // 曲线归属于「起点帧」：改这一帧的曲线影响的是它之后那一段。
        const ratio = span <= 0 ? 0 : easeProgress(resolveEase(frames, index), (time - from.time) / span);
        return { x: from.x + (to.x - from.x) * ratio, y: from.y + (to.y - from.y) * ratio };
    }
    return { x: last.x, y: last.y };
}

/**
 * 把关键帧采样叠加到场景上，得到「第 t 秒的画面」。
 *
 * 关键帧里存的是**绝对锚点**，渲染时直接把角色组搬到采样位置。
 * 曾经用「采样位置 − 首帧位置」当相对位移叠加到基准场景上，问题是：
 * 用户在 3 秒处拖动角色会被写回基准场景，导致 0 秒的起始帧跟着一起偏移 ——
 * 关键帧之间互相污染。改成绝对定位后，只有增删角色才动基准场景，
 * 走位完全由关键帧决定。
 */
export function applyAnimation(scene: BlockoutScene, tracks: CastTrack[], time: number): BlockoutScene {
    const samples = sampleTracks(tracks, time);
    if (!samples.length) return scene;

    // 先把所有需要转向的组转好，再统一平移。
    // 顺序很重要：旋转会改包围盒尺寸与锚点，先转后移才能保证
    // 「关键帧里的 x/y 就是最终锚点」——反过来先移后转，锚点会被旋转带偏。
    let blocks = scene.blocks;
    const targets = new Map<string, { x: number; y: number; vx: number; vy: number; traveled: number }>();
    for (const sample of samples) {
        if (!groupAnchorOf(scene.blocks, sample.groupId)) continue;
        if (sample.facing) blocks = faceGroup(blocks, sample.groupId, sample.facing);
        targets.set(sample.groupId, { x: sample.x, y: sample.y, vx: sample.vx, vy: sample.vy, traveled: sample.traveled });
    }
    if (!targets.size) return scene;

    // 互相避让必须在**转向之后**算：AABB 的宽深随朝向互换，
    // 用转向前后的尺寸判重叠，会让侧身擦过的两个人被误判成撞上。
    const bodies = castBodies(blocks, [...targets.keys()]);
    const resolved = resolveCastOverlaps(samples, bodies);
    for (const sample of resolved) {
        const target = targets.get(sample.groupId);
        if (target) {
            target.x = sample.x;
            target.y = sample.y;
        }
    }

    // 转向之后锚点可能变了（包围盒宽深互换），必须重新取一次当前锚点。
    const anchors = new Map<string, { x: number; y: number }>();
    for (const groupId of targets.keys()) {
        const anchor = groupAnchorOf(blocks, groupId);
        if (anchor) anchors.set(groupId, anchor);
    }

    const posed = blocks.map((item) => {
        if (!item.groupId) return item;
        const target = targets.get(item.groupId);
        const anchor = anchors.get(item.groupId);
        if (!target || !anchor) return item;
        // 组内每块按「目标锚点 − 当前锚点」整体平移，保持部件相对位置不变。
        const moved: BlockoutBlock = { ...item, x: item.x + (target.x - anchor.x), y: item.y + (target.y - anchor.y) };
        return poseBlock(moved, item, target);
    });
    return { ...scene, blocks: posed };
}

/**
 * 单个部件的走路姿势。
 *
 * 迈腿沿「行进方向」摆：速度主要在 x 上就左右摆，否则前后摆。
 * 手臂与同侧腿反相，躯干做双倍频轻微起伏 —— 这三条就能让方块人看起来在走，
 * 而不是贴地滑行。
 *
 * 相位按**累计步程**推进（见 STRIDE），摆幅按**速度**收放（见 FULL_SWING_SPEED）：
 * 两者都随缓动曲线走，所以起步时从静止加速起来、刹车时脚自然收住，
 * 而不是「一直满摆幅摆到某一帧突然停下」。
 */
function poseBlock(moved: BlockoutBlock, original: BlockoutBlock, offset: { vx: number; vy: number; traveled: number }): BlockoutBlock {
    const part = original.part;
    // 没有关节标记的部件（建筑、车、树）原样返回。
    if (!part) return moved;
    const speed = Math.hypot(offset.vx, offset.vy);
    // 摆幅系数 0..1：静止时为 0，达到 FULL_SWING_SPEED 时为满摆幅。
    // 没有硬阈值，因此减速到底的过程是连续的，不会在最后一帧弹回。
    const swingScale = Math.min(1, speed / FULL_SWING_SPEED);
    if (swingScale <= 0) return moved;
    const phase = (offset.traveled / STRIDE) * Math.PI * 2;
    const alongX = Math.abs(offset.vx) >= Math.abs(offset.vy);
    const sign = original.side === "left" ? 1 : -1;
    const swing = Math.sin(phase) * sign * swingScale;

    if (part === "leg") {
        return {
            ...moved,
            x: alongX ? moved.x + swing * LEG_SWING : moved.x,
            y: alongX ? moved.y : moved.y + swing * LEG_SWING,
            // 抬脚：只有向前摆的那条腿离地，另一条踩实。
            z: (moved.z ?? 0) + Math.max(0, swing) * LEG_LIFT,
        };
    }
    if (part === "arm") {
        // 手臂与同侧腿反相。
        return {
            ...moved,
            x: alongX ? moved.x - swing * ARM_SWING : moved.x,
            y: alongX ? moved.y : moved.y - swing * ARM_SWING,
        };
    }
    // 双倍频起伏：每迈一步身体上下一次。
    const bob = Math.abs(Math.sin(phase)) * BOB * swingScale;
    return { ...moved, z: (moved.z ?? 0) + bob };
}

/**
 * 把一条轨道的走位采样成「累计进度随时间」的折线，供时间轴画形状。
 *
 * **为什么按整条轨道而不是逐段画。** 逐段画的话每段都从底部画到顶部，
 * 段与段之间高度会跳回去 —— 看上去像角色每到一个关键帧就瞬移回原点，
 * 完全误导读图。按整条轨道画时 y 是「已经走了全程的百分之几」，
 * 相邻段在关键帧处自然接上，这才是「哪里快哪里慢」的正确表达：
 * 线平 = 几乎不动（缓动的起步、hold 的保持），线陡 = 走得快。
 *
 * 采样点直接复现 `easeProgress` 的结果，不另写一套公式 ——
 * 否则时间轴上画的曲线和角色实际走的曲线会长得不一样，
 * 用户照着图判断就会判断错。
 *
 * 返回 `viewBox="0 0 100 20"` 坐标系里的 path，x 是段时间占整条轨道的比例。
 */
export function trackCurvePaths(frames: CastKeyframe[], steps = 16): Array<{ path: string; ease: EaseName }> {
    const sorted = sortKeyframes(frames);
    const height = 20;
    if (sorted.length < 2) return [];

    // 每段的路径长度，以及整条走位的总长（用来把 y 归一化到 0..1）。
    const lengths: number[] = [];
    for (let index = 0; index < sorted.length - 1; index++) {
        const from = sorted[index]!;
        const to = sorted[index + 1]!;
        lengths.push(Math.hypot(to.x - from.x, to.y - from.y));
    }
    const total = lengths.reduce((sum, value) => sum + value, 0);
    const span = sorted[sorted.length - 1]!.time - sorted[0]!.time;
    // 原地不动（或时间为零）时没有「进度」可言，画一条贴底的水平线。
    if (total <= 0 || span <= 0) {
        return sorted.slice(0, -1).map((frame, index) => {
            const next = sorted[index + 1]!;
            const x0 = ((frame.time - sorted[0]!.time) / span) * 100;
            const x1 = ((next.time - sorted[0]!.time) / span) * 100;
            return { path: `M${x0.toFixed(2)},${height} L${x1.toFixed(2)},${height}`, ease: resolveEase(sorted, index) };
        });
    }

    const result: Array<{ path: string; ease: EaseName }> = [];
    let travelled = 0;
    for (let index = 0; index < sorted.length - 1; index++) {
        const from = sorted[index]!;
        const to = sorted[index + 1]!;
        const ease = resolveEase(sorted, index);
        const segmentLength = lengths[index]!;
        const points: string[] = [];
        for (let step = 0; step <= steps; step++) {
            const progress = step / steps;
            const time = from.time + (to.time - from.time) * progress;
            // 段内已走距离 = 段长 × 缓动进度；加上之前各段的累计值。
            const done = travelled + segmentLength * easeProgress(ease, progress);
            const x = ((time - sorted[0]!.time) / span) * 100;
            const y = height - (done / total) * height;
            points.push(`${x.toFixed(2)},${y.toFixed(2)}`);
        }
        result.push({ path: `M${points.join(" L")}`, ease });
        travelled += segmentLength;
    }
    return result;
}

/** 一条轨道的总时长 = 末帧时间；没有关键帧时返回 0。 */
export function trackDuration(tracks: CastTrack[]) {
    let max = 0;
    for (const track of tracks) for (const frame of track.keyframes) max = Math.max(max, frame.time);
    return max;
}

/**
 * 时间轴长度。
 *
 * 用户设定的 duration 是「预演多长」，但关键帧可能超出它，所以取两者较大值。
 *
 * 「留 1 秒余量」只在关键帧顶到（或超出）设定时长时才加：用户选了 10s
 * 就是要一条 10s 的片子，末帧打在 10s 上时若无条件 +1，时间轴和导出
 * 都会变成 11s —— 差 1 秒看起来像「导出不准」，其实是这里多给了。
 * 而关键帧在设定时长之内时不需要余量：末尾的空档是用户要的留白。
 */
export function timelineDuration(tracks: CastTrack[], preferred: string) {
    const base = preferred === "auto" ? 0 : Number(preferred) || 0;
    const keyed = trackDuration(tracks);
    // 末帧贴在设定时长上时会有几毫秒浮点误差（9.97 / 10.0001），
    // 用 0.05 容差判「顶到末尾」，否则差 0.03 秒又会被算成「超出」而多给 1 秒。
    if (base > 0 && keyed <= base + 0.05) return Math.max(base, 5);
    return Math.max(keyed > 0 ? keyed + 1 : 0, 5);
}

/**
 * 自动补一条「从当前位置走到目标位置」的关键帧，落在时间轴末尾。
 *
 * 这是最常用的操作：先把角色摆到起点，再点一下「记录走位」，
 * 拖时间轴到末尾把角色挪到终点。这里只加末帧，起点由调用方保证。
 */
export function appendKeyframe(tracks: CastTrack[], groupId: string, time: number, anchor: { x: number; y: number }, label?: string, facing?: CastFacing): CastTrack[] {
    const frame: CastKeyframe = { id: nanoid(), groupId, time: Math.max(0, time), x: anchor.x, y: anchor.y, ...(facing ? { facing } : {}) };
    const existing = tracks.find((track) => track.groupId === groupId);
    if (!existing) return [...tracks, { groupId, label: label || groupId, keyframes: [frame] }];
    return tracks.map((track) => (track.groupId === groupId ? { ...track, keyframes: sortKeyframes([...track.keyframes, frame]) } : track));
}

/** 删掉某个关键帧；轨道空了就整条移除，避免留下空轨道。 */
export function removeKeyframe(tracks: CastTrack[], frameId: string): CastTrack[] {
    return tracks
        .map((track) => ({ ...track, keyframes: track.keyframes.filter((frame) => frame.id !== frameId) }))
        .filter((track) => track.keyframes.length > 0);
}

/**
 * 一次给多个角色打同一时刻的关键帧。
 *
 * 为什么需要它：群戏里「所有人一起停下 / 一起开走」是常态，
 * 逐个角色点「记录走位」既慢又容易漏掉一个 —— 漏掉的那个会在
 * 别人停住时继续往前走，剪出来才发现。
 *
 * 走的是逐组 upsert 而不是新写一套：upsert 已经处理了「同一时刻覆盖而不是叠加」
 * 和「label / facing 别丢」这些细节，再写一遍必然漏。
 */
export function upsertKeyframes(
    tracks: CastTrack[],
    time: number,
    entries: Array<{ groupId: string; anchor: { x: number; y: number }; label?: string; facing?: CastFacing }>,
    tolerance = 0.08,
): CastTrack[] {
    return entries.reduce((accumulated, entry) => upsertKeyframe(accumulated, entry.groupId, time, entry.anchor, { label: entry.label, facing: entry.facing, tolerance }), tracks);
}

/**
 * 删除某个时刻附近的全部关键帧（所有轨道）。
 *
 * 与「逐个点掉菱形」相比，这个更符合「这一拍不要了」的直觉：
 * 群戏里删一帧通常指所有角色在这一刻的记录，只删其中一条会留下半拍。
 */
export function removeKeyframesAt(tracks: CastTrack[], time: number, tolerance = 0.08): CastTrack[] {
    return tracks
        .map((track) => ({ ...track, keyframes: track.keyframes.filter((frame) => Math.abs(frame.time - time) > tolerance) }))
        .filter((track) => track.keyframes.length > 0);
}

/** 找出所有轨道里，与给定时刻重合（容差内）的关键帧。 */
export function keyframesAt(tracks: CastTrack[], time: number, tolerance = 0.08): Array<{ groupId: string; frameId: string }> {
    return tracks.flatMap((track) => track.keyframes.filter((frame) => Math.abs(frame.time - time) <= tolerance).map((frame) => ({ groupId: track.groupId, frameId: frame.id })));
}

/** 拖动时间轴上关键帧的时刻；夹在 0 以上，避免负时间。 */
export function moveKeyframe(tracks: CastTrack[], frameId: string, time: number): CastTrack[] {
    return tracks.map((track) => ({
        ...track,
        keyframes: sortKeyframes(track.keyframes.map((frame) => (frame.id === frameId ? { ...frame, time: Math.max(0, time) } : frame))),
    }));
}

/**
 * 改某个关键帧的缓动曲线。
 *
 * 曲线描述的是「从这一帧到下一帧」，所以末帧改了不会有可见效果 ——
 * 界面那边会把末帧的曲线入口置灰，避免用户白调。
 *
 * 只重建命中的那条轨道，其它轨道原样返回：编辑器每改一次都会整批写回 store，
 * 无差别 map 会让所有轨道都换新引用，进而触发全场景重渲染。
 */
export function setKeyframeEase(tracks: CastTrack[], frameId: string, ease: EaseName): CastTrack[] {
    return tracks.map((track) => {
        if (!track.keyframes.some((frame) => frame.id === frameId)) return track;
        return { ...track, keyframes: track.keyframes.map((frame) => (frame.id === frameId ? { ...frame, ease } : frame)) };
    });
}

/** 场景里所有角色都还没关键帧时，用当前站位给每个角色补一条 t=0 的起始帧。 */
export function seedTracks(scene: BlockoutScene, tracks: CastTrack[]): CastTrack[] {
    let next = tracks;
    for (const group of castGroups(scene)) {
        if (next.some((track) => track.groupId === group.groupId)) continue;
        const anchor = castAnchor(scene, group.groupId);
        if (!anchor) continue;
        // 标签取自方块上的「角色 N」，轨道名才不会显示成 cast-0。
        next = appendKeyframe(next, group.groupId, 0, anchor, group.label);
    }
    return next;
}

/**
 * 在某时刻写入/覆盖关键帧。
 *
 * 这是「拖角色记录走位」的落点：用户把播放头拖到 3 秒、再把角色拖到新位置，
 * 就在 3 秒处产生（或更新）一个关键帧。同一时刻附近已有帧时改它而不是再加一个，
 * 否则反复拖同一点会堆出十几个重合的菱形。
 *
 * label 只在新建轨道时用：轨道名显示成 cast-0 对用户毫无意义，
 * 传方块上的「角色 1」才有用。
 */
export function upsertKeyframe(
    tracks: CastTrack[],
    groupId: string,
    time: number,
    anchor: { x: number; y: number },
    options: { label?: string; tolerance?: number; facing?: CastFacing } = {},
): CastTrack[] {
    const tolerance = options.tolerance ?? 0.08;
    const target = tracks.find((track) => track.groupId === groupId);
    if (!target) {
        return appendKeyframe(tracks, groupId, time, anchor, options.label, options.facing);
    }
    const near = target.keyframes.find((frame) => Math.abs(frame.time - time) <= tolerance);
    if (near) {
        return tracks.map((track) =>
            track.groupId === groupId
                ? {
                      ...track,
                      keyframes: sortKeyframes(
                          track.keyframes.map((frame) =>
                              frame.id === near.id
                                  // facing 用展开而不是直接赋值：不传时保持原值，
                                  // 否则「只拖动位置」会把已记录的朝向清掉。
                                  ? { ...frame, time: Math.max(0, time), x: anchor.x, y: anchor.y, ...(options.facing ? { facing: options.facing } : {}) }
                                  : frame,
                          ),
                      ),
                  }
                : track,
        );
    }
    // 附近没有帧 -> 新增。这里必须把 label / facing 一起带上：
    // 早先漏传过，结果是「在 2.5 秒点转向」新增的那一帧 facing 为空，
    // 转向被静默丢掉，只有首帧那次能生效。
    return appendKeyframe(tracks, groupId, time, anchor, options.label, options.facing);
}

/** 对比两帧场景，找出位置发生变化的角色组（用于「拖了谁就给谁记关键帧」）。 */
export function movedCastGroups(before: BlockoutScene, after: BlockoutScene): string[] {
    const prev = new Map(before.blocks.map((item) => [item.id, item]));
    const groups = new Set<string>();
    for (const block of after.blocks) {
        if (!block.groupId || !block.part) continue;
        const old = prev.get(block.id);
        if (!old) continue;
        if (Math.abs(old.x - block.x) > 1e-6 || Math.abs(old.y - block.y) > 1e-6) groups.add(block.groupId);
    }
    return [...groups];
}