import { expect, test } from "bun:test";

import {
    appendKeyframe,
    applyAnimation,
    castAnchor,
    castFacingOf,
    castGroups,
    DEFAULT_EASE,
    EASES,
    easeProgress,
    keyframesAt,
    moveKeyframe,
    movedCastGroups,
    removeKeyframe,
    removeKeyframesAt,
    resolveEase,
    sampleTracks,
    seedTracks,
    setKeyframeEase,
    sortKeyframes,
    timelineDuration,
    trackCurvePaths,
    trackDuration,
    upsertKeyframe,
    upsertKeyframes,
    type CastKeyframe,
    type CastTrack,
    type EaseName,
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

test("时间轴长度取「设定时长」与「关键帧末刻」的较大值，只在关键帧顶到末尾时留余量", () => {
    const tracks = [trackOf("cast-0", [[0, 0, 0], [12, 10, 0]])];
    expect(trackDuration(tracks)).toBe(12);
    // 关键帧超出自定义时长时，时间轴要跟着长，并留 1 秒余量免得末帧贴着边缘
    expect(timelineDuration(tracks, "5")).toBe(13);
    // 关键帧很短时至少给 5 秒，否则时间轴挤成一条线
    expect(timelineDuration([], "auto")).toBe(5);
    expect(timelineDuration([], "10")).toBe(10);
    // 末帧正好落在设定时长上：不能再 +1，否则选了 10s 会导出 11s
    const onEnd = [trackOf("cast-0", [[0, 0, 0], [10, 10, 0]])];
    expect(timelineDuration(onEnd, "10")).toBe(10);
    // 末帧在设定时长之内：末尾留白是用户要的，不加余量
    const inside = [trackOf("cast-0", [[0, 0, 0], [4, 10, 0]])];
    expect(timelineDuration(inside, "10")).toBe(10);
    // 浮点误差（9.97 / 10.2）也要按「顶到末尾」处理，不能差 0.03 秒就多给 1 秒
    expect(timelineDuration([trackOf("cast-0", [[0, 0, 0], [9.97, 10, 0]])], "10")).toBe(10);
    expect(timelineDuration([trackOf("cast-0", [[0, 0, 0], [10.2, 10, 0]])], "10")).toBe(11.2);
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
// ── 缓动曲线 ──
// 曲线最容易错的三处：端点不精确（角色到不了终点）、曲线挂错帧（改后面影响前面）、
// 相位仍按时间推进（减速时腿还在原速摆，看着像溜冰）。

test("所有曲线的端点精确为 0 与 1，越界输入被夹住", () => {
    for (const ease of EASES) {
        expect(easeProgress(ease, 0)).toBe(0);
        expect(easeProgress(ease, 1)).toBe(1);
        // 越界不该外推成负位移或超出终点
        expect(easeProgress(ease, -3)).toBe(0);
        expect(easeProgress(ease, 4)).toBe(1);
    }
    // 缺省值必须和显式传 DEFAULT_EASE 完全一致（旧数据没有 ease 字段）
    expect(easeProgress(undefined, 0.37)).toBe(easeProgress(DEFAULT_EASE, 0.37));
});

test("linear 与改动前逐点一致", () => {
    for (const ratio of [0, 0.1, 0.25, 0.5, 0.9, 1]) {
        expect(easeProgress("linear", ratio)).toBeCloseTo(ratio, 10);
    }
});

test("easeInOut 起步与刹车都接近静止，中段才到最快", () => {
    // 前 10% 走的路程应远小于线性的 10%：这就是「起步不突兀」
    expect(easeProgress("easeInOut", 0.1)).toBeLessThan(0.1 * 0.4);
    // 后 10% 同理：刹得住
    expect(1 - easeProgress("easeInOut", 0.9)).toBeLessThan(0.1 * 0.4);
    // 中点是半程，且曲线关于中点对称
    expect(easeProgress("easeInOut", 0.5)).toBeCloseTo(0.5, 10);
    expect(easeProgress("easeInOut", 0.5 - 0.2) + easeProgress("easeInOut", 0.5 + 0.2)).toBeCloseTo(1, 10);
});

test("曲线单调递增，角色不会倒退", () => {
    for (const ease of EASES) {
        let previous = -1;
        for (let step = 0; step <= 100; step++) {
            const value = easeProgress(ease, step / 100);
            expect(value).toBeGreaterThanOrEqual(previous);
            previous = value;
        }
    }
});

test("缓动真的改变了中途位置，但不改变端点", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const torsoOf = (source: typeof scene) => source.blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!;
    const make = (ease: EaseName) => [{ ...trackOf("cast-0", [[0, anchor.x, anchor.y], [4, anchor.x + 400, anchor.y]]), keyframes: [{ id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, ease }, { id: "b", groupId: "cast-0", time: 4, x: anchor.x + 400, y: anchor.y }] }];
    const linearMid = torsoOf(applyAnimation(scene, make("linear"), 1)).x;
    const easedMid = torsoOf(applyAnimation(scene, make("easeInOut"), 1)).x;
    // 1 秒是 1/4 段：linear 走 100，easeInOut 应明显更少
    expect(linearMid - anchor.x).toBeCloseTo(100, 5);
    expect(easedMid - anchor.x).toBeLessThan(100 * 0.8);
    // 两端仍然精确落在关键帧上
    for (const ease of EASES) {
        expect(torsoOf(applyAnimation(scene, make(ease), 0)).x).toBeCloseTo(anchor.x, 5);
        expect(torsoOf(applyAnimation(scene, make(ease), 4)).x).toBeCloseTo(anchor.x + 400, 5);
    }
});

test("hold 停在本帧，到下一帧才瞬移", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "cast-0",
            keyframes: [
                { id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, ease: "hold" },
                { id: "b", groupId: "cast-0", time: 3, x: anchor.x + 300, y: anchor.y },
            ],
        },
    ];
    const torsoOf = (time: number) => applyAnimation(scene, tracks, time).blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!.x;
    expect(torsoOf(0)).toBeCloseTo(anchor.x, 5);
    expect(torsoOf(1.5)).toBeCloseTo(anchor.x, 5);
    expect(torsoOf(2.99)).toBeCloseTo(anchor.x, 5);
    expect(torsoOf(3)).toBeCloseTo(anchor.x + 300, 5);
});

