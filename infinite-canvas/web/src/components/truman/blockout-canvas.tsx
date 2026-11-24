import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { projectPoints, renderBlockout, type BlockoutBlock, type BlockoutCamera, type BlockoutScene } from "@/lib/truman/blockout";
import { pickBlock, screenToGround, selectedBounds, translateGroup, type BlockHit } from "@/lib/truman/pick";
import { cn } from "@/lib/utils";

type DragState = {
    block: BlockoutBlock;
    /** 拖拽起点的地面坐标 */
    originX: number;
    originY: number;
    /**
     * 拖动平面的高度。取命中点的 z：点在楼顶就沿楼顶平面拖，
     * 点在底楼就沿地面拖。固定用 z=0 会让「点高处方块」的移动速度与鼠标不成比例。
     */
    planeZ: number;
    /** 拖拽开始时的场景快照；每帧都从它算位移，避免误差累积 */
    snapshot: BlockoutScene;
};

/**
 * 可交互的白模画布：点选方块、拖动改位置。
 *
 * 与 BlockoutSvg 的关系是「同一份渲染 + 一层交互」：底层仍调 renderBlockout，
 * 上层把鼠标位置换算回场景坐标。
 *
 * 坐标换算是这里最容易出错的地方，所以单独说明：
 * SVG 用 viewBox 缩放铺满容器（preserveAspectRatio="slice"），
 * 鼠标给的是 CSS 像素。必须用 getScreenCTM 的逆矩阵转到 viewBox 坐标 ——
 * 手写 width/rect.width 会在画幅比例和容器不一致时错位。
 */
