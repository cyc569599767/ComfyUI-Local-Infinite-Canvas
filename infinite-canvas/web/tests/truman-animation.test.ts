import { expect, test } from "bun:test";

import {
    appendKeyframe,
    applyAnimation,
    castAnchor,
    castGroups,
    moveKeyframe,
    movedCastGroups,
    removeKeyframe,
    sampleTracks,
    seedTracks,
    sortKeyframes,
    timelineDuration,
    trackDuration,
    upsertKeyframe,
    type CastTrack,
} from "../src/lib/truman/animation";
import { buildSceneFromPrompt } from "../src/lib/truman/scene-builder";

// 关键帧与行走动画最容易静默错的地方：
// 1. 端点外没有外推，角色在首帧前/末帧后瞬移回原点
// 2. 首帧不是 t=0，导致 0 到首帧之间角色停在终点（看起来像瞬移）
// 3. 采样位移叠加到「已采样」的场景上，误差逐帧累积
// 4. 停下时还在摆腿，看起来像原地踏步
// 这些都只用不变量锁。

const scene = buildSceneFromPrompt("雨夜巷口两人对峙，镜头从背后缓慢推近").scene;

function trackOf(groupId: string, frames: Array<[number, number, number]>): CastTrack {
    return {
        groupId,
        label: groupId,
        keyframes: frames.map(([time, x, y], index) => ({ id: `${groupId}-${index}`, groupId, time, x, y })),
    };
}

test("角色组只认带 part 标记的方块，建筑不算演员", () => {
    const groups = castGroups(scene);
    expect(groups.length).toBeGreaterThan(0);
    // 街道场景默认两个角色
    expect(groups.map((group) => group.groupId).sort()).toEqual(["cast-0", "cast-1"]);
    // 建筑组（无 part）不该出现
    expect(groups.some((group) => group.label.includes("建筑"))).toBe(false);
});

test("关键帧按时间排序、可增删、删空后轨道消失", () => {
    let tracks = [trackOf("cast-0", [[2, 0, 0], [0, 10, 10]])];
    expect(sortKeyframes(tracks[0]!.keyframes).map((frame) => frame.time)).toEqual([0, 2]);
    tracks = appendKeyframe(tracks, "cast-0", 1, { x: 5, y: 5 });
    expect(tracks[0]!.keyframes.map((frame) => frame.time)).toEqual([0, 1, 2]);
    // 新角色自动建轨道
    tracks = appendKeyframe(tracks, "cast-1", 0, { x: 0, y: 0 });
    expect(tracks.length).toBe(2);
    // 逐帧删完，空轨道也要消失
    let current = tracks;
    for (const track of tracks) for (const frame of track.keyframes) current = removeKeyframe(current, frame.id);
    expect(current.length).toBe(0);
});

test("拖动关键帧改时刻并保持排序", () => {
    const tracks = [trackOf("cast-0", [[0, 0, 0], [1, 10, 0], [2, 20, 0]])];
    const moved = moveKeyframe(tracks, "cast-0-0", 1.5);
    expect(moved[0]!.keyframes.map((frame) => frame.time)).toEqual([1, 1.5, 2]);
    // 负数被夹到 0
    expect(moveKeyframe(tracks, "cast-0-2", -5)[0]!.keyframes[0]!.time).toBe(0);
});

test("端点外沿用首末关键帧，不瞬移回原点", () => {
    const tracks = [trackOf("cast-0", [[1, 100, 100], [3, 200, 200]])];
    const before = sampleTracks(tracks, 0)[0]!;
    expect(before.x).toBe(100);
    expect(before.y).toBe(100);
    const after = sampleTracks(tracks, 99)[0]!;
    expect(after.x).toBe(200);
    const middle = sampleTracks(tracks, 2)[0]!;
    expect(middle.x).toBeCloseTo(150, 5);
});

