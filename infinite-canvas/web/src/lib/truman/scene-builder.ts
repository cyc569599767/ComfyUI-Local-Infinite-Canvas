import { nanoid } from "nanoid";

import type { BlockoutBlock, BlockoutCamera, BlockoutScene } from "@/lib/truman/blockout";
import { faceGroup, groupAnchorOf, groupBoundsOf, groupFacingOf, rotateGroup90, scaleBlock, scaleGroup, translateGroupOf } from "@/lib/truman/cast-geometry";

/**
 * 「一句话搭白模」的场景生成器。
 *
 * Toonflow 的原版是把描述交给内置 Agent，由 Agent 调插件的 node 函数去摆方块。
 * 本项目没有那个插件运行时，改成一套**确定性的关键词解析**：从描述里认出
 * 街巷 / 地铁 / 屋顶 / 室内这几类片场，直接生成对应的方块布局和一组机位。
 *
 * 为什么不用大模型：白模预演的价值在于「立刻能看、立刻能调」，
 * 每次生成等 20 秒、结果还不稳定，反而比固定模板难用。关键词命中不到时
 * 退化成通用街区，用户再手动拖。
 */

type Archetype = "street" | "subway" | "rooftop" | "interior" | "generic";

const ARCHETYPE_WORDS: Array<{ archetype: Archetype; words: string[] }> = [
    { archetype: "subway", words: ["地铁", "站台", "地铁站", "subway", "platform", "站厅", "闸机"] },
    { archetype: "rooftop", words: ["屋顶", "天台", "露台", "rooftop", "楼顶", "天台戏"] },
    { archetype: "interior", words: ["室内", "房间", "公寓", "办公室", "客厅", "卧室", "interior", "room", "会议室"] },
    { archetype: "street", words: ["街", "巷", "路", "道", "street", "alley", "马路", "巷口", "大道", "广场"] },
];

/** 从描述里判定片场类型：先命中的优先，都没命中就用通用街区。 */
export function detectArchetype(prompt: string): Archetype {
    const text = prompt.toLowerCase();
    for (const entry of ARCHETYPE_WORDS) {
        if (entry.words.some((word) => text.includes(word))) return entry.archetype;
    }
    return "generic";
}

const CHINESE_NUMBERS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 从描述里读人数，用于决定摆几个小人。默认两人对峙。 */
export function detectCastCount(prompt: string): number {
    // 「三个人」「5 人」「两位」都要认：数字和「人」之间允许夹一个量词。
    const chinese = prompt.match(/([一二两三四五六七八九])\s*[个位名]?人/)?.[1];
    if (chinese) return CHINESE_NUMBERS[chinese] ?? 2;
    const digits = prompt.match(/(\d+)\s*[个位名]?\s*人/)?.[1];
    if (digits) return Math.max(1, Math.min(6, Number(digits)));
    if (/追逐|群|人群/.test(prompt)) return 4;
    return 2;
}

const block = (input: Omit<BlockoutBlock, "id">): BlockoutBlock => ({ id: nanoid(), ...input });

/**
 * 一个站立的人：双腿、躯干、双臂、头，六个方块。shoulders 决定朝向。
 *
 * 每个部件都标了 part/side，行走动画据此摆动腿和手臂 —— 没有这个标记
 * 就只能整体平移，看起来像在滑行。
 */
function person(x: number, y: number, z: number, shoulders: "x" | "y", groupId: string, label: string, tone?: BlockoutBlock["tone"]): BlockoutBlock[] {
    const parts: Array<{
        u: number;
        v: number;
        lift: number;
        across: number;
        depth: number;
        tall: number;
        part: BlockoutBlock["part"];
        side?: "left" | "right";
    }> = [
        { u: -3, v: -1.3, lift: 0, across: 2.6, depth: 2.6, tall: 9, part: "leg", side: "left" },
        { u: 0.4, v: -1.3, lift: 0, across: 2.6, depth: 2.6, tall: 9, part: "leg", side: "right" },
        { u: -3.2, v: -1.8, lift: 9, across: 6.4, depth: 3.6, tall: 7.5, part: "torso" },
        { u: -5.2, v: -1, lift: 9.6, across: 1.8, depth: 2, tall: 7, part: "arm", side: "left" },
        { u: 3.4, v: -1, lift: 9.6, across: 1.8, depth: 2, tall: 7, part: "arm", side: "right" },
        { u: -1.8, v: -1.8, lift: 16.8, across: 3.6, depth: 3.6, tall: 3.6, part: "head" },
    ];
    return parts.map(({ u, v, lift, across, depth, tall, part, side }) =>
        block(
            shoulders === "x"
                ? { x: x + u, y: y + v, z: z + lift, w: across, d: depth, h: tall, tone, groupId, label, part, side }
                : { x: x + v, y: y + u, z: z + lift, w: depth, d: across, h: tall, tone, groupId, label, part, side },
        ),
    );
}

