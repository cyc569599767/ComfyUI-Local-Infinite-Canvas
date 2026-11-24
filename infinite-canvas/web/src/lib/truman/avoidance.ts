import type { CastSample } from "@/lib/truman/animation";
import type { BlockoutBlock } from "@/lib/truman/blockout";
import { groupBoundsOf } from "@/lib/truman/cast-geometry";

/**
 * 角色之间的互相避让。
 *
 * 背景：关键帧只描述「谁在什么时刻想去哪」。两个角色各自走到同一点时，
 * 渲染出来就是两个方块人叠在一起穿模 —— 白模里几乎没法看，
 * 分不清是谁在动、谁被挡住。
 *
 * 做法是**只在快要碰上时才介入**：把两者沿中心连线推开，刚好不叠为止。
 * 绝大多数走位（各走各的、相距几十单位）完全不受影响，位置精确等于关键帧；
 * 只有交错而过那几帧出现偏移。
 *
 * 为什么不做路径规划（提前绕弧线）：白模是排戏草稿，用户关心的是
 * 「这个时间点谁在哪」。预测性绕行会让画面位置与关键帧对不上，更难对戏。
 * 宁可「人到点位上，被挤开一点」。
 */

/** 角色的占地半径。 */
export type CastBody = { radius: number };

/**
 * 单帧最多推开多少（场景单位）。
 * 角色本身约 3.6 宽，推开半个身位就足够错开，超过这个量就是在把人甩走。
 */
const MAX_PUSH = 6;

/**
 * 松弛迭代轮数。三个人挤在一起时，单独分开 A-B 可能又把 B 推进 C 里；
 * 每轮重新检查所有对即可收敛。正常走位第 1 轮就 break，多给的轮数没有代价。
 */
const RELAX_ROUNDS = 4;

/** 刚好贴边仍算重叠（浮点误差会让「贴边」判定飘），多推一点点。 */
const SKIN = 0.01;

/**
 * 侧让的缓入距离（场景单位）。
 *
 * 让「刚进入避让范围」时的推力从 0 连续长起来，而不是一贴边就满量。
 * 这是消除瞬移的最后一环：推力随相对位置连续变化，位移才连续。
 */
const APPROACH = 6;

/** 平滑过渡（smoothstep），端点精确为 0 / 1，两端导数为 0。 */
function smoothstep(ratio: number) {
    const clamped = Math.max(0, Math.min(1, ratio));
    return clamped * clamped * (3 - 2 * clamped);
}

/**
 * 从场景里取每个角色的占地半径。
 *
 * **不用 AABB 的尺寸，这是本实现里最关键的一处。** 人的包围盒是
 * 3.6 宽 × 10.4 深，那个深度不是身体厚度，而是腿和手臂摆动的最大范围。
 * 拿它当避让尺寸会出两个问题：
 * 1. 隔着 10 单位就开始互相推，正常并排走路都会莫名偏移；
 * 2. 更要命的是推力不连续：两人沿 x 交错时 y 只差几单位（几乎同一条线），
 *    但半深之和是 10.4，于是要求推开 6 单位；而邻近一帧这个值可能只有 2，
 *    24fps 下就是每帧横跳 3.3 单位（正常步幅的 4 倍）—— 看着像抽搐。
 *
 * 半径取「宽度的一半再放大到 2.6」而不是刚好 1.8：1.8 时两人只是相切，
 * 在透视投影下看起来仍像叠在一起（截图核对过）。2.6 让两个方块人之间
 * 留有约一个身宽的可见缝隙，读起来才是「错开了」。
 * 宽深互换时宽度不变，所以朝向不影响判定。
 */
export function castBodies(blocks: BlockoutBlock[], groupIds: string[]): Map<string, CastBody> {
    const bodies = new Map<string, CastBody>();
    for (const groupId of groupIds) {
        const bounds = groupBoundsOf(blocks, groupId);
        if (!bounds) continue;
        // 取窄边（= 宽度，与朝向无关）的一半，再放大到肉眼可辨的间距。
        bodies.set(groupId, { radius: Math.min(bounds.width, bounds.depth) * 0.72 });
    }
    return bodies;
}

/**
 * 侧让的轮廓：沿向距离 → 需要的侧向让开量。
 *
 * **为什么不用圆的精确解。** 直觉是「刚好让到两圆相切为止」，侧向量
 * `√(最小距离² − 沿向²)`。这个式子在沿向距离逼近最小距离时导数是**无穷大**
 * （圆在该点切线竖直），于是 24fps 下最后一步会一步跨过奇点：
 * 实测 y 从 826.22 直接跳到 824.00，一帧 2.3 单位。
 *
 * 改用一个两端切线都为 0 的平滑轮廓（smoothstep）：整个过程中推力只用
 * 一半的窗口长度就从 0 长到满值，不会再出现「最后一帧突然归零」。
 * 代价是贴边那一两帧仍有一点重叠 —— 观众读作擦身而过。
 */
function sideAllowance(alongGap: number, minDistance: number): number {
    // 沿向距离超过 REACH 就完全不用让了；在 REACH 处切线为 0。
    const reach = minDistance + APPROACH;
    if (alongGap >= reach) return 0;
    return smoothstep((reach - alongGap) / reach);
}

