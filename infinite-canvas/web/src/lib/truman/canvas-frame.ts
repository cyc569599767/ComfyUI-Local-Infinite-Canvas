import type { BlockoutRender } from "@/lib/truman/blockout";

/**
 * 把 `renderBlockout` 的结果画到 Canvas 2D 上。
 *
 * 为什么不用「SVG 序列化 → Blob → Image → drawImage」那条路：
 * 导出视频要按 24fps 逐帧画，每次解码一张 SVG 要几毫秒到几十毫秒，
 * 录制就跟不上真实时间，视频会掉帧或时长不对。
 * 而渲染结果本来就是多边形点串，直接走 ctx.lineTo 是微秒级的事。
 *
 * 因此这里是「同一份几何、第二种画法」：几何只有 renderBlockout 一份，
 * 颜色与图层顺序必须和 BlockoutSvg 保持一致，否则导出的视频和画面对不上。
 */

/** SVG 点串（"x,y x,y …"）→ 扁平坐标数组；非法片段直接跳过而不是抛错。 */
export function parsePolygon(points: string): number[] {
    const result: number[] = [];
    for (const pair of points.trim().split(/\s+/)) {
        const [rawX, rawY] = pair.split(",");
        const x = Number(rawX);
        const y = Number(rawY);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        result.push(x, y);
    }
    return result;
}

function tracePolygon(context: CanvasRenderingContext2D, points: string) {
    const flat = parsePolygon(points);
    if (flat.length < 6) return false;
    context.beginPath();
    context.moveTo(flat[0]!, flat[1]!);
    for (let index = 2; index < flat.length; index += 2) context.lineTo(flat[index]!, flat[index + 1]!);
    context.closePath();
    return true;
}

export type FrameStyle = {
    /** 底色；白模导出不带透明通道。 */
    background: string;
    accent: string;
    /** 地面网格的颜色 —— SVG 里用的是 currentColor，Canvas 里必须给具体值。 */
    gridColor: string;
};

/** 画一帧。调用方负责设置 canvas 尺寸与变换（见 drawFrameToCanvas）。 */
export function drawBlockoutFrame(context: CanvasRenderingContext2D, render: BlockoutRender, style: FrameStyle) {
    context.fillStyle = style.background;
    context.fillRect(0, 0, render.width, render.height);

    context.strokeStyle = style.gridColor;
    context.lineWidth = 0.5;
    for (const line of render.grid) {
        context.globalAlpha = line.opacity;
        context.beginPath();
        context.moveTo(line.x1, line.y1);
        context.lineTo(line.x2, line.y2);
        context.stroke();
    }
    context.globalAlpha = 1;

    for (const face of render.ground) {
        if (!tracePolygon(context, face.points)) continue;
        context.fillStyle = face.fill;
        context.fill();
    }

    // 阴影整组半透明，与 BlockoutSvg 里的 <g opacity=".26"> 等价。
    context.globalAlpha = 0.26;
    context.fillStyle = "#0b0d12";
    for (const points of render.shadows) {
        if (tracePolygon(context, points)) context.fill();
    }
    context.globalAlpha = 1;

    if (render.fieldOfView) {
        context.globalAlpha = 0.24;
        context.fillStyle = style.accent;
        if (tracePolygon(context, render.fieldOfView)) context.fill();
        context.globalAlpha = 1;
    }

    context.lineWidth = 0.4;
    for (const face of render.faces) {
        if (!tracePolygon(context, face.points)) continue;
        context.fillStyle = face.fill;
        context.strokeStyle = face.fill;
        context.fill();
        context.stroke();
        // 窗格与亮灯是 SVG path，Canvas 用 Path2D 吃同一份 d 字符串。
        if (face.glass) {
            context.fillStyle = face.glassFill ?? "#8ea2b8";
            context.fill(new Path2D(face.glass));
        }
        if (face.lit) {
            context.fillStyle = "hsl(40 92% 70%)";
            context.fill(new Path2D(face.lit));
        }
    }
}

/**
 * 建一张按 viewBox 比例放大的画布并画一帧。
 *
 * 用 setTransform 而不是手乘倍数：渲染结果的坐标体系是 viewBox 单位，
 * 变换交给 canvas 之后，笔画宽度、Path2D 路径都不用手工缩放。
 */
export function drawFrameToCanvas(canvas: HTMLCanvasElement, render: BlockoutRender, style: FrameStyle, scale: number) {
    const width = Math.round(render.width * scale);
    const height = Math.round(render.height * scale);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    drawBlockoutFrame(context, render, style);
    context.setTransform(1, 0, 0, 1, 0, 0);
    return context;
}
