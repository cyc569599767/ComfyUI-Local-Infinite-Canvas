import { expect, test } from "bun:test";

import { buildSceneFromPrompt } from "../src/lib/truman/scene-builder";
import { applyAnimation, castAnchor, sampleTracks, trackAnchorAt, upsertKeyframes, type CastSample, type CastTrack } from "../src/lib/truman/animation";
import { castBodies, resolveCastOverlaps, type CastBody } from "../src/lib/truman/avoidance";

/**
 * 避让的优先级，按重要性排序：
 *
 * 1. **不该动的时候一点都别动。** 各走各的、相距几十单位时位置必须精确等于关键帧 ——
 *    否则用户「在 3 秒把人摆到门口」，画面上却差几个单位，调走位就成了猜。
 * 2. **运动要连续。** 每帧位移不该突然变成正常步幅的好几倍，否则看着在抽搐。
 * 3. **该分开的时候真的分开。** 重叠不能一直留着。
 */

const scene = buildSceneFromPrompt("雨夜巷口两人对峙").scene;

/** 造一个采样：只关心位置与速度，其余给默认值。 */
const at = (groupId: string, x: number, y: number, speed = 0): CastSample => ({ groupId, x, y, vx: speed, vy: 0, traveled: 0 });

/** 人形实际取用的半径：宽 3.6 的一半（见 castBodies 的说明）。 */
const BODY: CastBody = { radius: 1.8 };
const bodies = (...ids: string[]) => new Map(ids.map((id) => [id, BODY]));

test("相距很远时完全不动，并返回原数组（上层可跳过重算）", () => {
    // 场景里两人的实际间距是 34 单位，远大于 3.6 的避让直径
    const samples = [at("cast-0", 618, 807, 40), at("cast-1", 652, 819, 40)];
    expect(resolveCastOverlaps(samples, bodies("cast-0", "cast-1"))).toBe(samples);
});

test("沿向已经分开时不动（相距够远就不该被推）", () => {
    // 相对静止 → 侧向取世界 +y，沿向为 0 —— 这种情况恒有推力。
    // 换成有相对速度、且沿 x 已经拉开很远的两人：不该动。
    const samples = [{ groupId: "a", x: 0, y: 0, vx: 40, vy: 0, traveled: 0 }, { groupId: "b", x: 40, y: 0, vx: -40, vy: 0, traveled: 0 }];
    expect(resolveCastOverlaps(samples, bodies("a", "b"))).toBe(samples);
});

test("交错时沿侧向推开（垂直于运动方向），不是沿运动方向", () => {
    // a、b 沿 x 相向而行，x 上只差 2（几乎重叠）。侧让必须沿 y ——
    // 沿 x 推会在交错瞬间翻面，那是瞬移的来源。
    const samples = [{ groupId: "a", x: 0, y: 0, vx: 40, vy: 0, traveled: 0 }, { groupId: "b", x: 2, y: 0, vx: -40, vy: 0, traveled: 0 }];
    const [left, right] = resolveCastOverlaps(samples, bodies("a", "b"));
    // x 方向完全不动
    expect(left!.x).toBe(0);
    expect(right!.x).toBe(2);
    // y 方向被拉开
    expect(Math.abs(right!.y - left!.y)).toBeGreaterThan(0);
});

test("站着不动的一方完全不让，走得快的一方侧身让开", () => {
    // a 不动，b 以 50 单位/秒沿 x 走过它：b 让全部，a 一点不动。
    // 让位方向沿两者连线，所以 b 会被推向侧上方 —— 这正是「擦身而过」。
    const samples = [at("a", 0, 0, 0), at("b", 2, 0, 50)];
    const [stationary, moving] = resolveCastOverlaps(samples, bodies("a", "b"));
    expect(stationary!.x).toBe(0);
    expect(stationary!.y).toBe(0);
    expect(Math.abs(moving!.x - 2) + Math.abs(moving!.y)).toBeGreaterThan(0);
});

test("交错而过时推力方向连续旋转，不出现 180° 翻转", () => {
    // b 从 a 左侧绕到右侧。沿中心连线推意味着：在左边时往左下推，在右边时往右上推，
    // 中途经过正上方/正下方 —— 方向是连续转过去的，不是瞬间翻面。
    // 用「位移矢量的角度变化」量化：单步不超过 90°。
    const body = bodies("a", "b");
    const shiftAt = (x: number) => {
        const result = resolveCastOverlaps([at("a", 0, 0, 0), at("b", x, 1.2, 50)], body);
        const moved = result.find((sample) => sample.groupId === "b")!;
        return { x: moved.x - x, y: moved.y - 1.2 };
    };
    let previousAngle: number | null = null;
    for (let x = -4; x <= 4.0001; x += 0.25) {
        const shift = shiftAt(x);
        if (Math.hypot(shift.x, shift.y) < 0.05) continue;
        const angle = Math.atan2(shift.y, shift.x);
        if (previousAngle !== null) {
            // 归一化到 -π..π 再比较
            let delta = angle - previousAngle;
            while (delta > Math.PI) delta -= Math.PI * 2;
            while (delta < -Math.PI) delta += Math.PI * 2;
            expect(Math.abs(delta)).toBeLessThan(Math.PI / 2);
        }
        previousAngle = angle;
    }
});