test("曲线挂在起点帧：改后一帧的曲线不影响前一段", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const base: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "cast-0",
            keyframes: [
                { id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y },
                { id: "b", groupId: "cast-0", time: 2, x: anchor.x + 200, y: anchor.y },
                { id: "c", groupId: "cast-0", time: 4, x: anchor.x + 400, y: anchor.y },
            ],
        },
    ];
    const torsoAt = (tracks: CastTrack[], time: number) => applyAnimation(scene, tracks, time).blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!.x;
    // 把中段（b→c）改成 hold，0–2 秒之间必须完全不变
    const edited = setKeyframeEase(base, "b", "hold");
    expect(torsoAt(edited, 1)).toBeCloseTo(torsoAt(base, 1), 10);
    // 但 2–4 秒之间确实变成保持
    expect(torsoAt(edited, 3)).toBeCloseTo(torsoAt(base, 2), 5);
});

test("setKeyframeEase 只改目标帧，其它帧与其它轨道不动", () => {
    const tracks: CastTrack[] = [
        { ...trackOf("cast-0", [[0, 0, 0], [2, 10, 0]]), keyframes: [{ id: "a", groupId: "cast-0", time: 0, x: 0, y: 0 }, { id: "b", groupId: "cast-0", time: 2, x: 10, y: 0 }] },
        { ...trackOf("cast-1", [[0, 5, 5]]), keyframes: [{ id: "c", groupId: "cast-1", time: 0, x: 5, y: 5 }] },
    ];
    const next = setKeyframeEase(tracks, "a", "easeIn");
    expect(next[0]!.keyframes[0]!.ease).toBe("easeIn");
    expect(next[0]!.keyframes[1]!.ease).toBeUndefined();
    expect(next[1]).toBe(tracks[1]!);
});

