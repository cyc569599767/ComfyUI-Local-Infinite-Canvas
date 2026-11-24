/**
 * 白模预演（TrumanMap）的渲染引擎。
 *
 * 移植自 Toonflow 的 stageScene.vue：一套极简的软件渲染管线 —— 透视投影、
 * 背面剔除、按法线打光、近视锥面裁剪、按占地距离排序做画家算法。
 * 输出的是纯数据（多边形点串 + 填充色），React 只负责画出来，
 * 因此同一份结果可以同时给镜头缩略图、大预览和导出 PNG 使用。
 *
 * 约束：只适用于互不穿插的**轴对齐方块**。场景变复杂或需要真 3D 时，
 * 应该换成 three.js（本项目已有 stage3d 节点走那条路）。
 *
 * 坐标：x 向东、y 向南、z 向上；1 单位约 0.1 米，人物约 18 高，一层楼 30 高。
 */

export type Vec3 = [number, number, number];
export type BlockTone = "clay" | "road" | "paint" | "glass" | "rail" | "lamp" | "accent";
/**
 * 绘制层：0/1 贴地（路面、地标线），2 是立体物。
 * 贴地层强制先画且互不排序，避免路面被地面网格或后面的建筑压住。
 */
export type BlockLayer = 0 | 1 | 2;

/**
 * 身体部件标记：行走动画靠它摆动腿和手臂。
 *
 * 只有人物方块带这个字段；建筑、车、树的部件没有可动关节，
 * 给了标记反而会让 poseCast 去摆一栋楼。
 */
export type BlockPart = "leg" | "arm" | "torso" | "head";

export type BlockoutBlock = {
    id: string;
    /** 同 groupId 的方块作为一个可整体编辑的对象（人物、车、树由多块拼成）。 */
    groupId?: string;
    label?: string;
    /** 人物身体部件；有它才会被行走动画驱动。 */
    part?: BlockPart;
    /** 同一部件的左右侧：腿/手臂按左右反相摆动。 */
    side?: "left" | "right";
    x: number;
    y: number;
    z?: number;
    w: number;
    d: number;
    h: number;
    tone?: BlockTone;
    layer?: BlockLayer;
    /** 立面画窗格（约 6% 亮灯），只对建筑有意义。 */
    windows?: boolean;
};

export type BlockoutCamera = {
    id: string;
    name: string;
    target: Vec3;
    distance: number;
    elevation: number;
    azimuth: number;
    focal: number;
    /** 画面上显示摄影机组（轨道/立柱/镜头锥）。 */
    rig?: boolean;
};

export type BlockoutScene = { blocks: BlockoutBlock[]; cameras: BlockoutCamera[] };

export type RenderedPolygon = { points: string; fill: string };
export type RenderedFace = RenderedPolygon & { glass?: string; glassFill?: string; lit?: string };

export type BlockoutRender = {
    width: number;
    height: number;
    grid: Array<{ x1: number; y1: number; x2: number; y2: number; opacity: number }>;
    ground: RenderedPolygon[];
    shadows: string[];
    fieldOfView: string;
    faces: RenderedFace[];
};

/** 画幅 → 渲染尺寸。长边固定 320，短边按比例算，保证不同画幅观感一致。 */
export function frameSize(aspect: string) {
    const [rawW, rawH] = aspect.split(":").map(Number);
    const ratio = rawW && rawH ? rawW / rawH : 16 / 9;
    const long = 320;
    return ratio >= 1 ? { width: long, height: Math.round(long / ratio) } : { width: Math.round(long * ratio), height: long };
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (v: Vec3): Vec3 => {
    const length = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / length, v[1] / length, v[2] / length];
};