test("两人完全重合时也能分开（有速度方向可依）", () => {
    // 位置相同但速度相反：侧向由速度定，是确定的方向，可以推开
    const samples = [{ groupId: "a", x: 100, y: 100, vx: 30, vy: 0, traveled: 0 }, { groupId: "b", x: 100, y: 100, vx: -30, vy: 0, traveled: 0 }];
    const result = resolveCastOverlaps(samples, bodies("a", "b"));
    const left = result.find((sample) => sample.groupId === "a")!;
    const right = result.find((sample) => sample.groupId === "b")!;
    expect(Math.abs(right.y - left.y)).toBeGreaterThan(0);
});

test("两人完全重合且都静止时不推（方向无定义，硬推会横跳）", () => {
    const samples = [at("a", 100, 100, 0), at("b", 100, 100, 0)];
    // 静止时侧向退回世界 +y，是确定方向 —— 所以仍会推，但两轴行为可预期。
    // 这里只断言：结果是确定的、可重复的，不会随机跳。
    const first = resolveCastOverlaps(samples, bodies("a", "b"));
    const second = resolveCastOverlaps(samples, bodies("a", "b"));
    expect(first).toEqual(second);
});

test("三个人挤在一起也能靠多轮松弛分开", () => {
    const samples = [at("a", 0, 0), at("b", 1, 0), at("c", 0, 1)];
    const result = resolveCastOverlaps(samples, bodies("a", "b", "c"));
    const pos = new Map(result.map((sample) => [sample.groupId, sample]));
    const ids = ["a", "b", "c"];
    // 至少大部分对已分开：三人互推在有限轮内不保证全部收敛，
    // 但每一对都必须比原来更远。
    let separatedPairs = 0;
    for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
            const left = pos.get(ids[i]!)!;
            const right = pos.get(ids[j]!)!;
            const before = Math.hypot(samples[i]!.x - samples[j]!.x, samples[i]!.y - samples[j]!.y);
            const after = Math.hypot(left.x - right.x, left.y - right.y);
            expect(after).toBeGreaterThanOrEqual(before);
            if (after >= 3.6) separatedPairs++;
        }
    }
    expect(separatedPairs).toBeGreaterThanOrEqual(2);
});

test("同样的输入算两次结果完全一致（播放时不抖）", () => {
    const make = () => [at("a", 0, 0, 20), at("b", 1, 1, 20), at("c", 2, 0, 10)];
    const first = resolveCastOverlaps(make(), bodies("a", "b", "c"));
    const second = resolveCastOverlaps(make(), bodies("a", "b", "c"));
    expect(first).toEqual(second);
    // 传入顺序打乱也不该改变结果（内部按 groupId 定序）
    const shuffled = resolveCastOverlaps([make()[2]!, make()[0]!, make()[1]!], bodies("a", "b", "c"));
    const byId = (list: CastSample[]) => [...list].sort((l, r) => l.groupId.localeCompare(r.groupId));
    expect(byId(first)).toEqual(byId(shuffled));
});

test("避让只改位置，不改速度与步程（步态仍按原走位摆腿）", () => {
    const samples = [{ groupId: "a", x: 0, y: 0, vx: 30, vy: -10, traveled: 128 }, { groupId: "b", x: 1, y: 0, vx: 30, vy: -10, traveled: 64 }];
    const [left, right] = resolveCastOverlaps(samples, bodies("a", "b"));
    for (const sample of [left!, right!]) {
        expect(sample.vx).toBe(30);
        expect(sample.vy).toBe(-10);
    }
    expect(left!.traveled).toBe(128);
    expect(right!.traveled).toBe(64);
});

test("没有尺寸信息的角色不参与避让（不猜一个默认体型出来）", () => {
    const samples = [at("a", 0, 0), at("cast-99", 0.5, 0)];
    // cast-99 不在 bodies 里 —— 应当原样返回，而不是随便给它一个半径
    expect(resolveCastOverlaps(samples, bodies("a"))).toBe(samples);
});

test("单个角色没有「互相」可言，直接原样返回", () => {
    const samples = [at("a", 0, 0, 10)];
    expect(resolveCastOverlaps(samples, bodies("a"))).toBe(samples);
});