test("步态按累计步程推进：速度不同但走了同样距离时，腿的姿态相同", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    // 同样走 120 单位，一条用 2 秒、一条用 8 秒；在各自「刚走完 120」的时刻比较
    const fast: CastTrack[] = [{ ...trackOf("cast-0", [[0, anchor.x, anchor.y], [2, anchor.x + 120, anchor.y]]), keyframes: [{ id: "f0", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, ease: "linear" }, { id: "f1", groupId: "cast-0", time: 2, x: anchor.x + 120, y: anchor.y }] }];
    const slow: CastTrack[] = [{ ...trackOf("cast-0", [[0, anchor.x, anchor.y], [8, anchor.x + 120, anchor.y]]), keyframes: [{ id: "s0", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, ease: "linear" }, { id: "s1", groupId: "cast-0", time: 8, x: anchor.x + 120, y: anchor.y }] }];
    const legsAt = (tracks: CastTrack[], time: number) =>
        applyAnimation(scene, tracks, time)
            .blocks.filter((item) => item.groupId === "cast-0" && item.part === "leg")
            .map((item) => Math.round((item.x - anchor.x) * 1000) / 1000);
    // 1 秒走完一半 = 2 秒走完一半，位移一样，腿部偏移也该一样
    expect(legsAt(slow, 1)).toEqual(legsAt(fast, 0.25));
});

test("减速到接近静止时腿收回原位，且收的过程是连续的（不溜冰、不弹跳）", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    // easeOut 在尾段速度趋近 0
    const tracks: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "cast-0",
            keyframes: [
                { id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, ease: "easeOut" },
                { id: "b", groupId: "cast-0", time: 4, x: anchor.x + 200, y: anchor.y },
            ],
        },
    ];
    // 用「腿相对躯干」的偏移衡量摆动：绝对坐标里还含着 200 位移，不能直接比基准。
    const legOffsets = (time: number) => {
        const blocks = applyAnimation(scene, tracks, time).blocks;
        const torso = blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!;
        return blocks.filter((item) => item.groupId === "cast-0" && item.part === "leg").map((item) => item.x - torso.x);
    };
    // 终点速度低于满摆幅阈值，腿应基本收回（相对躯干偏移只剩一点点余量）
    expect(legOffsets(4).every((value) => Math.abs(value) < 1.5)).toBe(true);
    // 收的过程连续：末段每一小步的变化都小于摆幅本身，不会「突然弹回」
    let previous = legOffsets(3.9);
    for (const time of [3.93, 3.95, 3.97, 3.99, 4]) {
        const current = legOffsets(time);
        // 单步变化不超过 0.6 单位：满摆幅是 2.6，弹跳会一次跳掉大半个摆幅
        for (let index = 0; index < current.length; index++) {
            expect(Math.abs(current[index]! - previous[index]!)).toBeLessThan(0.6);
        }
        previous = current;
    }
});

test("起步是从静止加速出来的：前 0.2 秒走的距离远小于匀速", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    // 4 秒走 400 单位，匀速应为 100 单位/秒
    const tracks: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "cast-0",
            keyframes: [
                { id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, ease: "easeInOut" },
                { id: "b", groupId: "cast-0", time: 4, x: anchor.x + 400, y: anchor.y },
            ],
        },
    ];
    const torsoX = (time: number) => applyAnimation(scene, tracks, time).blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!.x;
    const firstStep = torsoX(0.2) - torsoX(0);
    // 线性会是 20；缓动起步应明显更少（约 3）
    expect(firstStep).toBeLessThan(20 * 0.4);
    expect(firstStep).toBeGreaterThan(0);
    // 但整段总位移必须一点不少
    expect(torsoX(4) - torsoX(0)).toBeCloseTo(400, 5);
});

// ── 缺省曲线策略 ──
// 一律 easeInOut 的坑：多段走位会在每个中间关键帧减速到零再加速，转角一顿一顿。

