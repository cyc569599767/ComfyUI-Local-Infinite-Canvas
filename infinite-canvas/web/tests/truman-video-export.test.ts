import { expect, test } from "bun:test";

import { parsePolygon } from "../src/lib/truman/canvas-frame";
import { renderBlockout, type BlockoutScene } from "../src/lib/truman/blockout";
import { buildSceneFromPrompt } from "../src/lib/truman/scene-builder";

// Canvas 导出最容易静默错的地方：点串解析。
// 解析错了不会抛异常，只会画出歪掉的图形（或者在控制台刷 NaN 警告）。
// 视频导出走的是同一份解析，所以这里把边界情形全部锁住。

test("标准点串解析成扁平坐标", () => {
    expect(parsePolygon("0,0 10,0 10,10")).toEqual([0, 0, 10, 0, 10, 10]);
    // 负数与小数
    expect(parsePolygon("-1.5,-2.25 3.5,4")).toEqual([-1.5, -2.25, 3.5, 4]);
});

test("多余空白不影响解析（渲染器输出的点串可能带换行与缩进）", () => {
    expect(parsePolygon("  0,0   10,0\n  10,10  ")).toEqual([0, 0, 10, 0, 10, 10]);
    // 制表符
    expect(parsePolygon("0,0\t5,5")).toEqual([0, 0, 5, 5]);
});

test("非法片段被跳过而不是产生 NaN", () => {
    // NaN 会让 canvas 静默丢弃整条路径 —— 与其画出空白，不如跳过坏点。
    expect(parsePolygon("0,0 bad 10,10")).toEqual([0, 0, 10, 10]);
    expect(parsePolygon("0,0 10")).toEqual([0, 0]);
    expect(parsePolygon("a,b c,d")).toEqual([]);
    expect(parsePolygon("")).toEqual([]);
});

test("解析结果永远是偶数长度（画路径时不会读到越界坐标）", () => {
    for (const raw of ["1,1 2,2 3,3", "1,1 2", "1,1 2,2 3", "   ", "1,1, 2,2"]) {
        expect(parsePolygon(raw).length % 2).toBe(0);
    }
});

test("真实场景渲染出的每个多边形都能被解析出来", () => {
    const scene: BlockoutScene = buildSceneFromPrompt("雨夜巷口两人对峙").scene;
    const camera = scene.cameras[0]!;
    const render = renderBlockout(scene, camera, "16:9");
    // 场景非空时一定画出了面
    expect(render.faces.length).toBeGreaterThan(0);
    for (const face of render.faces) {
        const flat = parsePolygon(face.points);
        // 一个面至少三个点（六个数字）
        expect(flat.length).toBeGreaterThanOrEqual(6);
        expect(flat.length % 2).toBe(0);
        // 全部是有限数：出现 NaN 说明投影出了除零
        expect(flat.every((value) => Number.isFinite(value))).toBe(true);
    }
    // 地面与阴影同理
    for (const ground of render.ground) expect(parsePolygon(ground.points).length % 2).toBe(0);
    for (const shadow of render.shadows) expect(parsePolygon(shadow).length % 2).toBe(0);
});