function streetLamp(x: number, y: number, groupId: string): BlockoutBlock[] {
    return [
        block({ x: x - 1.2, y: y - 1.2, z: 4, w: 2.4, d: 2.4, h: 62, tone: "rail", groupId, label: "路灯" }),
        block({ x: x - 1, y: y - 1, z: 64, w: 2, d: 18, h: 2, tone: "rail", groupId, label: "路灯" }),
        block({ x: x - 3, y: y + 12, z: 60, w: 6, d: 7, h: 4, tone: "lamp", groupId, label: "路灯" }),
    ];
}

function tree(x: number, y: number, groupId: string): BlockoutBlock[] {
    return [
        block({ x: x - 1.5, y: y - 1.5, z: 4, w: 3, d: 3, h: 16, groupId, label: "树" }),
        block({ x: x - 10, y: y - 10, z: 18, w: 20, d: 20, h: 14, groupId, label: "树" }),
        block({ x: x - 6, y: y - 6, z: 32, w: 12, d: 12, h: 9, groupId, label: "树" }),
    ];
}

function car(x: number, y: number, groupId: string): BlockoutBlock[] {
    return [
        block({ x, y, z: 2, w: 46, d: 19, h: 9, groupId, label: "车" }),
        block({ x: x + 10, y: y + 1, z: 11, w: 24, d: 17, h: 7, tone: "glass", groupId, label: "车" }),
    ];
}

/** 摄影机组：轨道、车、立柱、机身、镜头。rig 为 true 的机位会画出来。 */
function cameraRig(x: number, y: number): BlockoutBlock[] {
    return [
        block({ x: x - 65, y, w: 130, d: 1.6, h: 1.2, tone: "rail", layer: 1, label: "轨道" }),
        block({ x: x - 65, y: y + 9, w: 130, d: 1.6, h: 1.2, tone: "rail", layer: 1, label: "轨道" }),
        block({ x: x - 7, y: y + 1, z: 1.2, w: 14, d: 10, h: 3, tone: "rail", label: "摄影机" }),
        block({ x: x - 1, y: y + 5, z: 4.2, w: 2, d: 2, h: 12, tone: "rail", label: "摄影机" }),
        block({ x: x - 6, y, z: 16, w: 12, d: 8, h: 7, tone: "accent", label: "摄影机" }),
        block({ x: x - 2, y: y - 6, z: 17, w: 4, d: 6, h: 5, tone: "accent", label: "摄影机" }),
    ];
}

function cast(x: number, y: number, count: number, facing: "x" | "y"): BlockoutBlock[] {
    const blocks: BlockoutBlock[] = [];
    for (let index = 0; index < count; index++) {
        // 一字排开略带错位，避免完全重叠。
        const offsetX = index * 34;
        const offsetY = index % 2 === 0 ? 0 : 12;
        blocks.push(...person(x + offsetX, y + offsetY, 2.4, facing, `cast-${index}`, `角色 ${index + 1}`, index === 0 ? "accent" : "clay"));
    }
    return blocks;
}

