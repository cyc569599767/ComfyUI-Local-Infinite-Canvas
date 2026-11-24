import { expect, test } from "bun:test";

import { parsePolygon } from "../src/lib/truman/canvas-frame";
import { EXPORT_FPS, frameCount, outputSize } from "../src/lib/truman/video-export";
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

// ── 输出尺寸与帧数 ──
// 这两个值决定成片能不能被 H.264 编码器接受、时长对不对。
// 都是纯算术，但错了会静默产出一个「打不开的文件」或「时长不对的片子」。

test("输出尺寸永远是偶数（H.264 的 4:2:0 要求）", () => {
    // 各种画幅 × 各种缩放：奇数宽高会让编码器直接拒绝配置，
    // 报的还是个跟尺寸无关的错误（incompatible configuration），非常难查。
    for (const aspect of ["16:9", "9:16", "2.39:1", "1.85:1", "4:3", "1:1"]) {
        for (const scale of [1, 1.5, 2, 2.5, 3, 4]) {
            const { width, height } = outputSize(aspect, scale);
            expect(width % 2).toBe(0);
            expect(height % 2).toBe(0);
        }
    }
});

test("输出尺寸按长边缩放，横竖画幅都成立", () => {
    // 16:9 长边是宽
    const wide = outputSize("16:9", 3);
    expect(wide.width).toBe(960);
    expect(wide.height).toBe(540);
    // 9:16 长边是高
    const tall = outputSize("9:16", 3);
    expect(tall.height).toBe(960);
    expect(tall.width).toBe(540);
});

test("输出尺寸有最小值，不会被缩放到 0 或负数", () => {
    // 极窄画幅 × 极小缩放：不能返回 0（canvas 尺寸为 0 时 encode 会抛错）
    const tiny = outputSize("100:1", 0.1);
    expect(tiny.width).toBeGreaterThanOrEqual(2);
    expect(tiny.height).toBeGreaterThanOrEqual(2);
});

test("画幅字符串异常时退回 16:9 而不是产生 NaN 尺寸", () => {
    for (const bad of ["", "auto", "abc", "16"]) {
        const size = outputSize(bad, 3);
        expect(Number.isFinite(size.width)).toBe(true);
        expect(Number.isFinite(size.height)).toBe(true);
        expect(size.width).toBe(960);
        expect(size.height).toBe(540);
    }
});

test("帧数 = 时长 × 帧率，向最近帧取整", () => {
    // 5 秒 30fps = 150 帧
    expect(frameCount(5)).toBe(150);
    expect(frameCount(3)).toBe(90);
    // 1/30 秒 = 1 帧
    expect(frameCount(1 / 30)).toBe(1);
    // 少于半帧也要给 1 帧，否则「导出 0 帧」是个空文件
    expect(frameCount(0)).toBe(1);
    expect(frameCount(0.01)).toBe(1);
    // 4.99 秒 ≈ 149.7 → 150
    expect(frameCount(4.99)).toBe(150);
});

test("帧数与帧率自洽：时长误差不超过半帧", () => {
    for (const duration of [1, 2.5, 3, 5, 7.3, 10]) {
        const frames = frameCount(duration);
        const actual = frames / EXPORT_FPS;
        // 成片时长 = 帧数 ÷ 帧率，与目标时长的差必须小于一个帧长
        expect(Math.abs(actual - duration)).toBeLessThanOrEqual(0.5 / EXPORT_FPS + 1e-9);
    }
});
