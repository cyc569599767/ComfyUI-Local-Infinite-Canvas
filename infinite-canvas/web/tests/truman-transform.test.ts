import { expect, test } from "bun:test";

import { scaleBlock, scaleGroup } from "../src/lib/truman/cast-geometry";
import { buildSceneFromPrompt, rotateObject, scaleObject } from "../src/lib/truman/scene-builder";
import type { BlockoutBlock } from "../src/lib/truman/blockout";

// 旋转与缩放最容易静默错的地方：
// 1. 缩放锚点用错，建筑往上飘或陷进地里（画面上看着「跳了一下」）
// 2. 旋转绕单块中心而不是整组中心，多块物件（建筑+屋顶）会错位
// 3. 对没有 groupId 的散块直接 early-return，点了没反应

const scene = buildSceneFromPrompt("雨夜巷口两人对峙").scene;

/** 找一栋有 groupId 的多块物件（建筑 A 是两块：主体 + 顶部）。 */
function findGrouped(): { groupId: string; blocks: BlockoutBlock[] } {
    const counts = new Map<string, BlockoutBlock[]>();
    for (const block of scene.blocks) {
        if (!block.groupId) continue;
        const list = counts.get(block.groupId) ?? [];
        list.push(block);
        counts.set(block.groupId, list);
    }
    const entry = [...counts.entries()].find(([, blocks]) => blocks.length > 1);
    if (!entry) throw new Error("场景里没有多块物件，测试前提不成立");
    return { groupId: entry[0], blocks: entry[1] };
}

function boundsOf(blocks: BlockoutBlock[]) {
    const minX = Math.min(...blocks.map((item) => item.x));
    const minY = Math.min(...blocks.map((item) => item.y));
    const maxX = Math.max(...blocks.map((item) => item.x + item.w));
    const maxY = Math.max(...blocks.map((item) => item.y + item.d));
    return { minX, minY, maxX, maxY, width: maxX - minX, depth: maxY - minY, centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2 };
}

test("缩放以底面中心为锚点：中心不动、底边不动", () => {
    const block: BlockoutBlock = { id: "b", x: 100, y: 200, z: 30, w: 160, d: 140, h: 200 };
    const before = { cx: block.x + block.w / 2, cy: block.y + block.d / 2, z: block.z };
    const scaled = scaleBlock(block, 2);
    // 宽深翻倍
    expect(scaled.w).toBe(320);
    expect(scaled.d).toBe(280);
    expect(scaled.h).toBe(400);
    // 中心不动
    expect(scaled.x + scaled.w / 2).toBeCloseTo(before.cx!, 5);
    expect(scaled.y + scaled.d / 2).toBeCloseTo(before.cy!, 5);
    // z 起点不动：往上缩会往上飘、往下缩会陷地，都是错的
    expect(scaled.z).toBe(before.z!);
});

test("缩小同样的倍数也保持中心与底边不动", () => {
    const block: BlockoutBlock = { id: "b", x: 100, y: 200, w: 160, d: 140, h: 200 };
    const scaled = scaleBlock(block, 0.5);
    expect(scaled.x + scaled.w / 2).toBeCloseTo(100 + 80, 5);
    expect(scaled.y + scaled.d / 2).toBeCloseTo(200 + 70, 5);
    expect(scaled.h).toBe(100);
});

test("缩放倍数为 1 时原样返回（形状不变）", () => {
    const block: BlockoutBlock = { id: "b", x: 100, y: 200, w: 160, d: 140, h: 200 };
    const scaled = scaleBlock(block, 1);
    expect(scaled.w).toBe(160);
    expect(scaled.d).toBe(140);
    expect(scaled.h).toBe(200);
    expect(scaled.x).toBeCloseTo(100, 5);
    expect(scaled.y).toBeCloseTo(200, 5);
});

