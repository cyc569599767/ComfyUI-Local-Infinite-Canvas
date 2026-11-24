import { expect, test } from "bun:test";

import { frameSize, projectPoints, type BlockoutBlock, type BlockoutCamera, type BlockoutScene } from "../src/lib/truman/blockout";
import { pickBlock, pickCamera, rayToBox, rayToPlane, screenRay, screenToGround, selectedBounds, translateGroup } from "../src/lib/truman/pick";
import { buildSceneFromPrompt, addPrimitive, removeBlock, addCamera, removeCamera } from "../src/lib/truman/scene-builder";

// 拾取是编辑器的地基：点错了会拖错东西，而且不像渲染那样「看得出怪」。
// 这里用可解析的几何把手算结果固定下来：
// 1. 方块正中心的投影点，反向拾取必须命回同一个方块
// 2. 近处方块挡住远处方块时，必须命中最前面的
// 3. 分组移动只动那一组
// 4. 增删后不变量（layer 顺序、机位数下限）不被破坏

const box: BlockoutBlock = { id: "b1", x: 0, y: 0, z: 0, w: 100, d: 100, h: 100 };
const front: BlockoutCamera = { id: "c1", name: "正视", target: [50, 50, 50], distance: 600, elevation: 10, azimuth: 0, focal: 1.5 };

test("射线与盒求交：正前方命中、背后不命中", () => {
    // 从 +y 方向朝 -y 打过去
    const hit = rayToBox([50, 500, 50], [0, -1, 0], box);
    expect(hit).toBeCloseTo(400, 5);
    // 反方向打：盒子在射线背后，不该命中
    expect(rayToBox([50, 500, 50], [0, 1, 0], box)).toBeNull();
    // 侧向完全错开
    expect(rayToBox([50, 500, 50], [0, -1, 0], { ...box, x: 400 })).toBeNull();
});

test("射线平行于水平面时不会算出伪交点", () => {
    expect(rayToPlane([0, 0, 50], [1, 0, 0], 0)).toBeNull();
    // 平面在射线背后也不交
    expect(rayToPlane([0, 0, 50], [0, 0, 1], 0)).toBeNull();
    expect(rayToPlane([0, 0, 50], [0, 0, -1], 0)).toEqual([0, 0, 0]);
});

test("方块中心投影回去能命中自己", () => {
    const scene: BlockoutScene = { blocks: [box], cameras: [front] };
    const [center] = projectPoints(front, "16:9", [[50, 50, 50]]);
    expect(center).not.toBeNull();
    const hit = pickBlock(scene, front, "16:9", center![0], center![1]);
    expect(hit?.block.id).toBe("b1");
});

test("近处方块挡住远处方块时命中最前面的", () => {
    const near: BlockoutBlock = { id: "near", x: 0, y: 400, w: 100, d: 100, h: 100 };
    const far: BlockoutBlock = { id: "far", x: 0, y: 0, w: 100, d: 100, h: 100 };
    const camera: BlockoutCamera = { id: "c", name: "北视", target: [50, 200, 50], distance: 800, elevation: 8, azimuth: 0, focal: 1.5 };
    const scene: BlockoutScene = { blocks: [far, near], cameras: [camera] };
    // 两者中心在屏幕上是同一个点（都在 x=50 上），此时应命中最前面的 near
    const [point] = projectPoints(camera, "16:9", [[50, 450, 50]]);
    const hit = pickBlock(scene, camera, "16:9", point![0], point![1]);
    expect(hit?.block.id).toBe("near");
  });

test("点空白处不命中任何方块", () => {
    const scene: BlockoutScene = { blocks: [box], cameras: [front] };
    // 左上角远离方块
    expect(pickBlock(scene, front, "16:9", 1, 1)).toBeNull();
});

test("屏幕点 → 地面坐标：与相机在同一 z 平面上时落点正确", () => {
    const camera: BlockoutCamera = { id: "c", name: "顶视", target: [50, 50, 0], distance: 500, elevation: 89, azimuth: 0, focal: 1.5 };
    const ground = screenToGround(camera, "16:9", frameSize("16:9").width / 2, frameSize("16:9").height / 2);
    expect(ground).not.toBeNull();
    // 画面中心对准 target，落点应几乎等于 target 的 xy
    expect(ground![0]).toBeCloseTo(50, 0);
    expect(ground![1]).toBeCloseTo(50, 0);
});

