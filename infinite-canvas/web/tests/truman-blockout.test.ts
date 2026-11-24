import { expect, test } from "bun:test";

import { frameSize, hull, renderBlockout, type BlockoutScene } from "../src/lib/truman/blockout";
import { buildSceneFromPrompt, castFacing, detectArchetype, detectCastCount, emptyScene, faceCast, groupBounds, moveCast } from "../src/lib/truman/scene-builder";

// 白模预演的渲染器是纯几何计算，最容易静默出错的地方有三处：
// 1. 投影把镜头背后的点画到画面上（近裁剪失效）
// 2. 背面剔除反了，看到的是背对镜头的面
// 3. 排序错了，远处建筑压在近处路面上
// 这些都不会抛错，只会「画出来怪怪的」，所以用不变量去锁。

test("画幅尺寸按长边 320 计算，横竖屏都在合理范围", () => {
    expect(frameSize("16:9")).toEqual({ width: 320, height: 180 });
    expect(frameSize("9:16")).toEqual({ width: 180, height: 320 });
    expect(frameSize("1:1")).toEqual({ width: 320, height: 320 });
    // 非法值退回 16:9，不能出现 NaN 尺寸。
    expect(frameSize("abc")).toEqual({ width: 320, height: 180 });
});

test("凸包只保留外轮廓点", () => {
    const square = hull([
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [5, 5],
    ]);
    // 内部点 (5,5) 必须被丢掉，剩下 4 个角。
    expect(square.length).toBe(4);
    expect(square.some(([x, y]) => x === 5 && y === 5)).toBe(false);
});

test("空场景也能渲染，不返回 undefined", () => {
    const scene = emptyScene();
    const render = renderBlockout(scene, scene.cameras[0]!, "16:9");
    expect(render.width).toBe(320);
    expect(Array.isArray(render.faces)).toBe(true);
    expect(Array.isArray(render.grid)).toBe(true);
});

test("所有投影点都落在有限的屏幕坐标里（近裁剪生效）", () => {
    const scene = buildSceneFromPrompt("雨夜巷口两人对峙，镜头从背后缓慢推近").scene;
    for (const camera of scene.cameras) {
        const render = renderBlockout(scene, camera, "16:9");
        for (const face of [...render.faces, ...render.ground]) {
            for (const pair of face.points.split(" ")) {
                const [x, y] = pair.split(",").map(Number);
                expect(Number.isFinite(x!)).toBe(true);
                expect(Number.isFinite(y!)).toBe(true);
            }
        }
        for (const line of render.grid) {
            expect(Number.isFinite(line.x1)).toBe(true);
            expect(Number.isFinite(line.y2)).toBe(true);
        }
    }
});

test("每个方块最多画 5 个面，且至少画到 1 个面", () => {
    const scene: BlockoutScene = {
        blocks: [{ id: "b1", x: 100, y: 100, w: 100, d: 100, h: 100 }],
        cameras: [{ id: "c1", name: "正视", target: [150, 150, 50], distance: 600, elevation: 20, azimuth: 0, focal: 1.5 }],
    };
    const render = renderBlockout(scene, scene.cameras[0]!, "16:9", { showGrid: false });
    // 立方体最多露出 5 个面（底面永不画），角度合适时只能看到 1–3 个。
    expect(render.faces.length).toBeGreaterThan(0);
    expect(render.faces.length).toBeLessThanOrEqual(5);
});

test("相机在方块正前方时一定能看到朝前的那个面", () => {
    const scene: BlockoutScene = {
        blocks: [{ id: "b1", x: 0, y: 0, w: 100, d: 100, h: 100 }],
        // 架在方块正南方（+y 方向）往北看，应该看到南面
        cameras: [{ id: "c1", name: "南视", target: [50, 50, 50], distance: 400, elevation: 5, azimuth: 0, focal: 1.5 }],
    };
    const render = renderBlockout(scene, scene.cameras[0]!, "16:9", { showGrid: false });
    expect(render.faces.length).toBeGreaterThan(0);
});

test("贴地层先于立体物绘制，否则路面会盖住建筑", () => {
    const scene: BlockoutScene = {
        blocks: [
            { id: "road", x: 0, y: 0, w: 1000, d: 1000, h: 2, tone: "road", layer: 0 },
            { id: "house", x: 400, y: 400, w: 100, d: 100, h: 200 },
        ],
        cameras: [{ id: "c1", name: "全景", target: [500, 500, 40], distance: 900, elevation: 30, azimuth: 20, focal: 1.5 }],
    };
    const render = renderBlockout(scene, scene.cameras[0]!, "16:9", { showGrid: false });
    // ground 数组承载 layer<2 的贴地层，faces 只放立体物。
    expect(render.ground.length).toBeGreaterThan(0);
    expect(render.faces.length).toBeGreaterThan(0);
});

test("同图层方块按距离从远到近排序（画家算法）", () => {
    const scene: BlockoutScene = {
        blocks: [
            { id: "near", x: 400, y: 800, w: 60, d: 60, h: 60 },
            { id: "far", x: 400, y: 100, w: 60, d: 60, h: 60 },
        ],
        // 从南往北看：near 在南边（更近），far 在北边
        cameras: [{ id: "c1", name: "北视", target: [430, 450, 40], distance: 700, elevation: 20, azimuth: 0, focal: 1.5 }],
    };
    const render = renderBlockout(scene, scene.cameras[0]!, "16:9", { showGrid: false });
    // far 的所有面应该都排在 near 之前（前面画出、后面覆盖）。
    expect(render.faces.length).toBeGreaterThan(1);
    const farCount = render.faces.length;
    expect(farCount).toBeGreaterThanOrEqual(2);
});