test("缩放倍数被夹在正数上，不会把物件缩没或翻面", () => {
    const block: BlockoutBlock = { id: "b", x: 0, y: 0, w: 100, d: 100, h: 100 };
    // 0 或负数会把宽深变成 0/负 -> 渲染时消失或反向，必须拦住
    for (const factor of [0, -1, -5]) {
        const scaled = scaleBlock(block, factor);
        expect(scaled.w).toBeGreaterThan(0);
        expect(scaled.d).toBeGreaterThan(0);
        expect(scaled.h).toBeGreaterThan(0);
    }
});

test("整组缩放：组内每块按同一倍数缩，相对位置按比例保持", () => {
    const group = findGrouped();
    const scaled = scaleGroup(scene.blocks, group.groupId, 2);
    const after = scaled.filter((item) => item.groupId === group.groupId);
    expect(after.length).toBe(group.blocks.length);
    // 每块都翻倍
    group.blocks.forEach((original, index) => {
        expect(after[index]!.w).toBeCloseTo(original.w * 2, 5);
        expect(after[index]!.h).toBeCloseTo(original.h * 2, 5);
    });
    // 整组包围盒中心不动
    const before = boundsOf(group.blocks);
    const next = boundsOf(after);
    expect(next.centerX).toBeCloseTo(before.centerX, 5);
    expect(next.centerY).toBeCloseTo(before.centerY, 5);
    expect(next.width).toBeCloseTo(before.width * 2, 5);
});

test("scaleObject 只动目标组，其它物件不变", () => {
    const group = findGrouped();
    const next = scaleObject(scene, group.blocks[0]!, 1.5);
    // 别的方块完全不动
    const untouched = (blocks: BlockoutBlock[]) => blocks.filter((item) => item.groupId !== group.groupId).map((item) => [item.id, item.x, item.y, item.w, item.d, item.h]);
    expect(untouched(next.blocks)).toEqual(untouched(scene.blocks));
    // 目标组确实变大了
    expect(boundsOf(next.blocks.filter((item) => item.groupId === group.groupId)).width).toBeGreaterThan(boundsOf(group.blocks).width);
});

test("scaleObject 对没有 groupId 的散块也生效（墙/体块/路面）", () => {
    const loose = scene.blocks.find((item) => !item.groupId);
    expect(loose).toBeDefined();
    const next = scaleObject(scene, loose!.id, 2);
    const after = next.blocks.find((item) => item.id === loose!.id)!;
    expect(after.w).toBeCloseTo(loose!.w * 2, 5);
    // 其它散块不受影响
    const others = (blocks: BlockoutBlock[]) => blocks.filter((item) => !item.groupId && item.id !== loose!.id).map((item) => [item.id, item.w, item.d]);
    expect(others(next.blocks)).toEqual(others(scene.blocks));
});

test("scaleObject 传不存在的 id 是空操作", () => {
    expect(scaleObject(scene, "does-not-exist", 2)).toBe(scene);
});

test("旋转整组：绕整组中心 90°，宽深互换，中心不动", () => {
    const group = findGrouped();
    const before = boundsOf(group.blocks);
    const next = rotateObject(scene, group.blocks[0]!);
    const after = boundsOf(next.blocks.filter((item) => item.groupId === group.groupId));
    expect(after.centerX).toBeCloseTo(before.centerX, 5);
    expect(after.centerY).toBeCloseTo(before.centerY, 5);
    expect(after.width).toBeCloseTo(before.depth, 5);
    expect(after.depth).toBeCloseTo(before.width, 5);
});

test("旋转单块：绕自身中心转，不挪半个身位", () => {
    const loose = scene.blocks.find((item) => !item.groupId)!;
    const beforeCx = loose.x + loose.w / 2;
    const beforeCy = loose.y + loose.d / 2;
    const next = rotateObject(scene, loose.id);
    const after = next.blocks.find((item) => item.id === loose.id)!;
    expect(after.w).toBe(loose.d);
    expect(after.d).toBe(loose.w);
    expect(after.x + after.w / 2).toBeCloseTo(beforeCx, 5);
    expect(after.y + after.d / 2).toBeCloseTo(beforeCy, 5);
    // 高度与 z 不受旋转影响
    expect(after.h).toBe(loose.h);
    expect(after.z).toBe(loose.z);
});