/** 街道片场：一条主路 + 两侧建筑 + 路灯树车 + 角色 + 摄影机组。 */
function streetScene(cast$: number): BlockoutScene {
    const blocks: BlockoutBlock[] = [
        block({ x: 100, y: 760, w: 1040, d: 120, h: 2, tone: "road", layer: 0, label: "路面" }),
        block({ x: 100, y: 700, w: 1040, d: 60, h: 4, layer: 1, label: "路沿" }),
        block({ x: 100, y: 880, w: 1040, d: 50, h: 4, layer: 1, label: "路沿" }),
        // 道路中线
        ...Array.from({ length: 6 }, (_, index) => block({ x: 612, y: 765 + index * 19, z: 2, w: 64, d: 9, h: 0.4, tone: "paint", layer: 1, label: "中线" })),
        // 两侧车道虚线
        ...Array.from({ length: 16 }, (_, index) => 116 + index * 64)
            .filter((x) => x < 572 || x > 690)
            .map((x) => block({ x, y: 818, z: 2, w: 32, d: 3, h: 0.3, tone: "paint", layer: 1, label: "车道线" })),
        block({ x: 250, y: 520, w: 160, d: 170, h: 180, windows: true, label: "建筑 A" }),
        block({ x: 270, y: 540, z: 180, w: 120, d: 120, h: 30, label: "建筑 A" }),
        block({ x: 440, y: 600, w: 230, d: 90, h: 90, windows: true, label: "建筑 B" }),
        block({ x: 452, y: 690, z: 34, w: 206, d: 14, h: 2, label: "雨棚" }),
        block({ x: 700, y: 560, w: 90, d: 110, h: 240, windows: true, label: "建筑 C" }),
        block({ x: 820, y: 590, w: 170, d: 100, h: 70, windows: true, label: "建筑 D" }),
        block({ x: 160, y: 950, w: 300, d: 10, h: 14, label: "围栏" }),
        ...streetLamp(540, 744, "lamp-a"),
        ...streetLamp(900, 744, "lamp-b"),
        ...tree(420, 728, "tree-a"),
        ...tree(1010, 728, "tree-b"),
        ...car(830, 774, "car-a"),
        ...car(300, 846, "car-b"),
        ...cameraRig(620, 1000),
        ...cast(620, 812, cast$, "y"),
    ];
    const cameras: BlockoutCamera[] = [
        { id: nanoid(), name: "全景 WIDE", target: [620, 790, 40], distance: 1000, elevation: 28, azimuth: 30, focal: 1.5, rig: true },
        { id: nanoid(), name: "顶视 TOP", target: [640, 820, 0], distance: 640, elevation: 84, azimuth: 0, focal: 1.4, rig: true },
        { id: nanoid(), name: "中景 MEDIUM", target: [650, 818, 10], distance: 200, elevation: 12, azimuth: 30, focal: 1.5 },
        { id: nanoid(), name: "近景 CLOSE", target: [636, 812, 15], distance: 56, elevation: 6, azimuth: -35, focal: 1.7 },
        { id: nanoid(), name: "仰拍 LOW", target: [700, 640, 110], distance: 330, elevation: -18, azimuth: 20, focal: 1.4 },
        { id: nanoid(), name: "跟拍 TRACK", target: [650, 820, 10], distance: 260, elevation: 8, azimuth: 90, focal: 1.5 },
        { id: nanoid(), name: "越肩 OVER", target: [631, 813, 14], distance: 85, elevation: 8, azimuth: 60, focal: 1.5 },
    ];
    return { blocks, cameras };
}

/** 地铁站台：长站台 + 轨道槽 + 立柱 + 候车的人 + 顶棚。 */
function subwayScene(cast$: number): BlockoutScene {
    const blocks: BlockoutBlock[] = [
        block({ x: 80, y: 620, w: 1040, d: 120, h: 2, tone: "road", layer: 0, label: "站台" }),
        block({ x: 80, y: 740, w: 1040, d: 90, h: 1, tone: "rail", layer: 0, label: "轨道槽" }),
        block({ x: 80, y: 600, w: 1040, d: 8, h: 6, tone: "paint", layer: 1, label: "安全线" }),
        // 立柱：每 160 单位一根
        ...Array.from({ length: 6 }, (_, index) =>
            block({ x: 130 + index * 170, y: 690, w: 12, d: 12, h: 110, tone: "clay", label: "立柱" }),
        ),
        // 顶棚
        block({ x: 80, y: 600, z: 110, w: 1040, d: 230, h: 6, label: "顶棚" }),
        // 广告灯箱
        block({ x: 300, y: 596, z: 40, w: 120, d: 6, h: 60, tone: "lamp", label: "灯箱" }),
        block({ x: 640, y: 596, z: 40, w: 120, d: 6, h: 60, tone: "lamp", label: "灯箱" }),
        // 闸机
        ...Array.from({ length: 4 }, (_, index) => block({ x: 900, y: 630 + index * 26, w: 30, d: 14, h: 32, tone: "rail", label: "闸机" })),
        ...cameraRig(560, 880),
        ...cast(400, 700, cast$, "x"),
    ];
    const cameras: BlockoutCamera[] = [
        { id: nanoid(), name: "站台全景", target: [560, 680, 30], distance: 820, elevation: 22, azimuth: 15, focal: 1.5, rig: true },
        { id: nanoid(), name: "顶视俯拍", target: [560, 690, 0], distance: 700, elevation: 82, azimuth: 0, focal: 1.4, rig: true },
        { id: nanoid(), name: "跟拍移动", target: [480, 690, 12], distance: 210, elevation: 6, azimuth: 88, focal: 1.6 },
        { id: nanoid(), name: "近景过肩", target: [420, 700, 14], distance: 70, elevation: 5, azimuth: 40, focal: 1.8 },
        { id: nanoid(), name: "纵深长焦", target: [700, 680, 30], distance: 620, elevation: 10, azimuth: 175, focal: 2.2 },
    ];
    return { blocks, cameras };
}