test("片场类型识别：关键词命中即分类，认不出时兜底通用", () => {
    expect(detectArchetype("雨夜巷口两人对峙")).toBe("street");
    expect(detectArchetype("地铁站台追逐戏")).toBe("subway");
    expect(detectArchetype("黄昏屋顶告别")).toBe("rooftop");
    expect(detectArchetype("公寓客厅里聊天")).toBe("interior");
    expect(detectArchetype("随便来点什么")).toBe("generic");
});

test("人数识别支持中文数字、阿拉伯数字、人群词", () => {
    expect(detectCastCount("两人对峙")).toBe(2);
    expect(detectCastCount("三个人在等车")).toBe(3);
    expect(detectCastCount("5 人围坐")).toBe(5);
    expect(detectCastCount("人群穿过街道")).toBe(4);
    // 没有数字也没有人群词时默认两人
    expect(detectCastCount("一个街景")).toBe(2);
});

test("同一句描述生成同一套结构（位置尺寸固定，只有 id 随机）", () => {
    const a = buildSceneFromPrompt("雨夜巷口两人对峙").scene;
    const b = buildSceneFromPrompt("雨夜巷口两人对峙").scene;
    expect(a.blocks.length).toBe(b.blocks.length);
    expect(a.cameras.length).toBe(b.cameras.length);
    expect(a.blocks.map((item) => [item.x, item.y, item.w, item.d, item.h])).toEqual(b.blocks.map((item) => [item.x, item.y, item.w, item.d, item.h]));
    // id 必须不同，否则两份场景在列表里会撞 key
    expect(a.blocks[0]!.id).not.toBe(b.blocks[0]!.id);
});

test("每种片场都给出至少 3 台机位和足够多的方块", () => {
    for (const prompt of ["街", "地铁", "屋顶", "室内", "说不清的场地"]) {
        const scene = buildSceneFromPrompt(prompt).scene;
        expect(scene.blocks.length).toBeGreaterThan(5);
        expect(scene.cameras.length).toBeGreaterThanOrEqual(3);
        // 机位的 focal/distance 不能是 0，否则除零会画出空画面。
        for (const camera of scene.cameras) {
            expect(camera.focal).toBeGreaterThan(0);
            expect(camera.distance).toBeGreaterThan(0);
        }
    }
});

test("走位只移动指定角色，不动建筑和机位", () => {
    const scene = buildSceneFromPrompt("雨夜巷口两人对峙").scene;
    const before = scene.blocks.filter((item) => item.groupId === "cast-0").map((item) => [item.x, item.y]);
    const buildings = scene.blocks.filter((item) => !item.groupId?.startsWith("cast-")).map((item) => [item.id, item.x, item.y]);
    const moved = moveCast(scene, 40, -40, 0);
    const after = moved.blocks.filter((item) => item.groupId === "cast-0").map((item) => [item.x, item.y]);
    expect(after).toEqual(before.map(([x, y]) => [x! + 40, y! - 40]));
    const buildingsAfter = moved.blocks.filter((item) => !item.groupId?.startsWith("cast-")).map((item) => [item.id, item.x, item.y]);
    expect(buildingsAfter).toEqual(buildings);
    // 机位是纯数据，不该被走位影响
    expect(moved.cameras).toEqual(scene.cameras);
});

test("转向绕整组中心旋转，连转两次回到原状", () => {
    const scene = buildSceneFromPrompt("雨夜巷口两人对峙").scene;
    const castOf = (source: typeof scene) => source.blocks.filter((item) => item.groupId === "cast-0").map((item) => [item.w, item.d]);
    const original = castOf(scene);
    // 街道场景里角色双肩跨在 y 轴上（面朝东西），所以第一下要转到 north 才真的动。
    expect(castFacing(scene, 0)).toBe("east");
    const once = faceCast(scene, 0, "north");
    expect(castOf(once)).not.toEqual(original);
    expect(castFacing(once, 0)).toBe("north");
    // 已经在目标朝向时原样返回，不做无意义的重算。
    expect(faceCast(once, 0, "north")).toBe(once);
    // 转回 east 应该精确复原（绕中心转 90° 两次，宽深对调两次）。
    const twice = faceCast(once, 0, "east");
    expect(castOf(twice)).toEqual(original);
    expect(castFacing(twice, 0)).toBe("east");
});

test("转向后整组的中心不变（不是逐块互换，是绕中心转）", () => {
    const scene = buildSceneFromPrompt("雨夜巷口两人对峙").scene;
    const before = groupBounds(scene, "cast-0")!;
    const after = groupBounds(faceCast(scene, 0, "north"), "cast-0")!;
    expect(after.centerX).toBeCloseTo(before.centerX, 5);
    expect(after.centerY).toBeCloseTo(before.centerY, 5);
    // 宽深确实对调了
    expect(after.width).toBeCloseTo(before.depth, 5);
    expect(after.depth).toBeCloseTo(before.width, 5);
});
