/**
 * 白模编辑器的拾取数学：屏幕坐标 ↔ 场景坐标。
 *
 * 渲染是「世界 → 屏幕」的正向投影（blockout.ts），编辑需要反向：
 * 1. 点选：屏幕点反投影成射线，与方块 AABB 求交，取最近命中；
 * 2. 拖拽：屏幕点反投影到 z=0 平面，把交点当地面坐标用。
 *
 * 与渲染共用同一套相机参数（eye/right/up/forward/lens），
 * 因此 SDK 里任何相机改动都不需要在这里同步第二份公式。
 */

import { frameSize, type BlockoutBlock, type BlockoutCamera, type Vec3 } from "@/lib/truman/blockout";

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (v: Vec3): Vec3 => {
    const length = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / length, v[1] / length, v[2] / length];
};

export type PickCamera = {
    eye: Vec3;
    right: Vec3;
    up: Vec3;
    forward: Vec3;
    lens: number;
};

/** 由机位参数算出拾取用的相机基（与 renderBlockout 里的 eye/right/up/forward 完全一致）。 */
export function pickCamera(camera: BlockoutCamera, aspect: string): PickCamera {
    const { width, height } = frameSize(aspect);
    const pitch = (camera.elevation * Math.PI) / 180;
    const yaw = (camera.azimuth * Math.PI) / 180;
    const eye: Vec3 = [
        camera.target[0] + Math.sin(yaw) * Math.cos(pitch) * camera.distance,
        camera.target[1] + Math.cos(yaw) * Math.cos(pitch) * camera.distance,
        camera.target[2] + Math.sin(pitch) * camera.distance,
    ];
    const forward = normalize(sub(camera.target, eye));
    const right = normalize(cross([0, 0, 1], forward));
    const up = cross(forward, right);
    return { eye, right, up, forward, lens: (camera.focal * Math.max(width, height)) / 2 };
}

/**
 * 屏幕点 → 世界射线。
 *
 * 屏幕单位是 SVG viewBox 坐标（0..width / 0..height），不是 CSS 像素：
 * 调用方要先按 SVG 的实际缩放把鼠标位置换算进来。
 */
export function screenRay(camera: PickCamera, aspect: string, screenX: number, screenY: number): { origin: Vec3; direction: Vec3 } {
    const { width, height } = frameSize(aspect);
    // 视图空间里 x 向右、y 向上、z 向前；屏幕 y 向下，所以要取负。
    const vx = (screenX - width / 2) / camera.lens;
    const vy = -(screenY - height / 2) / camera.lens;
    const ray: Vec3 = [
        camera.right[0] * vx + camera.up[0] * vy + camera.forward[0],
        camera.right[1] * vx + camera.up[1] * vy + camera.forward[1],
        camera.right[2] * vx + camera.up[2] * vy + camera.forward[2],
    ];
    return { origin: camera.eye, direction: normalize(ray) };
}

/**
 * 射线与 z = planeZ 的水平面求交。
 *
 * 返回 null 表示射线平行于该平面或交点在镜头背后 —— 这两种情况都
 * 不应该产生拖动位移（否则一拖就跳到几万单位外）。
 */
export function rayToPlane(origin: Vec3, direction: Vec3, planeZ = 0): Vec3 | null {
    if (Math.abs(direction[2]) < 1e-6) return null;
    const t = (planeZ - origin[2]) / direction[2];
    if (t <= 0) return null;
    return [origin[0] + direction[0] * t, origin[1] + direction[1] * t, planeZ];
}

/**
 * 射线与轴对齐盒求交（slab 法），返回最近正向命中的 t，未命中返回 null。
 *
 * 用盒子求交而不是「投影后做多边形包含判断」，是因为前者与画家算法无关：
 * 即使某个方块被别的方块挡住，点在它露出的那部分上也应该选中它，
 * 而点在它的投影轮廓内、实际被前面的方块遮挡时不该选中。
 */