test("没有显式设置时：首段只缓起步、末段只缓刹车、中间匀速", () => {
    const frames: CastKeyframe[] = [
        { id: "a", groupId: "cast-0", time: 0, x: 0, y: 0 },
        { id: "b", groupId: "cast-0", time: 2, x: 100, y: 0 },
        { id: "c", groupId: "cast-0", time: 4, x: 200, y: 0 },
        { id: "d", groupId: "cast-0", time: 6, x: 300, y: 0 },
    ];
    // 首段只缓起步（段末速度仍高，能接上下一段）
    expect(resolveEase(frames, 0)).toBe("easeIn");
    // 末段只缓刹车（段初速度高，能接住上一段）
    expect(resolveEase(frames, frames.length - 2)).toBe("easeOut");
    // 中间段匀速，否则每个转角都要停一下
    expect(resolveEase(frames, 1)).toBe("linear");
    // 一段到底（两帧）：两头都缓
    expect(resolveEase(frames.slice(0, 2), 0)).toBe(DEFAULT_EASE);
    // 单帧没有段，给什么都是同一个值，不该崩
    expect(resolveEase(frames.slice(0, 1), 0)).toBe(DEFAULT_EASE);
});

test("显式设置过的曲线优先于缺省策略", () => {
    const frames: CastKeyframe[] = [
        { id: "a", groupId: "cast-0", time: 0, x: 0, y: 0, ease: "hold" },
        { id: "b", groupId: "cast-0", time: 2, x: 100, y: 0, ease: "easeIn" },
        { id: "c", groupId: "cast-0", time: 4, x: 200, y: 0 },
    ];
    expect(resolveEase(frames, 0)).toBe("hold");
    // 中间段本来默认 linear，显式设成 easeIn 就按显式来
    expect(resolveEase(frames, 1)).toBe("easeIn");
});

test("多段走位穿过中间关键帧时速度不为零（不顿挫）", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    // 三个关键帧、两段：如果中间帧也套 easeInOut，t=1s 附近的瞬时速度会趋近 0
    const tracks: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "cast-0",
            keyframes: [
                { id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y },
                { id: "b", groupId: "cast-0", time: 2, x: anchor.x + 200, y: anchor.y },
                { id: "c", groupId: "cast-0", time: 4, x: anchor.x + 400, y: anchor.y },
            ],
        },
    ];
    // 中间关键帧前后各 0.05 秒的速度：应为 100 单位/秒（匀速穿过去），不是接近 0
    for (const time of [1.95, 2.0, 2.05]) {
        const sample = sampleTracks(tracks, time)[0]!;
        expect(Math.abs(sample.vx)).toBeGreaterThan(80);
    }
    // 起步处速度接近 0：这才是缓动的效果
    expect(Math.abs(sampleTracks(tracks, 0.02)[0]!.vx)).toBeLessThan(20);
    // 终点处速度也接近 0
    expect(Math.abs(sampleTracks(tracks, 3.98)[0]!.vx)).toBeLessThan(20);
});

// ── 朝向关键帧 ──
// 曾经的真实缺陷：转向按钮只改了「画面上的块」，而关键帧只存 x/y，
// 渲染按关键帧重新摆位时宽深变化被覆盖率掉 —— 点「转向」纹丝不动。

test("关键帧存了朝向时，渲染结果真的转向了", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const baseFacing = castFacingOf(scene, "cast-0");
    const other = baseFacing === "ns" ? "ew" : "ns";
    const tracks: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "角色 1",
            keyframes: [{ id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, facing: other }],
        },
    ];
    const rendered = applyAnimation(scene, tracks, 0);
    expect(castFacingOf(rendered, "cast-0")).toBe(other);
    // 宽深必须真的互换了，而不是只有字段变了
    const dims = (source: typeof scene) => source.blocks.filter((item) => item.groupId === "cast-0").map((item) => `${item.w}x${item.d}`);
    expect(dims(rendered)).not.toEqual(dims(scene));
});

test("关键帧没有朝向时不干预基准姿态", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks: CastTrack[] = [{ groupId: "cast-0", label: "角色 1", keyframes: [{ id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y }] }];
    const rendered = applyAnimation(scene, tracks, 0);
    // 位置与朝向都应与基准一致
    expect(castAnchor(rendered, "cast-0")!.x).toBeCloseTo(anchor.x, 5);
    expect(castAnchor(rendered, "cast-0")!.y).toBeCloseTo(anchor.y, 5);
    expect(castFacingOf(rendered, "cast-0")).toBe(castFacingOf(scene, "cast-0"));
});