export function BlockoutCanvas({
    scene,
    camera,
    aspect,
    accent,
    selectedBlockId,
    onSelectBlock,
    onMoveBlock,
    className,
    ariaLabel,
}: {
    scene: BlockoutScene;
    camera: BlockoutCamera;
    aspect: string;
    accent: string;
    selectedBlockId: string;
    onSelectBlock: (blockId: string) => void;
    /** 拖拽结束时提交新场景；拖动过程中只做本地预览，不写库。 */
    onMoveBlock: (next: BlockoutScene) => void;
    className?: string;
    ariaLabel?: string;
}) {
    const svgRef = useRef<SVGSVGElement>(null);
    const dragRef = useRef<DragState | null>(null);
    // 拖动中的即时预览场景；松手后清空，交回受控的 scene。
    const [preview, setPreview] = useState<BlockoutScene | null>(null);
    const shown = preview || scene;

    const render = useMemo(() => renderBlockout(shown, camera, aspect, { accent }), [shown, camera, aspect, accent]);

    /** 鼠标位置 → viewBox 坐标。用浏览器算的 CTM，不手写缩放。 */
    const toViewBox = useCallback((clientX: number, clientY: number) => {
        const svg = svgRef.current;
        if (!svg) return null;
        const matrix = svg.getScreenCTM();
        if (!matrix) return null;
        const point = svg.createSVGPoint();
        point.x = clientX;
        point.y = clientY;
        const local = point.matrixTransform(matrix.inverse());
        return { x: local.x, y: local.y };
    }, []);

    const endDrag = useCallback(() => {
        const drag = dragRef.current;
        dragRef.current = null;
        setPreview(null);
        // 只有真的移动过才提交，单纯点一下不应该产生一次写库。
        if (drag && preview && preview !== drag.snapshot) onMoveBlock(preview);
    }, [onMoveBlock, preview]);

    // 松手可能发生在画布外，所以监听挂在 window 上。
    useEffect(() => {
        if (!preview) return;
        window.addEventListener("pointerup", endDrag);
        window.addEventListener("pointercancel", endDrag);
        return () => {
            window.removeEventListener("pointerup", endDrag);
            window.removeEventListener("pointercancel", endDrag);
        };
    }, [preview, endDrag]);

    const handlePointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
        const point = toViewBox(event.clientX, event.clientY);
        if (!point) return;
        const hit: BlockHit | null = pickBlock(scene, camera, aspect, point.x, point.y);
        if (!hit) {
            // 点空白处取消选中。
            onSelectBlock("");
            return;
        }
        onSelectBlock(hit.block.id);
        // 沿命中点所在的水平面拖动（点在顶层就沿顶层），与鼠标位移成正比。
        const planeZ = hit.point[2];
        const ground = screenToGround(camera, aspect, point.x, point.y, planeZ);
        if (!ground) return;
        dragRef.current = { block: hit.block, originX: ground[0], originY: ground[1], planeZ, snapshot: scene };
        event.currentTarget.setPointerCapture?.(event.pointerId);
    };

    const handlePointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
        const drag = dragRef.current;
        if (!drag) return;
        const point = toViewBox(event.clientX, event.clientY);
        if (!point) return;
        const ground = screenToGround(camera, aspect, point.x, point.y, drag.planeZ);
        if (!ground) return;
        // 位移永远相对「按下时的快照」计算，不叠加上一帧结果。
        const moved = translateGroup(drag.snapshot, drag.block, ground[0] - drag.originX, ground[1] - drag.originY);
        setPreview({ ...drag.snapshot, blocks: moved.blocks });
    };

    // 选中高亮：把包围盒的 8 个角点投影后取屏幕包围盒。
    const highlight = useMemo(() => {
        const block = shown.blocks.find((item) => item.id === selectedBlockId);
        if (!block) return null;
        const bounds = selectedBounds(shown, block);
        const corners: Array<[number, number, number]> = [];
        for (const x of [bounds.minX, bounds.maxX]) for (const y of [bounds.minY, bounds.maxY]) for (const z of [bounds.minZ, bounds.maxZ]) corners.push([x, y, z]);
        const points = projectPoints(camera, aspect, corners).filter((point): point is [number, number] => Boolean(point));
        if (points.length < 2) return null;
        const xs = points.map(([x]) => x);
        const ys = points.map(([, y]) => y);
        return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    }, [shown, selectedBlockId, camera, aspect]);

    return (
        <svg
            ref={svgRef}
            viewBox={`0 0 ${render.width} ${render.height}`}
            preserveAspectRatio="xMidYMid slice"
            className={cn(preview ? "cursor-grabbing" : "cursor-crosshair", className)}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            role={ariaLabel ? "img" : undefined}
            aria-label={ariaLabel}
            data-blockout-interactive="true"
        >
            {render.grid.map((line, index) => (
                <line key={`grid-${index}`} x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} stroke="currentColor" strokeWidth={0.5} strokeOpacity={line.opacity} />
            ))}
            {render.ground.map((face, index) => (
                <polygon key={`ground-${index}`} points={face.points} fill={face.fill} stroke={face.fill} strokeWidth={0.4} strokeLinejoin="round" />
            ))}
            <g fill="#0b0d12" opacity={0.26}>
                {render.shadows.map((points, index) => (
                    <polygon key={`shadow-${index}`} points={points} />
                ))}
            </g>
            {render.fieldOfView ? <polygon points={render.fieldOfView} fill={accent} fillOpacity={0.24} /> : null}
            {render.faces.map((face, index) => (
                <g key={`face-${index}`}>
                    <polygon points={face.points} fill={face.fill} stroke={face.fill} strokeWidth={0.4} strokeLinejoin="round" />
                    {face.glass ? <path d={face.glass} fill={face.glassFill} /> : null}
                    {face.lit ? <path d={face.lit} fill="hsl(40 92% 70%)" /> : null}
                </g>
            ))}
            {highlight ? (
                <rect
                    data-selection-box="true"
                    x={highlight.x}
                    y={highlight.y}
                    width={highlight.width}
                    height={highlight.height}
                    fill="none"
                    stroke={accent}
                    strokeWidth={1.2}
                    strokeDasharray="4 3"
                    vectorEffect="non-scaling-stroke"
                />
            ) : null}
        </svg>
    );
}