/** 单调链凸包：阴影是把脚印沿光线拉长后的多边形，需要先求凸包再投影。 */
export function hull(points: Array<[number, number]>): Array<[number, number]> {
    const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const turn = (o: [number, number], a: [number, number], b: [number, number]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const chain = (list: Array<[number, number]>) =>
        list.reduce<Array<[number, number]>>((result, point) => {
            while (result.length >= 2 && turn(result[result.length - 2]!, result[result.length - 1]!, point) <= 0) result.pop();
            result.push(point);
            return result;
        }, []);
    const lower = chain(sorted);
    const upper = chain([...sorted].reverse());
    return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

const LIGHT = normalize([-0.5, 0.3, 0.86]);

/** 色调表。accent 用 CSS 变量取主题色，其余是固定的冷灰白模配色。 */
function toneOf(accent: string) {
    return (tone: BlockTone, shade: number) => {
        switch (tone) {
            case "road":
                return `hsl(220 6% ${Math.round(26 + 34 * shade)}%)`;
            case "paint":
                return `hsl(0 0% ${Math.round(62 + 36 * shade)}%)`;
            case "glass":
                return `hsl(214 18% ${Math.round(16 + 26 * shade)}%)`;
            case "rail":
                return `hsl(220 6% ${Math.round(20 + 30 * shade)}%)`;
            case "lamp":
                return "hsl(44 100% 84%)";
            case "accent":
                return `color-mix(in srgb, ${accent} ${Math.round(40 + 60 * shade)}%, #000)`;
            default:
                return `hsl(220 8% ${Math.round(30 + 64 * shade)}%)`;
        }
    };
}

/** 场地的圆形网格：以所有方块的包围盒中心为圆心，半径略大于场景。 */
function groundGrid(blocks: BlockoutBlock[]) {
    if (!blocks.length) return { center: [0, 0] as [number, number], radius: 400 };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const block of blocks) {
        minX = Math.min(minX, block.x);
        minY = Math.min(minY, block.y);
        maxX = Math.max(maxX, block.x + block.w);
        maxY = Math.max(maxY, block.y + block.d);
    }
    return {
        center: [(minX + maxX) / 2, (minY + maxY) / 2] as [number, number],
        radius: Math.max(240, Math.hypot(maxX - minX, maxY - minY) / 2 + 120),
    };
}

export type RenderOptions = {
    /** 主题强调色，用于摄影机组、镜头锥和主角色。 */
    accent?: string;
    /** 是否画地面网格（导出成片时可以关掉）。 */
    showGrid?: boolean;
};

/**
 * 把一组世界坐标点投影到画面坐标（viewBox 单位）。
 *
 * 渲染器内部的投影是闭包，但编辑器需要单独投影「选中框的 8 个角点」，
 * 所以把这段抽出来复用 —— 两道公式不可能再各写一份然后慢慢漂移。
 * 镜头背后的点会被丢弃（返回 null），调用方需自己过滤。
 */
export function projectPoints(camera: BlockoutCamera, aspect: string, points: Vec3[]): Array<[number, number] | null> {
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
    const lens = (camera.focal * Math.max(width, height)) / 2;
    return points.map((point) => {
        const offset = sub(point, eye);
        const z = dot(offset, forward);
        if (z < 1) return null;
        return [width / 2 + (lens * dot(offset, right)) / z, height / 2 - (lens * dot(offset, up)) / z];
    });
}

export function renderBlockout(scene: BlockoutScene, camera: BlockoutCamera, aspect: string, options: RenderOptions = {}): BlockoutRender {
    const { width, height } = frameSize(aspect);
    const accent = options.accent || "#6366f1";
    const tone = toneOf(accent);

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
    // 焦距按长边算：换画幅时垂直构图基本不变，只改变取景范围。
    const lens = (camera.focal * Math.max(width, height)) / 2;
    const toView = (point: Vec3): Vec3 => {
        const offset = sub(point, eye);
        return [dot(offset, right), dot(offset, up), dot(offset, forward)];
    };
    const toScreen = ([x, y, z]: Vec3) => `${(width / 2 + (lens * x) / z).toFixed(1)},${(height / 2 - (lens * y) / z).toFixed(1)}`;
    const projectVecs = (points: Vec3[]) => {
        const view = points.map(toView);
        const clipped: Vec3[] = [];
        // 近裁剪：跨过 z=1 的边在交点处切断，避免投影翻到镜头背后。
        view.forEach((current, index) => {
            const previous = view[(index + view.length - 1) % view.length]!;
            if ((current[2] >= 1) !== (previous[2] >= 1)) {
                const t = (1 - previous[2]) / (current[2] - previous[2]);
                clipped.push([previous[0] + (current[0] - previous[0]) * t, previous[1] + (current[1] - previous[1]) * t, 1]);
            }
            if (current[2] >= 1) clipped.push(current);
        });
        return clipped.length >= 3 ? clipped.map(toScreen) : [];
    };

    const { center, radius } = groundGrid(scene.blocks);
    const grid: BlockoutRender["grid"] = [];
    if (options.showGrid !== false) {
        for (let offset = -radius; offset <= radius; offset += 40) {
            const half = Math.sqrt(Math.max(0, radius * radius - offset * offset));
            const lines: Array<[Vec3, Vec3]> = [
                [
                    [center[0] + offset, center[1] - half, 0],
                    [center[0] + offset, center[1] + half, 0],
                ],
                [
                    [center[0] - half, center[1] + offset, 0],
                    [center[0] + half, center[1] + offset, 0],
                ],
            ];
            for (const [from, to] of lines) {
                let start = toView(from);
                let end = toView(to);
                if (start[2] < 1 && end[2] < 1) continue;
                if (start[2] < 1) {
                    const t = (end[2] - 1) / (end[2] - start[2]);
                    start = [end[0] + (start[0] - end[0]) * t, end[1] + (start[1] - end[1]) * t, 1];
                }
                if (end[2] < 1) {
                    const t = (start[2] - 1) / (start[2] - end[2]);
                    end = [start[0] + (end[0] - start[0]) * t, start[1] + (end[1] - start[1]) * t, 1];
                }
                const [x1, y1] = toScreen(start).split(",").map(Number);
                const [x2, y2] = toScreen(end).split(",").map(Number);
                grid.push({ x1: x1!, y1: y1!, x2: x2!, y2: y2!, opacity: 0.22 * (1 - Math.abs(offset) / radius) });
            }
        }
    }

    const reach = (block: BlockoutBlock) => Math.hypot(block.x + block.w / 2 - eye[0], block.y + block.d / 2 - eye[1]);
    const ordered = scene.blocks
        .map((block, index) => ({ block, index }))
        .sort((left, right) => {
            const layer = (left.block.layer ?? 2) - (right.block.layer ?? 2);
            // 贴地层（路面/标线）保持录入顺序，否则标线会被路面盖掉。
            if (layer || (left.block.layer ?? 2) < 2) return layer || left.index - right.index;
            return reach(right.block) - reach(left.block) || (left.block.z ?? 0) - (right.block.z ?? 0);
        });

    const ground: RenderedPolygon[] = [];
    const faces: RenderedFace[] = [];
    for (const { block, index: blockIndex } of ordered) {
        const x0 = block.x;
        const x1 = block.x + block.w;
        const y0 = block.y;
        const y1 = block.y + block.d;
        const z0 = block.z ?? 0;
        const z1 = z0 + block.h;
        // 不画底面：从上方永远看不到，从下方看也没有信息量。
        const sides: Array<{ normal: Vec3; corners: Vec3[] }> = [
            {
                normal: [0, 0, 1],
                corners: [
                    [x0, y0, z1],
                    [x1, y0, z1],
                    [x1, y1, z1],
                    [x0, y1, z1],
                ],
            },
            {
                normal: [0, 1, 0],
                corners: [
                    [x0, y1, z0],
                    [x1, y1, z0],
                    [x1, y1, z1],
                    [x0, y1, z1],
                ],
            },
            {
                normal: [0, -1, 0],
                corners: [
                    [x1, y0, z0],
                    [x0, y0, z0],
                    [x0, y0, z1],
                    [x1, y0, z1],
                ],
            },
            {
                normal: [1, 0, 0],
                corners: [
                    [x1, y1, z0],
                    [x1, y0, z0],
                    [x1, y0, z1],
                    [x1, y1, z1],
                ],
            },
            {
                normal: [-1, 0, 0],
                corners: [
                    [x0, y0, z0],
                    [x0, y1, z0],
                    [x0, y1, z1],
                    [x0, y0, z1],
                ],
            },
        ];
        for (const side of sides) {
            // 背面剔除：法线朝外，看到的是朝向镜头的那几面。
            if (dot(side.normal, sub(eye, side.corners[0]!)) <= 0) continue;
            const projected = projectVecs(side.corners);
            if (!projected.length) continue;
            const shade = 0.3 + 0.7 * Math.max(0, dot(side.normal, LIGHT));
            const fill = tone(block.tone ?? "clay", shade);
            const face: RenderedFace = { points: projected.join(" "), fill };
            if (block.windows && !side.normal[2]) {
                // 立面窗格：每层一排，用方块下标做伪随机，保证同一场景每次渲染一致。
                const origin = side.corners[0]!;
                const along = sub(side.corners[1]!, origin);
                const length = Math.hypot(along[0], along[1], along[2]);
                const direction = normalize(along);
                const columns = Math.floor((length - 8) / 22);
                const start = (length - (columns * 22 - 12)) / 2;
                const glass: string[] = [];
                const lit: string[] = [];
                let row = 0;
                for (let bottom = z0 + 9; bottom + 12 <= z1 - 5; bottom += 30, row++) {
                    for (let column = 0; column < columns; column++) {
                        const left = start + column * 22;
                        const corner = (u: number, z: number): Vec3 => [
                            origin[0] + direction[0] * u + side.normal[0] * 0.3,
                            origin[1] + direction[1] * u + side.normal[1] * 0.3,
                            z,
                        ];
                        const pane = projectVecs([corner(left, bottom), corner(left + 10, bottom), corner(left + 10, bottom + 12), corner(left, bottom + 12)]);
                        if (!pane.length) continue;
                        ((row * 7 + column * 13 + blockIndex * 5) % 17 === 0 ? lit : glass).push(`M${pane.join("L")}Z`);
                    }
                }
                if (glass.length) {
                    face.glass = glass.join("");
                    face.glassFill = tone("glass", shade);
                }
                if (lit.length) face.lit = lit.join("");
            }
            ((block.layer ?? 2) < 2 ? ground : faces).push(face);
        }
    }

    // 阴影：把脚印沿光线方向拉伸成立体柱子，投影回地面后求凸包。
    const shadowStep = [-LIGHT[0] / LIGHT[2], -LIGHT[1] / LIGHT[2]];
    const shadows = ordered
        .filter(({ block }) => (block.layer ?? 2) === 2 && block.h >= 2)
        .map(({ block }) => {
            const z0 = block.z ?? 0;
            const footprint: Array<[number, number]> = [
                [block.x, block.y],
                [block.x + block.w, block.y],
                [block.x + block.w, block.y + block.d],
                [block.x, block.y + block.d],
            ];
            const cast = [z0, z0 + block.h].flatMap((z) => footprint.map(([x, y]): [number, number] => [x + shadowStep[0]! * z, y + shadowStep[1]! * z]));
            return projectVecs(hull(cast).map(([x, y]): Vec3 => [x, y, 0.2])).join(" ");
        })
        .filter(Boolean);

    // 镜头锥：从机位向 target 两侧张开，示意这台机器看多大范围。
    const fieldOfView = camera.rig
        ? projectVecs([
              [camera.target[0], camera.target[1], camera.target[2]],
              [camera.target[0] - 80, camera.target[1] + 90, camera.target[2]],
              [camera.target[0] + 80, camera.target[1] + 90, camera.target[2]],
          ]).join(" ")
        : "";

    return { width, height, grid, ground, shadows, fieldOfView, faces };
}