test("朝向是离散的：按关键帧时刻切换，中间不出现半转", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const base = castFacingOf(scene, "cast-0");
    const other = base === "ns" ? "ew" : "ns";
    const tracks: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "角色 1",
            keyframes: [
                { id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, facing: base },
                // 2 秒处转身，位置不变
                { id: "b", groupId: "cast-0", time: 2, x: anchor.x, y: anchor.y, facing: other },
            ],
        },
    ];
    // 2 秒前保持原朝向
    expect(castFacingOf(applyAnimation(scene, tracks, 0.5), "cast-0")).toBe(base);
    expect(castFacingOf(applyAnimation(scene, tracks, 1.99), "cast-0")).toBe(base);
    // 到点即切换，不存在「转了一半」
    expect(castFacingOf(applyAnimation(scene, tracks, 2), "cast-0")).toBe(other);
    expect(castFacingOf(applyAnimation(scene, tracks, 3), "cast-0")).toBe(other);
});

test("首帧之前的时刻沿用第一帧的朝向", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const base = castFacingOf(scene, "cast-0");
    const other = base === "ns" ? "ew" : "ns";
    // 首帧从 1 秒才开始，但朝向写在 1 秒那帧上
    const tracks: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "角色 1",
            keyframes: [
                { id: "a", groupId: "cast-0", time: 1, x: anchor.x, y: anchor.y, facing: other },
                { id: "b", groupId: "cast-0", time: 4, x: anchor.x + 100, y: anchor.y, facing: other },
            ],
        },
    ];
    // t=0 时不该突然用另一套姿态再在 1 秒转过去，会闪一下
    expect(castFacingOf(applyAnimation(scene, tracks, 0), "cast-0")).toBe(other);
});

test("upsert 不传 facing 时保留原有朝向（拖位置不该顺手清掉朝向）", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks = upsertKeyframe([], "cast-0", 0, anchor, { label: "角色 1", facing: "ns" });
    expect(tracks[0]!.keyframes[0]!.facing).toBe("ns");
    // 同一时刻只更新位置
    const moved = upsertKeyframe(tracks, "cast-0", 0, { x: anchor.x + 50, y: anchor.y }, { label: "角色 1" });
    expect(moved[0]!.keyframes[0]!.facing).toBe("ns");
    expect(moved[0]!.keyframes[0]!.x).toBeCloseTo(anchor.x + 50, 5);
});

test("转向后位置锚点不漂移", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const base = castFacingOf(scene, "cast-0");
    const other = base === "ns" ? "ew" : "ns";
    const tracks: CastTrack[] = [{ groupId: "cast-0", label: "角色 1", keyframes: [{ id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, facing: other }] }];
    // 关键帧里的 x/y 就是最终锚点 —— 旋转会改包围盒，但不能再把角色挪走
    const rendered = applyAnimation(scene, tracks, 0);
    expect(castAnchor(rendered, "cast-0")!.x).toBeCloseTo(anchor.x, 5);
    expect(castAnchor(rendered, "cast-0")!.y).toBeCloseTo(anchor.y, 5);
});

test("upsert 到「附近没有帧」的新时刻时，朝向不能丢", () => {
    // 真实缺陷回归：末行 appendKeyframe 漏传 options，导致
    // 「在 2.5 秒点转向」新增的那一帧 facing 为空，转向被静默丢掉。
    const anchor = castAnchor(scene, "cast-0")!;
    // 先有 t=0 的一帧（原朝向）
    let tracks = upsertKeyframe([], "cast-0", 0, anchor, { label: "角色 1", facing: "ew" });
    expect(tracks[0]!.keyframes[0]!.facing).toBe("ew");
    // 在 2.5 秒新增一帧并转向 —— 这是走「附近没有帧 -> append」那条分支
    tracks = upsertKeyframe(tracks, "cast-0", 2.5, { x: anchor.x - 3, y: anchor.y + 3 }, { label: "角色 1", facing: "ns" });
    expect(tracks[0]!.keyframes.length).toBe(2);
    const later = tracks[0]!.keyframes.find((frame) => frame.time === 2.5)!;
    expect(later.facing).toBe("ns");
    // 并且渲染出来真的转向了
    expect(castFacingOf(applyAnimation(scene, tracks, 3), "cast-0")).toBe("ns");
});