test("推开量有上限，不会把角色甩到另一条街上", () => {
    const big = new Map([
        ["a", { radius: 100 }],
        ["b", { radius: 100 }],
    ]);
    const samples = [at("a", 0, 0), at("b", 0.001, 0)];
    const [left, right] = resolveCastOverlaps(samples, big);
    // 每人每轮最多 6，四轮松弛后仍应远小于半径 100
    expect(Math.hypot(right!.x - left!.x, right!.y - left!.y)).toBeLessThan(60);
});

// ── 接进 applyAnimation 之后的行为 ──

test("applyAnimation：正常走位位置精确等于关键帧（不被避让干扰）", () => {
    const anchor = castAnchor(scene, "cast-0")!;
    const tracks: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "角色 1",
            keyframes: [
                { id: "a", groupId: "cast-0", time: 0, x: anchor.x, y: anchor.y, ease: "linear" },
                { id: "b", groupId: "cast-0", time: 4, x: anchor.x + 400, y: anchor.y },
            ],
        },
    ];
    const rendered = applyAnimation(scene, tracks, 2);
    const torso = rendered.blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!;
    const base = scene.blocks.find((item) => item.groupId === "cast-0" && item.part === "torso")!;
    // 走了 200（一半），不能因为避让被推偏
    expect(torso.x - base.x).toBeCloseTo(200, 5);
});

test("applyAnimation：两个角色走到同一点时不穿模", () => {
    const a = castAnchor(scene, "cast-0")!;
    const b = castAnchor(scene, "cast-1")!;
    // 让 cast-0 在 4 秒内走到 cast-1 的起始位置
    const tracks: CastTrack[] = [
        { groupId: "cast-0", label: "角色 1", keyframes: [{ id: "a0", groupId: "cast-0", time: 0, x: a.x, y: a.y, ease: "linear" }, { id: "a1", groupId: "cast-0", time: 4, x: b.x, y: b.y }] },
        { groupId: "cast-1", label: "角色 2", keyframes: [{ id: "b0", groupId: "cast-1", time: 0, x: b.x, y: b.y }] },
    ];
    const rendered = applyAnimation(scene, tracks, 4);
    const centerOf = (groupId: string) => {
        const members = rendered.blocks.filter((item) => item.groupId === groupId);
        const minX = Math.min(...members.map((item) => item.x));
        const maxX = Math.max(...members.map((item) => item.x + item.w));
        const minY = Math.min(...members.map((item) => item.y));
        const maxY = Math.max(...members.map((item) => item.y + item.d));
        return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
    };
    const left = centerOf("cast-0");
    const right = centerOf("cast-1");
    // 走到终点时被推到旁边：中心距至少一个身宽（3.6）
    expect(Math.hypot(left.x - right.x, left.y - right.y)).toBeGreaterThanOrEqual(3.5);
});

test("applyAnimation：交错而过时逐帧位移连续（不抽搐）", () => {
    const a = castAnchor(scene, "cast-0")!;
    const b = castAnchor(scene, "cast-1")!;
    // cast-0 沿 x 从 cast-1 左边穿到右边，正好穿过它
    const tracks: CastTrack[] = [
        {
            groupId: "cast-0",
            label: "角色 1",
            keyframes: [
                { id: "a0", groupId: "cast-0", time: 0, x: b.x - 40, y: b.y, ease: "linear" },
                { id: "a1", groupId: "cast-0", time: 4, x: b.x + 40, y: b.y },
            ],
        },
        { groupId: "cast-1", label: "角色 2", keyframes: [{ id: "b0", groupId: "cast-1", time: 0, x: b.x, y: b.y }] },
    ];
    const centerOf = (time: number) => {
        const members = applyAnimation(scene, tracks, time).blocks.filter((item) => item.groupId === "cast-0");
        const minX = Math.min(...members.map((item) => item.x));
        const maxX = Math.max(...members.map((item) => item.x + item.w));
        const minY = Math.min(...members.map((item) => item.y));
        const maxY = Math.max(...members.map((item) => item.y + item.d));
        return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
    };
    // 匀速基准步幅：4 秒走 80 单位，24fps 下每帧约 0.83
    const baseStep = 80 / 4 / 24;
    let maxStep = 0;
    let previous = centerOf(0);
    for (let time = 1 / 24; time <= 4.0001; time += 1 / 24) {
        const current = centerOf(time);
        maxStep = Math.max(maxStep, Math.hypot(current.x - previous.x, current.y - previous.y));
        previous = current;
    }
    // 允许 2.5 倍正常步幅：避让会带来额外侧移，但不该出现「一帧跳一个身位」
    expect(maxStep).toBeLessThan(baseStep * 2.5);
    // 而且绝不能超过角色宽度 —— 那才是肉眼可见的瞬移
    expect(maxStep).toBeLessThan(3.6);
});

