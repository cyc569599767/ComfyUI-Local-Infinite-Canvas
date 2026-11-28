import { expect, test } from "bun:test";
import { continuityCutTime, previousContinuityShot, takePreviousCutFrame } from "../src/lib/drama/continuity";
import type { DramaShot } from "../src/services/api/drama";
const shot = (id: string, seq: number, patch: Partial<DramaShot> = {}): DramaShot => ({ id, seq, chapterId: "c1", title: id, duration: 5, shotType: "中景", cameraAngle: "平视", storyBeat: "", actionProgression: "", dialogue: "", positive: "", negative: "", videoMode: "reference", status: "idle", refs: { characters: ["a", "b"], scene: "office", props: [] }, ...patch });
test("接力定位同章同场景的上一镜，不受数组存储顺序影响", () => {
    const a = shot("a", 1), b = shot("b", 2), c = shot("c", 3);
    expect(previousContinuityShot({ shots: [c, b, a] }, b)).toBe(a);
    expect(previousContinuityShot({ shots: [c, b, a] }, a)).toBeUndefined();
});
test("转场、换人物、跨章节与重复序号不自动接力", () => {
    const a = shot("a", 1);
    for (const b of [shot("b", 2, { chapterId: "c2" }), shot("b", 2, { refs: { characters: ["a", "b"], scene: "street", props: [] } }), shot("b", 2, { refs: { characters: ["a"], scene: "office", props: [] } }), shot("b", 1)]) expect(previousContinuityShot({ shots: [a, b] }, b)).toBeUndefined();
});
test("人物参考顺序变化不改变同组判定", () => {
    const a = shot("a", 1), b = shot("b", 2, { refs: { characters: ["b", "a", "a"], scene: "office", props: [] } });
    expect(previousContinuityShot({ shots: [a, b] }, b)).toBe(a);
});
test("使用合成出点前一瞬而非模型额外尾帧", () => {
    expect(continuityCutTime(shot("a", 1))).toBeCloseTo(4.999, 6);
    for (const duration of [NaN, 0, -1, Infinity]) expect(() => continuityCutTime(shot("a", 1, { duration }))).toThrow("时长无效");
});
test("缺失上一镜视频明确拒绝，不调用生成", async () => {
    const a = shot("a", 1), b = shot("b", 2);
    await expect(takePreviousCutFrame({ shots: [a, b] }, b)).rejects.toThrow("上一镜还没有视频");
});