test("upsert 新建轨道时也保留朝向与标签", () => {
    // 同一条漏传路径的另一个入口：轨道还不存在
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks = upsertKeyframe([], "cast-0", 1, anchor, { label: "角色 1", facing: "ns" });
    expect(tracks[0]!.label).toBe("角色 1");
    expect(tracks[0]!.keyframes[0]!.facing).toBe("ns");
});

// ── 时间轴上的曲线可视化 ──
// 画出来的曲线必须和角色实际走的曲线是同一条，否则用户照着图判断
// 「哪里快哪里慢」会判断错。
// 另一个早先的画法错误：逐段各自从底部画到顶部，段与段之间高度跳回去，
// 看上去像角色每到一个关键帧就瞬移回原点 —— 所以按整条轨道画。

/** 把 path 字符串解析成坐标点，顺带校验格式合法。 */
function parsePath(path: string): Array<[number, number]> {
    expect(path.startsWith("M")).toBe(true);
    return path
        .slice(1)
        .split(" L")
        .map((pair) => {
            const [x, y] = pair.split(",").map(Number);
            return [x!, y!] as [number, number];
        });
}

/** 造一条两关键帧的轨道，方便直接观察整轨曲线。 */
function twoFrameTrack(ease: EaseName): CastTrack {
    return {
        groupId: "cast-0",
        label: "角色 1",
        keyframes: [
            { id: "a", groupId: "cast-0", time: 0, x: 0, y: 0, ease },
            { id: "b", groupId: "cast-0", time: 4, x: 400, y: 0 },
        ],
    };
}

test("整轨曲线的端点对齐：底部起、顶部终", () => {
    for (const ease of EASES) {
        const segments = trackCurvePaths(twoFrameTrack(ease).keyframes);
        expect(segments.length).toBe(1);
        const points = parsePath(segments[0]!.path);
        // x 铺满 0..100（单段就是整条轨道）
        expect(points[0]![0]).toBeCloseTo(0, 1);
        expect(points[points.length - 1]![0]).toBeCloseTo(100, 1);
        // y 从底(20) 到顶(0)
        expect(points[0]![1]).toBeCloseTo(20, 1);
        expect(points[points.length - 1]![1]).toBeCloseTo(0, 1);
    }
});

test("整轨曲线的每个采样点都等于 easeProgress 的累计结果", () => {
    for (const ease of EASES) {
        const segments = trackCurvePaths(twoFrameTrack(ease).keyframes, 24);
        const points = parsePath(segments[0]!.path);
        points.forEach(([x, y], index) => {
            expect(x).toBeCloseTo((index / 24) * 100, 1);
            expect(y).toBeCloseTo(20 - easeProgress(ease, index / 24) * 20, 1);
        });
    }
});

test("多段轨道：曲线跨关键帧连续，不会跳回底部（不能逐段归一化）", () => {
    // 两段等长走位。逐段归一化的话第二段会从 y=20 重新开始 —— 图上像瞬移回原点。
    const frames: CastKeyframe[] = [
        { id: "a", groupId: "cast-0", time: 0, x: 0, y: 0, ease: "linear" },
        { id: "b", groupId: "cast-0", time: 2, x: 100, y: 0, ease: "linear" },
        { id: "c", groupId: "cast-0", time: 4, x: 200, y: 0 },
    ];
    const segments = trackCurvePaths(frames);
    expect(segments.length).toBe(2);
    const first = parsePath(segments[0]!.path);
    const second = parsePath(segments[1]!.path);
    // 第一段末点 = 第二段起点（y 在中间高度，不是回到 20）
    expect(first[first.length - 1]![1]).toBeCloseTo(10, 1);
    expect(second[0]![1]).toBeCloseTo(10, 1);
    // 且第二段仍在继续向上，最终到顶部
    expect(second[second.length - 1]![1]).toBeCloseTo(0, 1);
});