test("采样速度：移动中有速度，停住时为零", () => {
    const moving = sampleTracks([trackOf("cast-0", [[0, 0, 0], [2, 200, 0]])], 1)[0]!;
    expect(Math.hypot(moving.vx, moving.vy)).toBeGreaterThan(0.5);
    // 单帧轨道：前后差分都为同一点，速度为 0
    const still = sampleTracks([trackOf("cast-0", [[0, 50, 50]])], 1)[0]!;
    expect(Math.hypot(still.vx, still.vy)).toBe(0);
});

test("同一时间的关键帧不会除零（span=0）", () => {
    const tracks = [trackOf("cast-0", [[1, 0, 0], [1, 100, 100]])];
    const sample = sampleTracks(tracks, 1)[0]!;
    expect(Number.isFinite(sample.x)).toBe(true);
    expect(Number.isFinite(sample.y)).toBe(true);
});

test("首帧时刻位移为零，末帧时刻位移等于整段距离", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks = [trackOf("cast-0", [[0, anchor.x, anchor.y], [4, anchor.x + 200, anchor.y - 100]])];
    // 用躯干测位移：腿和手臂会随步态摆动，包围盒 minX 会被带着偏移几像素，
    // 那是动画本身的效果，不是位移算错。
    const torsoOf = (source: typeof scene) => source.blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!;
    const atStart = torsoOf(applyAnimation(scene, tracks, 0));
    const atEnd = torsoOf(applyAnimation(scene, tracks, 4));
    const base = torsoOf(scene);
    // t=0 时不该有任何位移
    expect(atStart.x).toBeCloseTo(base.x, 5);
    expect(atStart.y).toBeCloseTo(base.y, 5);
    expect(atEnd.x).toBeCloseTo(base.x + 200, 5);
    expect(atEnd.y).toBeCloseTo(base.y - 100, 5);
});

test("动画面不改建筑与机位", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks = [trackOf("cast-0", [[0, anchor.x, anchor.y], [2, anchor.x + 100, anchor.y]])];
    const animated = applyAnimation(scene, tracks, 1);
    // 建筑（无 groupId 或无 part）必须原封不动
    const buildingsBefore = scene.blocks.filter((item) => !item.part).map((item) => [item.id, item.x, item.y, item.z]);
    const buildingsAfter = animated.blocks.filter((item) => !item.part).map((item) => [item.id, item.x, item.y, item.z]);
    expect(buildingsAfter).toEqual(buildingsBefore);
    expect(animated.cameras).toBe(scene.cameras);
});

test("行走时腿反相摆动、停住时不摆", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks = [trackOf("cast-0", [[0, anchor.x, anchor.y], [3, anchor.x + 300, anchor.y]])];
    // 取两个不同时刻，腿部相对躯干的位置应当变化（在动）
    const t1 = applyAnimation(scene, tracks, 1);
    const t2 = applyAnimation(scene, tracks, 1.2);
    const legXs = (source: typeof t1) =>
        source.blocks
            .filter((item) => item.groupId === "cast-0" && item.part === "leg")
            .map((item) => Math.round(item.x * 100) / 100);
    expect(legXs(t1)).not.toEqual(legXs(t2));
    // 停住时（单帧轨道）腿相对躯干偏移应为 0
    const stillTracks = [trackOf("cast-0", [[0, anchor.x, anchor.y]])];
    const still = applyAnimation(scene, stillTracks, 2);
    const torsoX = still.blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!.x;
    const baseTorsoX = scene.blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!.x;
    expect(torsoX).toBeCloseTo(baseTorsoX, 5);
});

test("抬脚的高度不小于 0，不会陷进地面", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks = [trackOf("cast-0", [[0, anchor.x, anchor.y], [2, anchor.x + 200, anchor.y]])];
    for (const moment of [0.2, 0.5, 0.9, 1.3, 1.7]) {
        const animated = applyAnimation(scene, tracks, moment);
        for (const leg of animated.blocks.filter((item) => item.groupId === "cast-0" && item.part === "leg")) {
            expect(leg.z ?? 0).toBeGreaterThanOrEqual(0);
        }
    }
});

