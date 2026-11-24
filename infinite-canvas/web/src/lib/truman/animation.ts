import { nanoid } from "nanoid";

import type { BlockoutBlock, BlockoutScene } from "@/lib/truman/blockout";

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

export type CastKeyframe = {
    id: string;
    /** 角色组（cast-0 / cast-1 …），与方块上的 groupId 对应。 */
    groupId: string;
    /** 时间点（秒）。 */
    time: number;
    /** 该时刻角色包围盒左上角的位置；用组锚点而不是中心，避免尺寸变化时抖动。 */
    x: number;
    y: number;
};

export type CastTrack = {
    groupId: string;
    label: string;
    keyframes: CastKeyframe[];
};

/** 采样结果：某角色的位置与行进速度（速度用来决定要不要摆腿）。 */
export type CastSample = { groupId: string; x: number; y: number; vx: number; vy: number };

const DEFAULT_CADENCE = 2.2; // 每秒迈几步（单脚）
const LEG_SWING = 2.6; // 腿沿行进方向的最大位移
const ARM_SWING = 2.2;
const LEG_LIFT = 1.6; // 抬脚高度
const BOB = 0.5; // 躯干上下起伏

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
    const members = scene.blocks.filter((item) => item.groupId === groupId);
    if (!members.length) return null;
    let minX = Infinity;
    let minY = Infinity;
    for (const item of members) {
        minX = Math.min(minX, item.x);
        minY = Math.min(minY, item.y);
    }
    return { x: minX, y: minY };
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
        return [{ groupId: track.groupId, x: now.x, y: now.y, vx: (ahead.x - behind.x) / (2 * epsilon), vy: (ahead.y - behind.y) / (2 * epsilon) }];
    });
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
        const ratio = span <= 0 ? 0 : (time - from.time) / span;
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

    const targets = new Map<string, { x: number; y: number; vx: number; vy: number; currentX: number; currentY: number }>();
    for (const sample of samples) {
        const anchor = castAnchor(scene, sample.groupId);
        // 轨道可能指向已被删除的角色组；不跳过会白白算一遍再返回新对象。
        if (!anchor) continue;
        targets.set(sample.groupId, { x: sample.x, y: sample.y, vx: sample.vx, vy: sample.vy, currentX: anchor.x, currentY: anchor.y });
    }
    if (!targets.size) return scene;

    const blocks: BlockoutBlock[] = scene.blocks.map((item) => {
        if (!item.groupId) return item;
        const target = targets.get(item.groupId);
        if (!target) return item;
        // 组内每块按「目标锚点 − 当前锚点」整体平移，保持部件相对位置不变。
        const moved: BlockoutBlock = { ...item, x: item.x + (target.x - target.currentX), y: item.y + (target.y - target.currentY) };
        return poseBlock(moved, item, target, time);
    });
    return { ...scene, blocks };
}

/**
 * 单个部件的走路姿势。
 *
 * 迈腿沿「行进方向」摆：速度主要在 x 上就左右摆，否则前后摆。
 * 手臂与同侧腿反相，躯干做双倍频轻微起伏 —— 这三条就能让方块人看起来在走，
 * 而不是贴地滑行。
 */
function poseBlock(moved: BlockoutBlock, original: BlockoutBlock, offset: { vx: number; vy: number }, time: number): BlockoutBlock {
    const part = original.part;
    // 没有关节标记的部件（建筑、车、树）原样返回。
    if (!part) return moved;
    const speed = Math.hypot(offset.vx, offset.vy);
    // 低于半速就当站定：否则关键帧端点外的微小抖动会让角色原地踏步。
    const moving = speed > 0.5;
    const phase = time * DEFAULT_CADENCE * Math.PI * 2;
    const alongX = Math.abs(offset.vx) >= Math.abs(offset.vy);
    const sign = original.side === "left" ? 1 : -1;

    if (part === "leg") {
        if (!moving) return moved;
        const swing = Math.sin(phase) * sign;
        return {
            ...moved,
            x: alongX ? moved.x + swing * LEG_SWING : moved.x,
            y: alongX ? moved.y : moved.y + swing * LEG_SWING,
            // 抬脚：只有向前摆的那条腿离地，另一条踩实。
            z: (moved.z ?? 0) + Math.max(0, swing) * LEG_LIFT,
        };
    }
    if (part === "arm") {
        if (!moving) return moved;
        // 手臂与同侧腿反相。
        const swing = -Math.sin(phase) * sign;
        return {
            ...moved,
            x: alongX ? moved.x + swing * ARM_SWING : moved.x,
            y: alongX ? moved.y : moved.y + swing * ARM_SWING,
        };
    }
    if (!moving) return moved;
    // 双倍频起伏：每迈一步身体上下一次。
    const bob = Math.abs(Math.sin(phase)) * BOB;
    return { ...moved, z: (moved.z ?? 0) + bob };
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
 * 用户设定的 duration 是「预演多长」，但关键帧可能超出它，
 * 所以取两者较大值再留 1 秒余量 —— 否则刚拖到末尾的关键帧会被裁掉看不见。
 */
export function timelineDuration(tracks: CastTrack[], preferred: string) {
    const base = preferred === "auto" ? 0 : Number(preferred) || 0;
    const keyed = trackDuration(tracks);
    return Math.max(base, keyed + 1, 5);
}

/**
 * 自动补一条「从当前位置走到目标位置」的关键帧，落在时间轴末尾。
 *
 * 这是最常用的操作：先把角色摆到起点，再点一下「记录走位」，
 * 拖时间轴到末尾把角色挪到终点。这里只加末帧，起点由调用方保证。
 */
export function appendKeyframe(tracks: CastTrack[], groupId: string, time: number, anchor: { x: number; y: number }, label?: string): CastTrack[] {
    const frame: CastKeyframe = { id: nanoid(), groupId, time: Math.max(0, time), x: anchor.x, y: anchor.y };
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

/** 拖动时间轴上关键帧的时刻；夹在 0 以上，避免负时间。 */
export function moveKeyframe(tracks: CastTrack[], frameId: string, time: number): CastTrack[] {
    return tracks.map((track) => ({
        ...track,
        keyframes: sortKeyframes(track.keyframes.map((frame) => (frame.id === frameId ? { ...frame, time: Math.max(0, time) } : frame))),
    }));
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
export function upsertKeyframe(tracks: CastTrack[], groupId: string, time: number, anchor: { x: number; y: number }, options: { label?: string; tolerance?: number } = {}): CastTrack[] {
    const tolerance = options.tolerance ?? 0.08;
    const target = tracks.find((track) => track.groupId === groupId);
    if (!target) {
        return appendKeyframe(tracks, groupId, time, anchor, options.label);
    }
    const near = target.keyframes.find((frame) => Math.abs(frame.time - time) <= tolerance);
    if (near) {
        return tracks.map((track) =>
            track.groupId === groupId ? { ...track, keyframes: sortKeyframes(track.keyframes.map((frame) => (frame.id === near.id ? { ...frame, time: Math.max(0, time), x: anchor.x, y: anchor.y } : frame))) } : track,
        );
    }
    return appendKeyframe(tracks, groupId, time, anchor);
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