/**
 * 计算两人这一刻需要被侧向推开的位移；不需要推返回 null。
 *
 * 两种直观做法都会出事：
 *
 * 1. **沿中心连线推。** 两人交错时中心连线旋转 180°，推力方向跟着翻面，
 *    画面上是横向瞬移（实测 3.3 单位，接近一个身宽）。这是几何必然：
 *    位置重合时「谁在左边」本来没有答案。
 * 2. **最小平移向量（MTV）**，从侵入浅的轴推出去。两人沿 x 交错时
 *    x 恰好是侵入最深的轴，于是沿 x 推 —— 同样在交错瞬间翻面。
 *
 * 正确做法是**沿垂直于相对运动的轴侧让**：两人擦肩时「谁从谁的哪一侧经过」
 * 自始至终不变，这条轴上的符号恒定，推力不会翻面。这也是真实里让路的动作。
 *
 * 已经侧向错开时只补差额（`allowance × 最小距离 − 当前侧距`），
 * 不会把已经让开的人往回拉。
 */
function sidestep(
    a: { x: number; y: number },
    b: { x: number; y: number },
    bodyA: CastBody,
    bodyB: CastBody,
    relativeVelocity: { vx: number; vy: number },
): { dx: number; dy: number } | null {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const minDistance = bodyA.radius + bodyB.radius;

    const speed = Math.hypot(relativeVelocity.vx, relativeVelocity.vy);
    // 侧向单位矢量：相对速度逆时针转 90°。相对静止时退回世界 +y（朝画面深处）——
    // 必须确定，同一帧重算两次要得到同一结果，否则播放时看着在抖。
    const side = speed < 1e-6 ? { x: 0, y: 1 } : { x: -relativeVelocity.vy / speed, y: relativeVelocity.vx / speed };
    // 沿向单位矢量；静止时没有沿向可言，整段都当侧向。
    const along = speed < 1e-6 ? { x: 0, y: 0 } : { x: relativeVelocity.vx / speed, y: relativeVelocity.vy / speed };

    const alongGap = Math.abs(dx * along.x + dy * along.y);
    const allowance = sideAllowance(alongGap, minDistance);
    if (allowance <= 0) return null;

    // 当前侧向偏移（带符号）与目标侧距。符号沿用当前侧，不主动翻转 ——
    // 翻转就是「突然横跳到另一侧」，那正是要避免的。
    const sideNow = dx * side.x + dy * side.y;
    const sideTarget = minDistance * allowance;
    const needed = sideTarget - Math.abs(sideNow);
    if (needed <= 0) return null;

    const sign = sideNow < 0 ? -1 : 1;
    const amount = Math.min(needed, MAX_PUSH);
    return { dx: side.x * amount * sign, dy: side.y * amount * sign };
}

/**
 * 把重叠的角色分开，返回调整后的采样。
 *
 * 让位按**速度正比**分配：走得快的一方让得多，站着不动的一方完全不让。
 * 反过来会出现「一个人走过，站着等人的被推着平移」这种荒唐画面。
 * 两边同速时各让一半，就像真实里两人侧身擦过。
 *
 * 不改变 vx / vy / traveled：避让只修正位置，步态仍按原本的走位节奏摆腿 ——
 * 侧移本来不该迈出同样的步子，否则看着像在横着走正步。
 */
export function resolveCastOverlaps(samples: CastSample[], bodies: Map<string, CastBody>, rounds = RELAX_ROUNDS): CastSample[] {
    if (samples.length < 2) return samples;

    // 遍历顺序必须确定：同样的输入要得到同样的输出。否则播放时同一时刻
    // 前后两次渲染结果不同，会看到人轻微抖动。
    const ordered = [...samples].sort((left, right) => left.groupId.localeCompare(right.groupId));
    // 没有尺寸信息的角色不参与（不猜一个默认体型出来）。
    const bodied = ordered.filter((sample) => bodies.has(sample.groupId));
    if (bodied.length < 2) return samples;

    // 位置单独存出来迭代，速度只读 —— 迭代中不改速度。
    const positions = new Map(bodied.map((sample) => [sample.groupId, { x: sample.x, y: sample.y }]));
    const velocities = new Map(bodied.map((sample) => [sample.groupId, { vx: sample.vx, vy: sample.vy, speed: Math.hypot(sample.vx, sample.vy) }]));
    let touched = false;

    for (let round = 0; round < rounds; round++) {
        let movedThisRound = false;
        for (let i = 0; i < bodied.length; i++) {
            for (let j = i + 1; j < bodied.length; j++) {
                const left = bodied[i]!;
                const right = bodied[j]!;
                const positionLeft = positions.get(left.groupId)!;
                const positionRight = positions.get(right.groupId)!;
                const velocityLeft = velocities.get(left.groupId)!;
                const velocityRight = velocities.get(right.groupId)!;
                const shift = sidestep(positionLeft, positionRight, bodies.get(left.groupId)!, bodies.get(right.groupId)!, {
                    vx: velocityLeft.vx - velocityRight.vx,
                    vy: velocityLeft.vy - velocityRight.vy,
                });
                if (!shift) continue;

                const speedLeft = velocityLeft.speed;
                const speedRight = velocityRight.speed;
                const total = speedLeft + speedRight;
                // 双方都静止（同一位置打了两帧）时对半分，否则按速度分。
                const shareLeft = total <= 0 ? 0.5 : speedLeft / total;

                positionLeft.x += shift.dx * shareLeft;
                positionLeft.y += shift.dy * shareLeft;
                positionRight.x -= shift.dx * (1 - shareLeft);
                positionRight.y -= shift.dy * (1 - shareLeft);
                movedThisRound = true;
                touched = true;
            }
        }
        if (!movedThisRound) break;
    }

    // 没人重叠：返回原数组，让上层能靠引用相等跳过后续重算。
    if (!touched) return samples;
    return samples.map((sample) => {
        const position = positions.get(sample.groupId);
        if (!position || (position.x === sample.x && position.y === sample.y)) return sample;
        return { ...sample, x: position.x, y: position.y };
    });
}