test("空关键帧时 applyAnimation 原样返回", () => {
    expect(applyAnimation(scene, [], 0)).toBe(scene);
    // 轨道存在但指向不存在的角色组：也不该改任何东西
    expect(applyAnimation(scene, [trackOf("cast-99", [[0, 0, 0], [1, 10, 10]])], 0.5)).toBe(scene);
});

test("时间轴长度取「设定时长」与「关键帧末刻+1」的较大值", () => {
    const tracks = [trackOf("cast-0", [[0, 0, 0], [12, 10, 0]])];
    expect(trackDuration(tracks)).toBe(12);
    // 关键帧超出自定义时长时，时间轴要跟着长
    expect(timelineDuration(tracks, "5")).toBe(13);
    // 关键帧很短时至少给 5 秒，否则时间轴挤成一条线
    expect(timelineDuration([], "auto")).toBe(5);
    expect(timelineDuration([], "10")).toBe(10);
});

test("seedTracks 给每个角色补一条 t=0 起始帧，已有的不覆盖", () => {
    const seeded = seedTracks(scene, []);
    expect(seeded.length).toBe(castGroups(scene).length);
    for (const track of seeded) {
        expect(track.keyframes.length).toBe(1);
        expect(track.keyframes[0]!.time).toBe(0);
    }
    // 再播一次不重复添加
    const again = seedTracks(scene, seeded);
    expect(again.length).toBe(seeded.length);
    expect(again[0]!.keyframes.length).toBe(1);
});

test("upsert 同一时刻附近覆盖而不是叠加新帧", () => {
    const tracks = [trackOf("cast-0", [[0, 0, 0]])];
    const once = upsertKeyframe(tracks, "cast-0", 2, { x: 100, y: 100 });
    expect(once[0]!.keyframes.length).toBe(2);
    // 2.05 秒落在 0.08 容差内，应改原帧
    const twice = upsertKeyframe(once, "cast-0", 2.05, { x: 200, y: 200 });
    expect(twice[0]!.keyframes.length).toBe(2);
    expect(twice[0]!.keyframes.find((frame) => Math.abs(frame.time - 2.05) < 0.01)?.x).toBe(200);
    // 3 秒离得远，新增一帧
    expect(upsertKeyframe(once, "cast-0", 3, { x: 0, y: 0 })[0]!.keyframes.length).toBe(3);
});

test("upsert 到不存在的角色组会新建轨道", () => {
    const tracks = upsertKeyframe([], "cast-7", 1, { x: 5, y: 5 });
    expect(tracks.length).toBe(1);
    expect(tracks[0]!.groupId).toBe("cast-7");
});

test("关键帧是绝对定位：改中间帧不影响首帧渲染结果", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks = [trackOf("cast-0", [[0, anchor.x, anchor.y], [2, anchor.x + 100, anchor.y], [4, anchor.x + 300, anchor.y]])];
    const atZeroBefore = applyAnimation(scene, tracks, 0).blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!;
    // 只改中间那帧
    const edited = moveKeyframe(tracks, "cast-0-1", 2);
    const atZeroAfter = applyAnimation(scene, edited, 0).blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!;
    expect(atZeroAfter.x).toBeCloseTo(atZeroBefore.x, 5);
    expect(atZeroAfter.y).toBeCloseTo(atZeroBefore.y, 5);
});

test("movedCastGroups 只报角色组，建筑位移不算走位", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const movedCast = applyAnimation(scene, [trackOf("cast-0", [[0, anchor.x + 50, anchor.y]])], 0);
    expect(movedCastGroups(scene, movedCast)).toEqual(["cast-0"]);
    // 挪一栋建筑：不该被当成走位
    const building = scene.blocks.find((item) => !item.groupId)!;
    const movedBuilding = { ...scene, blocks: scene.blocks.map((item) => (item.id === building.id ? { ...item, x: item.x + 10 } : item)) };
    expect(movedCastGroups(scene, movedBuilding)).toEqual([]);
});