/** 屋顶告别：楼顶平面 + 女儿墙 + 设备 + 远景楼群。 */
function rooftopScene(cast$: number): BlockoutScene {
    const blocks: BlockoutBlock[] = [
        block({ x: 200, y: 520, w: 700, d: 460, h: 4, tone: "road", layer: 0, label: "屋面" }),
        block({ x: 200, y: 520, w: 700, d: 14, h: 34, label: "女儿墙" }),
        block({ x: 200, y: 966, w: 700, d: 14, h: 34, label: "女儿墙" }),
        block({ x: 200, y: 520, w: 14, d: 460, h: 34, label: "女儿墙" }),
        block({ x: 886, y: 520, w: 14, d: 460, h: 34, label: "女儿墙" }),
        // 屋顶设备
        block({ x: 700, y: 600, w: 130, d: 110, h: 60, windows: true, label: "设备房" }),
        block({ x: 300, y: 860, w: 90, d: 70, h: 28, label: "水箱" }),
        block({ x: 470, y: 900, w: 60, d: 40, h: 16, tone: "rail", label: "空调外机" }),
        // 远景楼群（在屋面之外，用来看天际线）
        block({ x: 40, y: 300, w: 180, d: 200, h: 420, windows: true, label: "远景楼" }),
        block({ x: 980, y: 260, w: 200, d: 220, h: 500, windows: true, label: "远景楼" }),
        block({ x: 360, y: 120, w: 240, d: 160, h: 340, windows: true, label: "远景楼" }),
        ...cameraRig(560, 900),
        ...cast(520, 760, cast$, "x"),
    ];
    const cameras: BlockoutCamera[] = [
        { id: nanoid(), name: "屋顶全景", target: [550, 750, 20], distance: 900, elevation: 24, azimuth: 10, focal: 1.5, rig: true },
        { id: nanoid(), name: "环绕机位", target: [540, 760, 30], distance: 300, elevation: 10, azimuth: 120, focal: 1.6 },
        { id: nanoid(), name: "双人近景", target: [520, 760, 14], distance: 90, elevation: 6, azimuth: 200, focal: 1.8 },
        { id: nanoid(), name: "天际线反打", target: [540, 600, 60], distance: 640, elevation: 8, azimuth: 340, focal: 2.0 },
        { id: nanoid(), name: "顶视", target: [550, 750, 0], distance: 780, elevation: 86, azimuth: 0, focal: 1.4, rig: true },
    ];
    return { blocks, cameras };
}