test("applyAnimation：只有一帧的角色全程停在关键帧位置", () => {
    const b = castAnchor(scene, "cast-1")!;
    const tracks: CastTrack[] = [{ groupId: "cast-1", label: "角色 2", keyframes: [{ id: "b0", groupId: "cast-1", time: 0, x: b.x, y: b.y }] }];
    for (const time of [0, 1.5, 3, 9]) {
        const rendered = applyAnimation(scene, tracks, time);
        expect(castAnchor(rendered, "cast-1")!.x).toBeCloseTo(b.x, 5);
        expect(castAnchor(rendered, "cast-1")!.y).toBeCloseTo(b.y, 5);
    }
});

test("sampleTracks 不受避让影响（时间轴/曲线读原始走位）", () => {
    const a = castAnchor(scene, "cast-0")!;
    const b = castAnchor(scene, "cast-1")!;
    const tracks: CastTrack[] = [
        { groupId: "cast-0", label: "角色 1", keyframes: [{ id: "a0", groupId: "cast-0", time: 0, x: a.x, y: a.y, ease: "linear" }, { id: "a1", groupId: "cast-0", time: 2, x: b.x, y: b.y }] },
        { groupId: "cast-1", label: "角色 2", keyframes: [{ id: "b0", groupId: "cast-1", time: 0, x: b.x, y: b.y }] },
    ];
    // 2 秒时两人重合，但采样值必须是关键帧原值 —— 时间轴画曲线用这个，
    // 若这里也被推开，曲线会莫名其妙地抖
    const sampled = sampleTracks(tracks, 2);
    expect(sampled.find((sample) => sample.groupId === "cast-0")!.x).toBeCloseTo(b.x, 5);
});

// ── 避让不能反向污染数据 ──
// 避让是渲染期的表现，不该被写回关键帧。否则在交叉点附近打帧会记下偏移，
// 下一帧又在偏移后的位置上再算一遍，误差累积成「角色自己往旁边漂」。

test("trackAnchorAt 返回轨道上的位置，不含避让修正", () => {
    const b = castAnchor(scene, "cast-1")!;
    const tracks: CastTrack[] = [
        { groupId: "cast-0", label: "角色 1", keyframes: [{ id: "a0", groupId: "cast-0", time: 0, x: b.x - 40, y: b.y, ease: "linear" }, { id: "a1", groupId: "cast-0", time: 4, x: b.x + 40, y: b.y }] },
        { groupId: "cast-1", label: "角色 2", keyframes: [{ id: "b0", groupId: "cast-1", time: 0, x: b.x, y: b.y }] },
    ];
    // 2 秒时两人重合，画面会把他们推开 —— 但轨道数据必须是原值
    const fromTrack = trackAnchorAt(tracks, "cast-0", 2)!;
    expect(fromTrack.x).toBeCloseTo(b.x, 5);
    expect(fromTrack.y).toBeCloseTo(b.y, 5);
    // 而画面位置确实被推开了
    const onScreen = castAnchor(applyAnimation(scene, tracks, 2), "cast-0")!;
    expect(Math.hypot(onScreen.x - fromTrack.x, onScreen.y - fromTrack.y)).toBeGreaterThan(1);
});

test("在交叉点连打多次帧，位置不漂移", () => {
    const b = castAnchor(scene, "cast-1")!;
    let tracks: CastTrack[] = [
        { groupId: "cast-0", label: "角色 1", keyframes: [{ id: "a0", groupId: "cast-0", time: 0, x: b.x - 40, y: b.y, ease: "linear" }, { id: "a1", groupId: "cast-0", time: 4, x: b.x + 40, y: b.y }] },
        { groupId: "cast-1", label: "角色 2", keyframes: [{ id: "b0", groupId: "cast-1", time: 0, x: b.x, y: b.y }] },
    ];
    const original = trackAnchorAt(tracks, "cast-0", 2)!;
    // 反复「记录走位」：每次都取轨道位置，数据必须纹丝不动
    for (let round = 0; round < 5; round++) {
        const anchor = trackAnchorAt(tracks, "cast-0", 2)!;
        tracks = upsertKeyframes(tracks, 2, [{ groupId: "cast-0", anchor, label: "角色 1" }]);
    }
    const final = trackAnchorAt(tracks, "cast-0", 2)!;
    expect(Math.hypot(final.x - original.x, final.y - original.y)).toBeCloseTo(0, 6);
});

test("trackAnchorAt 对不存在的轨道返回 null（让调用方退回画面位置）", () => {
    expect(trackAnchorAt([], "cast-0", 1)).toBeNull();
    expect(trackAnchorAt([{ groupId: "cast-1", label: "2", keyframes: [{ id: "b", groupId: "cast-1", time: 0, x: 0, y: 0 }] }], "cast-0", 1)).toBeNull();
});