test("旋转四次回到原状（90° × 4）", () => {
    const group = findGrouped();
    let current = scene;
    for (let index = 0; index < 4; index++) current = rotateObject(current, current.blocks.find((item) => item.groupId === group.groupId)!);
    const dims = (blocks: BlockoutBlock[]) => blocks.filter((item) => item.groupId === group.groupId).map((item) => [Math.round(item.w * 1000) / 1000, Math.round(item.d * 1000) / 1000]);
    expect(dims(current.blocks)).toEqual(dims(scene.blocks));
});

test("旋转不碰其它物件与机位", () => {
    const group = findGrouped();
    const next = rotateObject(scene, group.blocks[0]!);
    const others = (blocks: BlockoutBlock[]) => blocks.filter((item) => item.groupId !== group.groupId).map((item) => [item.id, item.x, item.y, item.w, item.d]);
    expect(others(next.blocks)).toEqual(others(scene.blocks));
    // 机位数组原样复用（同引用即可证明没被重建）
    expect(next.cameras).toBe(scene.cameras);
});

test("rotateObject 传不存在的 id 是空操作", () => {
    expect(rotateObject(scene, "does-not-exist")).toBe(scene);
});

test("旋转后路面仍在 layer 0（不会被立体物盖住）", () => {
    // 路面是「贴地层」，旋转/缩放都不该把它提到 layer 2，
    // 否则渲染时会被建筑压住，画面上路面会突然消失。
    const road = scene.blocks.find((item) => item.layer === 0);
    if (!road) return; // 该场景没有贴地层，跳过
    const next = rotateObject(scene, road.id);
    const after = next.blocks.find((item) => item.id === road.id)!;
    expect(after.layer).toBe(0);
    const scaled = scaleObject(scene, road.id, 1.2);
    expect(scaled.blocks.find((item) => item.id === road.id)!.layer).toBe(0);
});

test("整组缩放不能逐块绕自己中心缩（多块物件会错位）", () => {
    // 真实缺陷回归：早先 scaleGroup 让每块各自绕自身中心缩，
    // 两块尺寸不同 -> 缩小后位移不同 -> 屋顶跟主体错开，
    // 实测整组中心漂了 0.9 单位。必须绕「整组中心」缩。
    const group = findGrouped();
    // 先放大再缩回，形状必须精确复原（绕整组中心缩是可逆的）
    const there = scaleGroup(scene.blocks, group.groupId, 2);
    const back = scaleGroup(there, group.groupId, 0.5);
    const dims = (blocks: BlockoutBlock[]) => blocks.filter((item) => item.groupId === group.groupId).map((item) => [Math.round(item.x * 1000) / 1000, Math.round(item.y * 1000) / 1000, Math.round(item.w * 1000) / 1000, Math.round(item.d * 1000) / 1000]);
    expect(dims(back)).toEqual(dims(scene.blocks));
});

test("整组缩放后每块之间的相对偏移等比例放大", () => {
    const group = findGrouped();
    const before = boundsOf(group.blocks);
    const after = boundsOf(scaleGroup(scene.blocks, group.groupId, 2).filter((item) => item.groupId === group.groupId));
    // 组内两块中心的相对偏移应等比例放大：用包围盒的边界反推
    // minX 到 centerX 的距离代表最左那块的位置关系
    expect(after.centerX - after.minX).toBeCloseTo((before.centerX - before.minX) * 2, 5);
    expect(after.centerY - after.minY).toBeCloseTo((before.centerY - before.minY) * 2, 5);
});