/** 室内：房间地面 + 四面墙（两面留空给机器）+ 家具 + 角色。 */
function interiorScene(cast$: number): BlockoutScene {
    const blocks: BlockoutBlock[] = [
        block({ x: 240, y: 480, w: 640, d: 420, h: 3, tone: "road", layer: 0, label: "地面" }),
        block({ x: 240, y: 480, w: 640, d: 12, h: 130, label: "墙 北" }),
        block({ x: 240, y: 480, w: 12, d: 420, h: 130, label: "墙 西" }),
        // 窗户：嵌在北墙上的亮色块
        block({ x: 480, y: 484, z: 50, w: 160, d: 6, h: 60, tone: "lamp", label: "窗" }),
        // 家具
        block({ x: 700, y: 700, w: 150, d: 80, h: 34, label: "沙发" }),
        block({ x: 700, y: 700, z: 34, w: 150, d: 24, h: 26, label: "沙发靠背" }),
        block({ x: 380, y: 760, w: 110, d: 70, h: 32, windows: false, label: "桌子" }),
        block({ x: 760, y: 520, w: 90, d: 40, h: 90, tone: "rail", label: "柜子" }),
        ...cameraRig(560, 980),
        ...cast(520, 700, cast$, "x"),
    ];
    const cameras: BlockoutCamera[] = [
        { id: nanoid(), name: "室内全景", target: [560, 700, 40], distance: 620, elevation: 26, azimuth: 5, focal: 1.6, rig: true },
        { id: nanoid(), name: "正打", target: [560, 700, 30], distance: 420, elevation: 8, azimuth: 0, focal: 1.8 },
        { id: nanoid(), name: "斜侧 45°", target: [560, 700, 30], distance: 460, elevation: 14, azimuth: 45, focal: 1.7 },
        { id: nanoid(), name: "顶视布局", target: [560, 690, 0], distance: 560, elevation: 84, azimuth: 0, focal: 1.4, rig: true },
        { id: nanoid(), name: "特写", target: [520, 700, 16], distance: 110, elevation: 4, azimuth: 20, focal: 1.9 },
    ];
    return { blocks, cameras };
}

/** 通用：开阔场地 + 几组体块 + 角色，描述里认不出片场类型时用它兜底。 */
function genericScene(cast$: number): BlockoutScene {
    const blocks: BlockoutBlock[] = [
        block({ x: 120, y: 520, w: 800, d: 400, h: 3, tone: "road", layer: 0, label: "场地" }),
        block({ x: 180, y: 560, w: 160, d: 130, h: 120, windows: true, label: "体块 A" }),
        block({ x: 700, y: 560, w: 180, d: 160, h: 80, windows: true, label: "体块 B" }),
        block({ x: 420, y: 830, w: 220, d: 70, h: 24, label: "平台" }),
        ...tree(980, 620, "tree-a"),
        ...streetLamp(200, 880, "lamp-a"),
        ...cameraRig(520, 980),
        ...cast(460, 730, cast$, "x"),
    ];
    const cameras: BlockoutCamera[] = [
        { id: nanoid(), name: "全景", target: [520, 720, 30], distance: 760, elevation: 26, azimuth: 20, focal: 1.5, rig: true },
        { id: nanoid(), name: "顶视", target: [520, 720, 0], distance: 620, elevation: 84, azimuth: 0, focal: 1.4, rig: true },
        { id: nanoid(), name: "中景", target: [500, 730, 14], distance: 180, elevation: 10, azimuth: 35, focal: 1.6 },
        { id: nanoid(), name: "近景", target: [470, 730, 16], distance: 70, elevation: 5, azimuth: -30, focal: 1.8 },
    ];
    return { blocks, cameras };
}

const BUILDERS: Record<Archetype, (cast$: number) => BlockoutScene> = {
    street: streetScene,
    subway: subwayScene,
    rooftop: rooftopScene,
    interior: interiorScene,
    generic: genericScene,
};

/**
 * 按描述生成一个白模场景。
 *
 * 同一句描述永远得到同一套布局结构（方块 id 随机，但位置/尺寸/机位固定），
 * 用户改坏了可以直接重新生成回初始状态。
 */
export function buildSceneFromPrompt(prompt: string): { scene: BlockoutScene; archetype: Archetype } {
    const archetype = detectArchetype(prompt);
    const cast$ = detectCastCount(prompt);
    return { scene: BUILDERS[archetype](cast$), archetype };
}

/** 空场景：用户想自己从零摆。 */
export function emptyScene(): BlockoutScene {
    return {
        blocks: [block({ x: 200, y: 500, w: 720, d: 400, h: 3, tone: "road", layer: 0, label: "场地" })],
        cameras: [{ id: nanoid(), name: "机位 1", target: [560, 700, 20], distance: 700, elevation: 24, azimuth: 15, focal: 1.5, rig: true }],
    };
}

/** 可手动添加的方块类型：尺寸和色调都已定好，用户只填位置。 */
export type BlockoutPrimitive = "building" | "wall" | "box" | "person" | "car" | "tree" | "lamp" | "road";