test("多段轨道按距离归一化：走得远的那段在图上更高", () => {
    // 第一段走 100、第二段走 300（时间相同）
    const frames: CastKeyframe[] = [
        { id: "a", groupId: "cast-0", time: 0, x: 0, y: 0, ease: "linear" },
        { id: "b", groupId: "cast-0", time: 2, x: 100, y: 0, ease: "linear" },
        { id: "c", groupId: "cast-0", time: 4, x: 400, y: 0 },
    ];
    const segments = trackCurvePaths(frames);
    const first = parsePath(segments[0]!.path);
    const second = parsePath(segments[1]!.path);
    // 第一段只走了全程 1/4，所以它结束时高度 y = 20 - 5 = 15
    expect(first[first.length - 1]![1]).toBeCloseTo(15, 1);
    // 第二段斜率高得多（同样的 x 宽度走完剩下 3/4）
    expect(second[second.length - 1]![1]).toBeCloseTo(0, 1);
});

test("hold 段在图上表现为台阶：先贴底保持，末端才跳", () => {
    const segments = trackCurvePaths(twoFrameTrack("hold").keyframes, 10);
    const points = parsePath(segments[0]!.path);
    for (let index = 0; index < 10; index++) expect(points[index]![1]).toBeCloseTo(20, 1);
    expect(points[10]![1]).toBeCloseTo(0, 1);
});

test("单帧或无关键帧时没有曲线可画", () => {
    expect(trackCurvePaths([])).toEqual([]);
    expect(trackCurvePaths([{ id: "a", groupId: "cast-0", time: 0, x: 0, y: 0 }])).toEqual([]);
});

test("原地不动（位置不变）画成贴底水平线，不会除以零产生 NaN", () => {
    const frames: CastKeyframe[] = [
        { id: "a", groupId: "cast-0", time: 0, x: 50, y: 50 },
        { id: "b", groupId: "cast-0", time: 2, x: 50, y: 50 },
    ];
    const segments = trackCurvePaths(frames);
    expect(segments.length).toBe(1);
    for (const [x, y] of parsePath(segments[0]!.path)) {
        expect(Number.isFinite(x)).toBe(true);
        expect(y).toBeCloseTo(20, 5);
    }
});

test("曲线 y 单调向上（进度不倒退）", () => {
    for (const ease of EASES) {
        const segments = trackCurvePaths(twoFrameTrack(ease).keyframes, 30);
        const points = parsePath(segments[0]!.path);
        for (let index = 1; index < points.length; index++) {
            expect(points[index]![1]).toBeLessThanOrEqual(points[index - 1]![1] + 1e-6);
        }
    }
});

// ── 多角色同轨编辑 ──
// 群戏里「所有人一起停 / 一起走」是常态。逐个角色打帧既慢又容易漏，
// 漏掉的那个会在别人停住时继续往前走，剪出来才发现。

test("upsertKeyframes 一次给多个角色打同一时刻的帧", () => {
    const a = castAnchor(scene, "cast-0")!;
    const b = castAnchor(scene, "cast-1")!;
    const tracks = upsertKeyframes([], 2, [
        { groupId: "cast-0", anchor: a, label: "角色 1", facing: "ns" },
        { groupId: "cast-1", anchor: b, label: "角色 2", facing: "ew" },
    ]);
    expect(tracks.length).toBe(2);
    for (const track of tracks) {
        expect(track.keyframes.length).toBe(1);
        expect(track.keyframes[0]!.time).toBe(2);
    }
    // 各自的标签与朝向不能串
    expect(tracks.find((track) => track.groupId === "cast-0")!.label).toBe("角色 1");
    expect(tracks.find((track) => track.groupId === "cast-0")!.keyframes[0]!.facing).toBe("ns");
    expect(tracks.find((track) => track.groupId === "cast-1")!.keyframes[0]!.facing).toBe("ew");
});

