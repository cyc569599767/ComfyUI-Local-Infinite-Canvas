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