test("拾取相机与渲染相机的参数一致（同一套 eye/lens）", () => {
    const base = pickCamera(front, "16:9");
    const { width, height } = frameSize("16:9");
    expect(base.lens).toBeCloseTo((front.focal * Math.max(width, height)) / 2, 6);
    // eye 应在 target 的方位角方向上，距离为 camera.distance
    const offset = [base.eye[0] - front.target[0], base.eye[1] - front.target[1], base.eye[2] - front.target[2]];
    expect(Math.hypot(offset[0]!, offset[1]!, offset[2]!)).toBeCloseTo(front.distance, 4);
});

test("屏幕中心射线的方向等于相机前向", () => {
    const base = pickCamera(front, "16:9");
    const { width, height } = frameSize("16:9");
    const { direction } = screenRay(base, "16:9", width / 2, height / 2);
    expect(direction[0]).toBeCloseTo(base.forward[0], 5);
    expect(direction[1]).toBeCloseTo(base.forward[1], 5);
    expect(direction[2]).toBeCloseTo(base.forward[2], 5);
});

test("分组移动只动那一组，其它方块与机位完全不变", () => {
    const cast = buildSceneFromPrompt("雨夜巷口两人对峙").scene;
    const target = (cast.blocks.find((item) => item.groupId === "cast-0") || cast.blocks[0])!;
    const others = cast.blocks.filter((item) => item.groupId !== target.groupId).map((item) => [item.id, item.x, item.y]);
    const moved = translateGroup(cast, target, 30, -20);
    const othersAfter = moved.blocks.filter((item) => item.groupId !== target.groupId).map((item) => [item.id, item.x, item.y]);
    expect(othersAfter).toEqual(others);
    expect(moved.cameras).toBe(cast.cameras);
});

test("选中包围盒覆盖整组且随移动同步", () => {
    const scene = buildSceneFromPrompt("雨夜巷口两人对峙").scene;
    const target = scene.blocks.find((item) => item.groupId === "cast-0")!;
    const before = selectedBounds(scene, target);
    // 人物是多块拼的，包围盒里的成员数必须大于 1
    expect(before.members.length).toBeGreaterThan(1);
    const moved = translateGroup(scene, target, 50, 0);
    const targetAfter = moved.blocks.find((item) => item.id === target.id)!;
    const after = selectedBounds(moved, targetAfter);
    expect(after.minX).toBeCloseTo(before.minX + 50, 5);
    expect(after.centerY).toBeCloseTo(before.centerY, 5);
});

test("添加与删除物件：数量正确、路面留在 layer 0", () => {
    const scene = buildSceneFromPrompt("街").scene;
    const before = scene.blocks.length;
    const added = addPrimitive(scene, "road", 100, 100);
    expect(added.blocks.length).toBe(before + 1);
    const road = added.blocks[added.blocks.length - 1]!;
    expect(road.layer).toBe(0);
    // 人物是六块拼的，一次加一组
    const withPerson = addPrimitive(added, "person", 300, 300);
    expect(withPerson.blocks.length).toBeGreaterThan(added.blocks.length + 1);
    // 删掉人只要给其中一块 id，就要整组消失
    const personBlock = withPerson.blocks[withPerson.blocks.length - 1]!;
    const removed = removeBlock(withPerson, personBlock.id);
    expect(removed.removed).toBeGreaterThan(1);
    expect(removed.scene.blocks.some((item) => item.groupId && item.groupId === personBlock.groupId)).toBe(false);
});

test("机位增删：能加，最后一台不能删", () => {
    const scene = buildSceneFromPrompt("街").scene;
    const added = addCamera(scene, scene.cameras[0]);
    expect(added.cameras.length).toBe(scene.cameras.length + 1);
    // 新机位必须换 id，否则列表 key 撞车
    expect(added.cameras[added.cameras.length - 1]!.id).not.toBe(scene.cameras[0]!.id);
    // 逐台删到只剩一台
    let current = added;
    for (const camera of [...added.cameras].slice(0, -1)) current = removeCamera(current, camera.id);
    expect(current.cameras.length).toBe(1);
    // 再删也不动
    expect(removeCamera(current, current.cameras[0]!.id).cameras.length).toBe(1);
});

test("删除不存在的物件是空操作", () => {
    const scene = buildSceneFromPrompt("街").scene;
    const result = removeBlock(scene, "not-a-real-id");
    expect(result.removed).toBe(0);
    expect(result.scene).toBe(scene);
});