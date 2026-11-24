import type { BlockoutBlock } from "@/lib/truman/blockout";

/**
 * 角色组的几何工具。
 *
 * 单独成模块是因为「场景构建」「走位动画」两边都要算包围盒与朝向，
 * 而 animation 不能反过来依赖 scene-builder（scene-builder 已经够重了）。
 * 这里只认方块数组，不认 BlockoutScene，两边都能直接用。
 */

export type CastFacing = "ns" | "ew";

export type GroupBounds = {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    centerX: number;
    centerY: number;
    width: number;
    depth: number;
};

/** 一组方块的包围盒。转向和走位都按整组算，逐块判断会得出互相矛盾的朝向。 */
export function groupBoundsOf(blocks: BlockoutBlock[], groupId: string): GroupBounds | null {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let found = false;
    for (const item of blocks) {
        if (item.groupId !== groupId) continue;
        found = true;
        minX = Math.min(minX, item.x);
        minY = Math.min(minY, item.y);
        maxX = Math.max(maxX, item.x + item.w);
        maxY = Math.max(maxY, item.y + item.d);
    }
    if (!found) return null;
    return { minX, minY, maxX, maxY, centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2, width: maxX - minX, depth: maxY - minY };
}

/** 组锚点：包围盒左上角。用它而不是中心，尺寸变化时画面不会抖。 */
export function groupAnchorOf(blocks: BlockoutBlock[], groupId: string): { x: number; y: number } | null {
    const bounds = groupBoundsOf(blocks, groupId);
    return bounds ? { x: bounds.minX, y: bounds.minY } : null;
}

/**
 * 角色朝向，用「肩膀跨在哪个轴」表示。
 *
 * 人物是多块拼出来的（双肩宽、身体前后窄），所以整组包围盒必然
 * 一边明显长于另一边：盒在 x 上更长 → 肩膀跨 x 轴 → 面朝南北（ns）。
 */
export function groupFacingOf(blocks: BlockoutBlock[], groupId: string): CastFacing {
    const bounds = groupBoundsOf(blocks, groupId);
    if (!bounds) return "ns";
    return bounds.width >= bounds.depth ? "ns" : "ew";
}

/**
 * 绕整组包围盒中心旋转 90°。
 *
 * 必须绕**整组中心**转，不能逐块互换宽深：逐块换会让偏离中心的部件
 * （手臂、头）留在原地，人形直接散架。这个坑上一版踩过。
 *
 * 只能转 90° 是因为渲染器只吃轴对齐盒子（AABB）。
 */
export function rotateGroup90(blocks: BlockoutBlock[], groupId: string): BlockoutBlock[] {
    const bounds = groupBoundsOf(blocks, groupId);
    if (!bounds) return blocks;
    const { centerX, centerY } = bounds;
    return blocks.map((item) => {
        if (item.groupId !== groupId) return item;
        return { ...item, x: centerX + centerY - item.y - item.d, y: centerY + (item.x - centerX), w: item.d, d: item.w };
    });
}

/** 把整组转到目标朝向；已经是目标朝向时原样返回同一引用。 */
export function faceGroup(blocks: BlockoutBlock[], groupId: string, facing: CastFacing): BlockoutBlock[] {
    if (groupFacingOf(blocks, groupId) === facing) return blocks;
    return rotateGroup90(blocks, groupId);
}

/** 整体平移一组方块。 */
export function translateGroupOf(blocks: BlockoutBlock[], groupId: string, dx: number, dy: number): BlockoutBlock[] {
    return blocks.map((item) => (item.groupId === groupId ? { ...item, x: item.x + dx, y: item.y + dy } : item));
}

/**
 * 把一个方块缩放到指定倍数，围绕给定的锚点。
 *
 * 锚点是**整组包围盒中心**（见 `scaleGroup`），不是这一块自己的中心。
 * 这点差别对单块物件看不出来，对多块物件（建筑 + 屋顶）却是错位：
 * 每块各自绕自己中心缩时，两块尺寸不同、缩放后中心位移也不同，
 * 于是屋顶会跟主体错开（实测整组中心漂了 0.9 单位）。
 *
 * z 与 h 单独处理：z 起点不动，所以缩小时物件不会陷进地里、
 * 放大时也不会往天上飘。
 */
export function scaleBlockAround(block: BlockoutBlock, factor: number, anchor: { x: number; y: number }): BlockoutBlock {
    const next = Math.max(0.1, factor);
    const centerX = block.x + block.w / 2;
    const centerY = block.y + block.d / 2;
    const w = block.w * next;
    const d = block.d * next;
    return {
        ...block,
        // 相对锚点整体缩放：中心到锚点的距离也按倍数缩放。
        x: anchor.x + (centerX - anchor.x) * next - w / 2,
        y: anchor.y + (centerY - anchor.y) * next - d / 2,
        w,
        d,
        h: block.h * next,
    };
}

/** 缩放单块（绕自身中心），散块与测试用。 */
export function scaleBlock(block: BlockoutBlock, factor: number): BlockoutBlock {
    return scaleBlockAround(block, factor, { x: block.x + block.w / 2, y: block.y + block.d / 2 });
}

/**
 * 缩放一组方块：绕**整组**包围盒中心等比缩放。
 *
 * 组内每块都按同一倍数缩、并且相对整组中心按比例移动，
 * 所以整组形状不变、中心不动 —— 这才是「把这个物件整体放大」。
 */
export function scaleGroup(blocks: BlockoutBlock[], groupId: string, factor: number): BlockoutBlock[] {
    const bounds = groupBoundsOf(blocks, groupId);
    if (!bounds) return blocks;
    const anchor = { x: bounds.centerX, y: bounds.centerY };
    return blocks.map((item) => (item.groupId === groupId ? scaleBlockAround(item, factor, anchor) : item));
}

/**
 * 反推一个方块当前的缩放倍数。
 *
 * 白模里没有「原始尺寸」可参照（用户可能加过、缩过、又拖过），
 * 所以缩放用「相对当前尺寸的增量」而不是绝对值：界面上的滑块给的是
 * 本次倍数，这里只是为了显示「现在大约多大」给个参考值。
 */
export function groupScaleOf(blocks: BlockoutBlock[], groupId: string, baseSize: { w: number; d: number; h: number }): number {
    const members = blocks.filter((item) => item.groupId === groupId);
    if (!members.length) return 1;
    // 用最大那块当代表：多块物件（建筑 + 屋顶）里小块比例不一致，最大值最稳。
    const largest = members.reduce((best, item) => (item.w * item.d * item.h > best.w * best.d * best.h ? item : best), members[0]!);
    const ratios = [largest.w / baseSize.w, largest.d / baseSize.d, largest.h / baseSize.h].filter((value) => Number.isFinite(value) && value > 0);
    if (!ratios.length) return 1;
    return ratios.reduce((sum, value) => sum + value, 0) / ratios.length;
}