test("upsertKeyframes 复用 upsert 的覆盖语义：同一时刻不叠加", () => {
    const a = castAnchor(scene, "cast-0")!;
    let tracks = upsertKeyframes([], 1, [{ groupId: "cast-0", anchor: a }]);
    expect(tracks[0]!.keyframes.length).toBe(1);
    // 1.05 在容差内，应覆盖而不是新增
    tracks = upsertKeyframes(tracks, 1.05, [{ groupId: "cast-0", anchor: { x: a.x + 30, y: a.y } }]);
    expect(tracks[0]!.keyframes.length).toBe(1);
    expect(tracks[0]!.keyframes[0]!.x).toBeCloseTo(a.x + 30, 5);
});

test("upsertKeyframes 空列表是空操作", () => {
    const tracks = upsertKeyframes([], 1, []);
    expect(tracks).toEqual([]);
});

test("removeKeyframesAt 删掉该时刻所有轨道的帧", () => {
    const a = castAnchor(scene, "cast-0")!;
    const b = castAnchor(scene, "cast-1")!;
    let tracks = upsertKeyframes([], 0, [
        { groupId: "cast-0", anchor: a },
        { groupId: "cast-1", anchor: b },
    ]);
    tracks = upsertKeyframes(tracks, 2, [
        { groupId: "cast-0", anchor: { x: a.x + 100, y: a.y } },
        { groupId: "cast-1", anchor: { x: b.x + 100, y: b.y } },
    ]);
    expect(tracks.every((track) => track.keyframes.length === 2)).toBe(true);
    // 删掉 2 秒那一拍：两条轨道各剩 t=0 一帧
    const after = removeKeyframesAt(tracks, 2);
    expect(after.length).toBe(2);
    expect(after.every((track) => track.keyframes.length === 1)).toBe(true);
    expect(after.every((track) => track.keyframes[0]!.time === 0)).toBe(true);
});

test("removeKeyframesAt 删空后轨道消失（不留空轨道）", () => {
    const a = castAnchor(scene, "cast-0")!;
    const tracks = upsertKeyframes([], 1, [{ groupId: "cast-0", anchor: a }]);
    expect(removeKeyframesAt(tracks, 1)).toEqual([]);
});

test("keyframesAt 报出该时刻所有轨道的帧", () => {
    const a = castAnchor(scene, "cast-0")!;
    const b = castAnchor(scene, "cast-1")!;
    const tracks = upsertKeyframes([], 3, [
        { groupId: "cast-0", anchor: a },
        { groupId: "cast-1", anchor: b },
    ]);
    const hit = keyframesAt(tracks, 3);
    expect(hit.length).toBe(2);
    expect(hit.map((item) => item.groupId).sort()).toEqual(["cast-0", "cast-1"]);
    // 容差内也算命中
    expect(keyframesAt(tracks, 3.05).length).toBe(2);
    // 差得远就不算
    expect(keyframesAt(tracks, 4).length).toBe(0);
});

test("多角色同刻打帧后，各自按自己的轨道独立运动", () => {
    const a = castAnchor(scene, "cast-0")!;
    const b = castAnchor(scene, "cast-1")!;
    // t=0 都在原位
    let tracks = upsertKeyframes([], 0, [
        { groupId: "cast-0", anchor: a },
        { groupId: "cast-1", anchor: b },
    ]);
    // t=2 只有 cast-0 往右走，cast-1 停住
    tracks = upsertKeyframes(tracks, 2, [{ groupId: "cast-0", anchor: { x: a.x + 100, y: a.y } }]);
    const mid = applyAnimation(scene, tracks, 1);
    const anchorOf = (source: typeof scene, groupId: string) => castAnchor(source, groupId)!;
    // cast-0 走了一半
    expect(anchorOf(mid, "cast-0").x).toBeGreaterThan(a.x + 10);
    expect(anchorOf(mid, "cast-0").x).toBeLessThan(a.x + 100);
    // cast-1 只有一帧，全程停在原位
    expect(anchorOf(mid, "cast-1").x).toBeCloseTo(b.x, 5);
    expect(anchorOf(mid, "cast-1").y).toBeCloseTo(b.y, 5);
});