export const PRIMITIVES: BlockoutPrimitive[] = ["building", "wall", "box", "road", "person", "car", "tree", "lamp"];

/**
 * 在指定位置放一个预设方块。
 *
 * 人物/车/树/路灯是多块拼成的，共享一个新的 groupId，
 * 这样点其中一块就能整体选中和拖动，不会把人拆成碎片。
 */
export function addPrimitive(scene: BlockoutScene, primitive: BlockoutPrimitive, x: number, y: number): BlockoutScene {
    const groupId = nanoid();
    const added: BlockoutBlock[] = (() => {
        switch (primitive) {
            case "building":
                return [
                    block({ x, y, w: 160, d: 140, h: 200, windows: true, label: "建筑" }),
                    block({ x: x + 20, y: y + 20, z: 200, w: 120, d: 100, h: 26, label: "建筑" }),
                ];
            case "wall":
                return [block({ x, y, w: 240, d: 14, h: 110, label: "墙" })];
            case "box":
                return [block({ x, y, w: 90, d: 90, h: 70, label: "体块" })];
            case "road":
                // 路面必须落在 layer 0，否则会被刚加进去的立体物盖住。
                return [block({ x, y, w: 620, d: 120, h: 2, tone: "road", layer: 0, label: "路面" })];
            case "person":
                return person(x, y, 2.4, "x", groupId, "角色", "accent");
            case "car":
                return car(x, y, groupId);
            case "tree":
                return tree(x, y, groupId);
            case "lamp":
                return streetLamp(x, y, groupId);
        }
    })();
    return { ...scene, blocks: [...scene.blocks, ...added] };
}

/**
 * 删除一个方块（连同它的整组）。
 *
 * 返回实际删掉的块数：多块组的人物一次会删 6 块，调用方需要这个数来提示用户。
 */
export function removeBlock(scene: BlockoutScene, blockId: string): { scene: BlockoutScene; removed: number } {
    const target = scene.blocks.find((item) => item.id === blockId);
    if (!target) return { scene, removed: 0 };
    const blocks = target.groupId ? scene.blocks.filter((item) => item.groupId !== target.groupId) : scene.blocks.filter((item) => item.id !== blockId);
    return { scene: { ...scene, blocks }, removed: scene.blocks.length - blocks.length };
}

/** 追加一台机位：参数复制当前选中那台，避免新机位对着空气。 */
export function addCamera(scene: BlockoutScene, from?: BlockoutCamera): BlockoutScene {
    const base = from || scene.cameras[0];
    const camera: BlockoutCamera = base
        ? { ...base, id: nanoid(), name: `机位 ${scene.cameras.length + 1}`, rig: false }
        : { id: nanoid(), name: "机位 1", target: [0, 0, 20], distance: 600, elevation: 20, azimuth: 0, focal: 1.5, rig: true };
    return { ...scene, cameras: [...scene.cameras, camera] };
}

/** 删掉一台机位；最后一台不能删（没有机位就没法渲染）。 */
export function removeCamera(scene: BlockoutScene, cameraId: string): BlockoutScene {
    if (scene.cameras.length <= 1) return scene;
    return { ...scene, cameras: scene.cameras.filter((item) => item.id !== cameraId) };
}

/**
 * 缩放一个物件（按 groupId 整组缩放；没有 groupId 的散块按 id）。
 *
 * 用**增量倍数**而不是绝对尺寸：白模里没有「原始尺寸」可参照 ——
 * 用户可能已经缩过两次，再给一个「缩放 1.0 倍」的绝对滑块会让人困惑
 * 到底相对什么。界面上的按钮给 +10% / -10%，累积出来的就是当前大小。
 *
 * 以底面中心为锚点（见 cast-geometry 的 scaleBlock）：从上往下缩时
 * 建筑不会往上飘，从下往上缩时也不会陷进地里。
 */
export function scaleObject(scene: BlockoutScene, target: BlockoutBlock | string, factor: number): BlockoutScene {
    const ref = typeof target === "string" ? scene.blocks.find((item) => item.id === target) : target;
    if (!ref) return scene;
    const { groupId } = ref;
    // 有组就整组绕「整组中心」缩放（不是逐块绕自己中心，见 scaleGroup 注释）；
    // 没组就只缩这一块，锚点用它的自身中心。
    if (groupId) return { ...scene, blocks: scaleGroup(scene.blocks, groupId, factor) };
    return { ...scene, blocks: scene.blocks.map((item) => (item.id === ref.id ? scaleBlock(item, factor) : item)) };
}

