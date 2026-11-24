import { expect, test } from "bun:test";

import { faceGroup, groupAnchorOf, groupBoundsOf, groupFacingOf, rotateGroup90, translateGroupOf } from "../src/lib/truman/cast-geometry";
import { buildSceneFromPrompt } from "../src/lib/truman/scene-builder";
import type { BlockoutBlock } from "../src/lib/truman/blockout";

// 角色几何是最容易静默错的一块：转错了不会报错，只会让方块人散架或挪位置。
// 这些不变量是动画和场景构建共用的，必须锁住。

const scene = buildSceneFromPrompt("雨夜巷口两人对峙").scene;
const castBlocks = scene.blocks.filter((item) => item.groupId === "cast-0");

/** 造一个人：两块腿 + 躯干，肩膀跨 x（南北向）。 */
function makePerson(groupId = "g1"): BlockoutBlock[] {
    return [
        { id: "l", groupId, x: 0, y: 0, w: 2, d: 2, h: 9, part: "leg", side: "left" },
        { id: "r", groupId, x: 3, y: 0, w: 2, d: 2, h: 9, part: "leg", side: "right" },
        { id: "t", groupId, x: 0, y: 0, z: 9, w: 6, d: 3, h: 7, part: "torso" },
    ];
}

test("包围盒包含所有成员，不掺别的组", () => {
    const bounds = groupBoundsOf(castBlocks, "cast-0")!;
    for (const block of castBlocks) {
        expect(block.x).toBeGreaterThanOrEqual(bounds.minX);
        expect(block.y).toBeGreaterThanOrEqual(bounds.minY);
        expect(block.x + block.w).toBeLessThanOrEqual(bounds.maxX + 1e-9);
        expect(block.y + block.d).toBeLessThanOrEqual(bounds.maxY + 1e-9);
    }
    // 宽度深度必须为正
    expect(bounds.width).toBeGreaterThan(0);
    expect(bounds.depth).toBeGreaterThan(0);
    // 组不存在时返回 null 而不是全 Infinity 的盒子
    expect(groupBoundsOf(castBlocks, "nope")).toBeNull();
    expect(groupAnchorOf(castBlocks, "nope")).toBeNull();
});

test("朝向由「肩膀跨哪个轴」决定", () => {
    // 人工造的肩膀跨 x：宽 > 深 → 南北向
    expect(groupFacingOf(makePerson(), "g1")).toBe("ns");
    // 交换宽深就是东西向
    const turned = makePerson().map((item) => ({ ...item, w: item.d, d: item.w }));
    expect(groupFacingOf(turned, "g1")).toBe("ew");
    // 不存在的组回落到默认朝向，不抛错
    expect(groupFacingOf(makePerson(), "nope")).toBe("ns");
});

test("旋转 90° 保持整组中心不变，宽深互换", () => {
    const before = groupBoundsOf(castBlocks, "cast-0")!;
    const rotated = rotateGroup90(castBlocks, "cast-0");
    const after = groupBoundsOf(rotated, "cast-0")!;
    expect(after.centerX).toBeCloseTo(before.centerX, 5);
    expect(after.centerY).toBeCloseTo(before.centerY, 5);
    expect(after.width).toBeCloseTo(before.depth, 5);
    expect(after.depth).toBeCloseTo(before.width, 5);
});

test("旋转的是整组而不是逐块换宽深（逐块会让人形散架）", () => {
    const person = makePerson();
    const before = groupBoundsOf(person, "g1")!;
    const rotated = rotateGroup90(person, "g1");
    // 相对中心的位置关系必须一致地转过去：逐块换宽深的话，
    // 偏离中心的腿会留在原地，两腿间距会变
    const spread = (blocks: BlockoutBlock[], axis: "x" | "y") => {
        const values = blocks.filter((item) => item.part === "leg").map((item) => (axis === "x" ? item.x + item.w / 2 : item.y + item.d / 2));
        return Math.max(...values) - Math.min(...values);
    };
    // 原来的 x 间距转到 y 上，且长度保持
    expect(spread(rotated, "y")).toBeCloseTo(spread(person, "x"), 5);
    // 旋转后整组仍在原来的中心上
    const after = groupBoundsOf(rotated, "g1")!;
    expect(after.centerX).toBeCloseTo(before.centerX, 5);
    expect(after.centerY).toBeCloseTo(before.centerY, 5);
});

test("旋转两次回到原状（宽深对调两次）", () => {
    const twice = rotateGroup90(rotateGroup90(castBlocks, "cast-0"), "cast-0");
    const dims = (blocks: BlockoutBlock[]) => blocks.map((item) => [item.w, item.d]);
    expect(dims(twice)).toEqual(dims(castBlocks));
});

test("faceGroup 幂等：已在目标朝向时返回同一引用", () => {
    const person = makePerson();
    const current = groupFacingOf(person, "g1");
    // 已是当前朝向 -> 同一个数组引用（避免无谓重建触发重渲染）
    expect(faceGroup(person, "g1", current)).toBe(person);
    // 换朝向 -> 新数组
    const other = current === "ns" ? "ew" : "ns";
    expect(faceGroup(person, "g1", other)).not.toBe(person);
});

test("平移只动目标组，其它组与形状不变", () => {
    const before = groupBoundsOf(castBlocks, "cast-0")!;
    const moved = translateGroupOf(scene.blocks, "cast-0", 25, -10);
    const after = groupBoundsOf(moved, "cast-0")!;
    expect(after.minX).toBeCloseTo(before.minX + 25, 5);
    expect(after.minY).toBeCloseTo(before.minY - 10, 5);
    expect(after.width).toBeCloseTo(before.width, 5);
    // cast-1 完全不动
    const other = (blocks: BlockoutBlock[]) => blocks.filter((item) => item.groupId === "cast-1").map((item) => [item.x, item.y, item.w, item.d]);
    expect(other(moved)).toEqual(other(scene.blocks));
});

test("锚点是包围盒左上角，不是中心", () => {
    const bounds = groupBoundsOf(castBlocks, "cast-0")!;
    const anchor = groupAnchorOf(castBlocks, "cast-0")!;
    expect(anchor.x).toBeCloseTo(bounds.minX, 5);
    expect(anchor.y).toBeCloseTo(bounds.minY, 5);
    // 与中心不同（否则关键帧位置会偏半个身位）
    expect(anchor.x).not.toBeCloseTo(bounds.centerX, 1);
});
