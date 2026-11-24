import { useMemo } from "react";

import { renderBlockout, type BlockoutCamera, type BlockoutRender, type BlockoutScene } from "@/lib/truman/blockout";

/**
 * 白模场景的 SVG 渲染器。
 *
 * 渲染全部在 `renderBlockout` 里完成（纯函数），这里只把结果摊成 SVG 元素。
 * 之所以不在组件里算：镜头缩略图要同时渲染 7 个机位，把几何计算放进
 * React 渲染期会让每次 hover 都重算整条管线。
 */
export function BlockoutSvg({
    scene,
    camera,
    aspect,
    accent,
    showGrid = true,
    className,
    style,
    ariaLabel,
}: {
    scene: BlockoutScene;
    camera: BlockoutCamera;
    aspect: string;
    accent?: string;
    showGrid?: boolean;
    className?: string;
    style?: React.CSSProperties;
    ariaLabel?: string;
}) {
    const render: BlockoutRender = useMemo(() => renderBlockout(scene, camera, aspect, { accent, showGrid }), [scene, camera, aspect, accent, showGrid]);

    return (
        <svg
            viewBox={`0 0 ${render.width} ${render.height}`}
            preserveAspectRatio="xMidYMid slice"
            className={className}
            style={style}
            role={ariaLabel ? "img" : undefined}
            aria-label={ariaLabel}
            aria-hidden={ariaLabel ? undefined : true}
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
            {render.fieldOfView ? <polygon points={render.fieldOfView} fill={accent || "#6366f1"} fillOpacity={0.24} /> : null}
            {render.faces.map((face, index) => (
                <g key={`face-${index}`}>
                    <polygon points={face.points} fill={face.fill} stroke={face.fill} strokeWidth={0.4} strokeLinejoin="round" />
                    {face.glass ? <path d={face.glass} fill={face.glassFill} /> : null}
                    {face.lit ? <path d={face.lit} fill="hsl(40 92% 70%)" /> : null}
                </g>
            ))}
        </svg>
    );
}