export function rayToBox(origin: Vec3, direction: Vec3, block: BlockoutBlock): number | null {
    const min: Vec3 = [block.x, block.y, block.z ?? 0];
    const max: Vec3 = [block.x + block.w, block.y + block.d, (block.z ?? 0) + block.h];
    let near = -Infinity;
    let far = Infinity;
    for (let axis = 0; axis < 3; axis++) {
        const d = direction[axis]!;
        const o = origin[axis]!;
        if (Math.abs(d) < 1e-9) {
            // 射线平行于这一对平面：起点必须在 slab 内，否则永不相交。
            if (o < min[axis]! || o > max[axis]!) return null;
            continue;
        }
        const t1 = (min[axis]! - o) / d;
        const t2 = (max[axis]! - o) / d;
        near = Math.max(near, Math.min(t1, t2));
        far = Math.min(far, Math.max(t1, t2));
        if (near > far) return null;
    }
    if (far < 0) return null;
    return near >= 0 ? near : far;
}

/** 命中的方块：同组的方块会一起被选中，所以返回 groupId 供调用方展开。 */
export type BlockHit = { block: BlockoutBlock; distance: number; /** 命中点的世界坐标 */ point: Vec3 };

/**
 * 点在哪个方块上。返回最近的命中（不是最先绘制的）。
 *
 * 地面层（layer 0/1）也要能选中：用户可能想改路面或标线，
 * 但它们贴着地面，穿过的射线往往先命中建筑 —— 所以按真实距离排。
 *
 * 同时返回命中点的世界坐标：拖拽要用它的 z 作为拖动平面 ——
 * 点在楼顶（z=90）却按地面（z=0）算位移，会让方块移动速度与鼠标不成比例。
 */
export function pickBlock(scene: { blocks: BlockoutBlock[] }, camera: BlockoutCamera, aspect: string, screenX: number, screenY: number): BlockHit | null {
    const base = pickCamera(camera, aspect);
    const { origin, direction } = screenRay(base, aspect, screenX, screenY);
    let best: BlockHit | null = null;
    for (const block of scene.blocks) {
        const distance = rayToBox(origin, direction, block);
        if (distance === null) continue;
        if (!best || distance < best.distance) {
            best = { block, distance, point: [origin[0] + direction[0] * distance, origin[1] + direction[1] * distance, origin[2] + direction[2] * distance] };
        }
    }
    return best;
}

/**
 * 当前机位下，屏幕点对应的地面坐标。
 *
 * 拖拽用它算位移：起点与当前点都投到 z=0 再相减，
 * 这样即使相机是斜视，鼠标在地面上的移动也和方块移动 1:1 对应。
 */
export function screenToGround(camera: BlockoutCamera, aspect: string, screenX: number, screenY: number, planeZ = 0): Vec3 | null {
    const base = pickCamera(camera, aspect);
    const { origin, direction } = screenRay(base, aspect, screenX, screenY);
    return rayToPlane(origin, direction, planeZ);
}

/**
 * 一个方块组（人物、车、树由多块拼成）的包围盒。
 *
 * 选中高亮和拖拽都按整组算：只移动被点中的那一块会把人拆成碎片。
 */
export function selectedBounds(scene: { blocks: BlockoutBlock[] }, block: BlockoutBlock) {
    const members = block.groupId ? scene.blocks.filter((item) => item.groupId === block.groupId) : [block];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = 0;
    for (const item of members) {
        minX = Math.min(minX, item.x);
        minY = Math.min(minY, item.y);
        maxX = Math.max(maxX, item.x + item.w);
        maxY = Math.max(maxY, item.y + item.d);
        maxZ = Math.max(maxZ, (item.z ?? 0) + item.h);
    }
    return { minX, minY, maxX, maxY, minZ: 0, maxZ, centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2, width: maxX - minX, depth: maxY - minY, members };
}

/** 把一组方块整体平移。 */
export function translateGroup(scene: { blocks: BlockoutBlock[] }, block: BlockoutBlock, dx: number, dy: number) {
    const groupId = block.groupId;
    return {
        ...scene,
        blocks: scene.blocks.map((item) => {
            const hit = groupId ? item.groupId === groupId : item.id === block.id;
            return hit ? { ...item, x: item.x + dx, y: item.y + dy } : item;
        }),
    };
}