/**
 * 旋转一个物件 90°（按 groupId 整组旋转）。
 *
 * 只能 90° 是因为渲染器只吃轴对齐盒子（AABB）：任意角度得换成
 * three.js 那条路，镜头条 7 个缩略图会变成 7 个 WebGL 上下文。
 * 90° 已经覆盖白模里绝大多数需求（让墙换个方向、让车横过来）。
 *
 * 与「人物转向」共用同一份绕中心旋转——差别只在调用点：
 * 人物转向要考虑「朝向」这个概念，物件不需要。
 */
export function rotateObject(scene: BlockoutScene, target: BlockoutBlock | string): BlockoutScene {
    const ref = typeof target === "string" ? scene.blocks.find((item) => item.id === target) : target;
    if (!ref) return scene;
    const { groupId } = ref;
    if (groupId) {
        const next = rotateGroup90(scene.blocks, groupId);
        return next === scene.blocks ? scene : { ...scene, blocks: next };
    }
    // 单块（墙、体块、路面）：绕自身中心转 90°，宽深互换。
    const centerX = ref.x + ref.w / 2;
    const centerY = ref.y + ref.d / 2;
    return {
        ...scene,
        blocks: scene.blocks.map((item) => {
            if (item.id !== ref.id) return item;
            const w = item.d;
            const d = item.w;
            // 保持中心不动，避免「转一下就挪了半个身位」。
            return { ...item, x: centerX - w / 2, y: centerY - d / 2, w, d };
        }),
    };
}

/** 人物走位：把角色整体平移一段（用于「角色从 A 走到 B」）。
 * 只动 cast-N 组，避免把建筑一起搬走。 */
export function moveCast(scene: BlockoutScene, dx: number, dy: number, castIndex = 0) {
    return moveCastGroup(scene, `cast-${castIndex}`, dx, dy);
}

/** 按 groupId 平移角色组：新加的角色用 nanoid 当 groupId，就没有 cast-N 下标可用。 */
export function moveCastGroup(scene: BlockoutScene, groupId: string, dx: number, dy: number) {
    return { ...scene, blocks: translateGroupOf(scene.blocks, groupId, dx, dy) };
}

/** 一组方块的包围盒。实际算法在 cast-geometry，行走动画也要用同一份。 */
export function groupBounds(scene: BlockoutScene, groupId: string) {
    return groupBoundsOf(scene.blocks, groupId);
}

/**
 * 角色当前朝向。
 *
 * 人物是多块拼出来的（双肩跨宽、身体前后窄），所以整组的包围盒必然是
 * 一边明显长于另一边：东西向站 → 盒子在 x 上更长，即面朝南北。
 */
export function castFacing(scene: BlockoutScene, castIndex = 0): "north" | "east" {
    return groupFacingOf(scene.blocks, `cast-${castIndex}`) === "ns" ? "north" : "east";
}

/**
 * 把角色转到指定朝向（幂等：已经在目标朝向时原样返回）。
 *
 * 用绕整组中心的 90° 旋转，而不是逐块互换宽深 —— 后者会把偏离中心的
 * 部件（手臂、头）留在原地，人形会散架。
 */
export function faceCast(scene: BlockoutScene, castIndex: number, facing: "north" | "south" | "east" | "west") {
    return faceCastGroup(scene, `cast-${castIndex}`, facing);
}

/**
 * 按 groupId 转向：新加的角色用 nanoid 当 groupId，没有 cast-N 下标。
 *
 * 只区分「南北向」与「东西向」两种：渲染器只吃轴对齐盒子，
 * 转 180° 在 AABB 上看不出来，细分没有意义。
 */
export function faceCastGroup(scene: BlockoutScene, groupId: string, facing: "north" | "south" | "east" | "west" = "north") {
    const wantsNorthSouth = facing === "north" || facing === "south";
    const next = faceGroup(scene.blocks, groupId, wantsNorthSouth ? "ns" : "ew");
    return next === scene.blocks ? scene : { ...scene, blocks: next };
}
