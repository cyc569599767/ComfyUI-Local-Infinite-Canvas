import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import axios from "axios";
import type { DramaAsset, DramaProject, DramaShot } from "../src/services/api/drama";
import type { AiConfig } from "../src/stores/use-config-store";
import type { ReferenceImage } from "../src/types/image";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const values = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
} });

const generation = await import("../src/lib/drama/generation");
const imageApi = await import("../src/services/api/image");
const videoApi = await import("../src/services/api/video");
const images = await import("../src/services/image-storage");
const files = await import("../src/services/file-storage");
const { defaultConfig } = await import("../src/stores/use-config-store");
const { formatH3Prompt } = await import("../src/services/api/drama");
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5l8AAAAASUVORK5CYII=";
const encoded = (name: string) => `local-gateway::${name}`;
const config = (options: Parameters<typeof generation.localGatewayConfig>[1] = {}): AiConfig => generation.localGatewayConfig({ ...defaultConfig, videoSeconds: "6", referenceAcceleration: false }, { imageModel: "image-qwen21", videoModel: "video-h3-ref2va", resolution: "720p", ...options });
const shot = (patch: Partial<DramaShot> = {}): DramaShot => ({ id: "s1", chapterId: "c1", seq: 1, title: "重逢", duration: 8, shotType: "中景", cameraAngle: "平视", storyBeat: "重逢", actionProgression: "走近", dialogue: "你好", positive: "庭院重逢", negative: "换脸、换装", videoMode: "ref2va", refs: { characters: [], scene: "", props: [] }, status: "idle", ...patch });
const asset = (id: string, kind: DramaAsset["kind"], patch: Partial<DramaAsset> = {}): DramaAsset => ({ id, kind, name: `素材-${id}`, description: "素材描述", prompt: "素材提示词", url: png, ...patch });
const project = (assets: Partial<DramaProject["assets"]> = {}): DramaProject => ({ id: "p1", version: 1, name: "重逢", idea: "庭院重逢", synopsis: "", settings: { engine: "local", style: "国漫", aspectRatio: "16:9", resolution: "720p", maxShotSeconds: 8, musicEnabled: false, imageModel: "image-qwen21", videoModel: "video-h3-ref2va" }, chapters: [], shots: [], assets: { characters: [], scenes: [], props: [], audios: [], musics: [], ...assets }, films: [], pipeline: { stage: "", note: "", updatedAt: "" }, createdAt: "", updatedAt: "" });
const ref = (id: string): ReferenceImage => ({ id, name: `素材-${id}`, type: "image/png", dataUrl: png });
const spies: Array<{ mockRestore: () => void }> = [];
const remember = <T extends { mockRestore: () => void }>(spy: T): T => { spies.push(spy); return spy; };
const replaceGlobal = (key: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    remember({ mockRestore: () => {
        if (original) Object.defineProperty(globalThis, key, original);
        else Reflect.deleteProperty(globalThis, key);
    } });
};
const mockReferenceCanvas = (options: { failAt?: number; pendingAt?: number; sizes?: Array<{ width: number; height: number }> } = {}) => {
    const loaded: FakeImage[] = [];
    class FakeImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        naturalWidth = 800;
        naturalHeight = 600;
        crossOrigin = "";
        source = "";
        set src(value: string) {
            this.source = value;
            if (!value) return;
            const index = loaded.length;
            loaded.push(this);
            const size = options.sizes?.[index];
            if (size) { this.naturalWidth = size.width; this.naturalHeight = size.height; }
            if (index === options.pendingAt) return;
            queueMicrotask(() => {
                if (index === options.failAt) this.onerror?.();
                else this.onload?.();
            });
        }
        get src() { return this.source; }
    }
    const context = {
        fillStyle: "", font: "", textBaseline: "",
        fillRect: mock((_x: number, _y: number, _width: number, _height: number) => {}),
        drawImage: mock((_image: unknown, _x: number, _y: number, _width: number, _height: number) => {}),
        fillText: mock((_text: string, _x: number, _y: number, _maxWidth: number) => {}),
    };
    const canvas = { width: 0, height: 0, getContext: mock(() => context), toDataURL: mock((_type: string) => png) };
    const createElement = mock((_tag: string) => canvas);
    replaceGlobal("Image", FakeImage);
    replaceGlobal("document", { createElement });
    return { canvas, context, loaded, createElement };
};
let edit: ReturnType<typeof spyOn>;
let text: ReturnType<typeof spyOn>;
let submit: ReturnType<typeof spyOn>;
let wait: ReturnType<typeof spyOn>;
let readImage: ReturnType<typeof spyOn>;
let readMedia: ReturnType<typeof spyOn>;
let toData: ReturnType<typeof spyOn>;
let upload: ReturnType<typeof spyOn>;

beforeEach(() => {
    edit = remember(spyOn(imageApi, "requestEdit").mockResolvedValue([{ id: "generated", dataUrl: png }]));
    text = remember(spyOn(imageApi, "requestGeneration").mockResolvedValue([{ id: "generated", dataUrl: png }]));
    submit = remember(spyOn(videoApi, "createVideoGenerationTask").mockResolvedValue({ id: "task", provider: "openai", model: encoded("video-h3-ref2va") }));
    wait = remember(spyOn(videoApi, "waitForVideoGenerationTask").mockResolvedValue({ blob: new Blob(["video"], { type: "video/mp4" }) }));
    remember(spyOn(videoApi, "storeGeneratedVideo").mockResolvedValue({ url: "blob:video", storageKey: "video:result", bytes: 5, mimeType: "video/mp4", durationMs: 8000 }));
    upload = remember(spyOn(files, "uploadMediaFile").mockResolvedValue({ url: "blob:image", storageKey: "image:result", bytes: 5, mimeType: "image/png" }));
    readImage = remember(spyOn(images, "getImageBlob").mockResolvedValue(null));
    readMedia = remember(spyOn(files, "getMediaBlob").mockResolvedValue(null));
    remember(spyOn(images, "resolveImageUrl").mockResolvedValue(""));
    remember(spyOn(files, "resolveMediaUrl").mockResolvedValue("blob:persisted"));
    toData = remember(spyOn(images, "imageToDataUrl").mockResolvedValue(png));
});

afterEach(() => {
    for (const spy of spies.splice(0).reverse()) spy.mockRestore();
});

afterAll(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

test("本地配置保留裸名及带渠道的已知模型，720p 不降到 480p", () => {
    for (const prefix of ["", "local-gateway::"]) {
        const result = config({ imageModel: `${prefix}image-krea2-turbo`, videoModel: `${prefix}video-h3-t2v-novdn`, audioModel: `${prefix}audio-music` });
        expect(result.imageModel).toBe(encoded("image-krea2-turbo"));
        expect(result.videoModel).toBe(encoded("video-h3-t2v-novdn"));
        expect(result.audioModel).toBe(encoded("audio-music"));
        expect(result.channels).toHaveLength(1);
    }
    for (const [resolution, quality] of [["540p", "480"], ["720p", "720"], ["768p", "720"], ["1080P", "1080"]]) expect(config({ resolution }).vquality).toBe(quality);
    expect(config().channels[0].models[0].imageInputs).toBe(3);
});

test("动态本地模型与工作流元数据保留，不替换成静态默认项", () => {
    const effective = config();
    effective.channels[0].models.push({ name: "custom-image", capability: "image", workflowId: "custom-edit", imageInputs: 5 }, { name: "custom-video", capability: "video", workflowId: "video-h3-frames-novdn", imageInputs: 2 });
    const selected = generation.localGatewayConfig(effective, { imageModel: encoded("custom-image"), videoModel: "custom-video" });
    expect(selected.imageModel).toBe(encoded("custom-image"));
    expect(selected.videoModel).toBe(encoded("custom-video"));
    expect(selected.channels[0].models[0]).toMatchObject({ workflowId: "custom-edit", imageInputs: 5 });
    expect(selected.channels[0].models[1].workflowId).toBe("video-h3-frames-novdn");
});

test("未知模型及能力不符明确报错，未选模型的旧项目保留默认值", () => {
    expect(() => config({ imageModel: "missing-image" })).toThrow("missing-image");
    expect(() => config({ videoModel: "image-qwen21" })).toThrow("image-qwen21");
    const legacy = generation.localGatewayConfig(defaultConfig);
    expect(legacy.imageModel).toBe(encoded("image-z-image-turbo"));
    expect(legacy.videoModel).toBe(encoded("video-h3-t2v"));
});

test("分镜实际整数时长进入提交及轮询配置，不继承全局六秒", async () => {
    const original = config();
    const snapshot = JSON.stringify(original);
    const progress: string[] = [];
    const controller = new AbortController();
    const result = await generation.generateShotVideo(original, shot({ duration: 12, imageUrl: png }), { signal: controller.signal, onProgress: (message) => progress.push(message) });
    expect(submit.mock.calls[0][0]).toMatchObject({ videoSeconds: "12", model: encoded("video-h3-ref2va"), videoModel: encoded("video-h3-ref2va"), videoMode: "reference", vquality: "720" });
    expect(submit.mock.calls[0][2]).toEqual([{ id: "s1", name: "s1", type: "image/png", dataUrl: png }]);
    expect(submit.mock.calls[0][3]).toEqual({ signal: controller.signal });
    expect(wait.mock.calls[0][0]).toBe(submit.mock.calls[0][0]);
    expect(result).toEqual({ url: "blob:video", storageKey: "video:result", durationMs: 8000 });
    expect(progress).toEqual(["提交视频任务…", "生成中…"]);
    expect(JSON.stringify(original)).toBe(snapshot);
});

test("非法、小数及超接口范围时长拒绝提交，不四舍五入或截短", async () => {
    for (const duration of [0, 1, -2, 5.5, 31, NaN, Infinity]) await expect(generation.generateShotVideo(config(), shot({ duration, imageUrl: png }))).rejects.toThrow("时长必须");
    expect(submit).not.toHaveBeenCalled();
});

test("首帧存储键失效禁止退回文生视频", async () => {
    await expect(generation.generateShotVideo(config(), shot({ imageStorageKey: "missing" }))).rejects.toThrow("首帧读取失败");
    expect(readImage).toHaveBeenCalledWith("missing");
    expect(readMedia).toHaveBeenCalledWith("missing");
    expect(submit).not.toHaveBeenCalled();
});

test("首帧 URL 读取失败及空内容均明确报错", async () => {
    toData.mockRejectedValueOnce(new Error("已失效的 blob URL"));
    await expect(generation.generateShotVideo(config(), shot({ imageUrl: "blob:stale" }))).rejects.toThrow("首帧读取失败");
    toData.mockResolvedValueOnce("");
    await expect(generation.generateShotVideo(config(), shot({ imageUrl: "blob:empty" }))).rejects.toThrow("首帧读取失败");
    expect(submit).not.toHaveBeenCalled();
});

test("首帧继续读取 media 库，优先恢复持久化图片而非过期 URL", async () => {
    readMedia.mockResolvedValue(new Blob(["png"], { type: "image/png" }));
    await generation.generateShotVideo(config(), shot({ imageStorageKey: "media:s1", imageUrl: "blob:stale" }));
    expect(toData.mock.calls[0][0]).toEqual({ url: "blob:persisted" });
    expect(submit).toHaveBeenCalledTimes(1);
});

test("首帧读取取消保留 AbortError，不提交生成任务", async () => {
    const controller = new AbortController();
    const cause = new DOMException("已取消", "AbortError");
    toData.mockImplementation(async () => { controller.abort(); throw cause; });
    await expect(generation.generateShotVideo(config(), shot({ imageUrl: png }), { signal: controller.signal })).rejects.toBe(cause);
    expect(submit).not.toHaveBeenCalled();
});

test("无图旧分镜继续文生视频并保留用户选中的无 VDN 模型", async () => {
    await generation.generateShotVideo(config({ videoModel: "video-h3-t2v-novdn" }), shot({ duration: 9 }));
    expect(submit.mock.calls[0][0]).toMatchObject({ model: encoded("video-h3-t2v-novdn"), videoMode: "text", videoSeconds: "9" });
    expect(submit.mock.calls[0][2]).toEqual([]);
    expect(submit.mock.calls[0][1]).toBe("庭院重逢\n走近\n台词：你好");
});

test("仅 model 保存视频选择的旧配置也不替换已知模型", async () => {
    await generation.generateShotVideo({ ...config({ videoModel: "video-h3-t2v-novdn" }), videoModel: "", model: encoded("video-h3-t2v-novdn") }, shot());
    expect(submit.mock.calls[0][0].model).toBe(encoded("video-h3-t2v-novdn"));
    await generation.generateShotVideo({ ...config(), videoModel: "" }, shot());
    expect(submit.mock.calls[1][0].model).toBe(encoded("video-h3-t2v"));
});

test("有首帧但选择文生视频模型时拒绝丢图，也不替换模型", async () => {
    await expect(generation.generateShotVideo(config({ videoModel: "video-h3-t2v-novdn" }), shot({ imageUrl: png }))).rejects.toThrow("不支持镜头首帧");
    await expect(generation.generateShotVideo(config(), shot())).rejects.toThrow("需要首帧");
    expect(submit).not.toHaveBeenCalled();
});

test("首尾帧模型按单首帧调用，不继承尾帧配置", async () => {
    await generation.generateShotVideo({ ...config({ videoModel: "video-h3-frames-novdn" }), frameMode: "last" }, shot({ imageUrl: png }));
    expect(submit.mock.calls[0][0]).toMatchObject({ model: encoded("video-h3-frames-novdn"), videoMode: "frames", frameMode: "first" });
});

test("已有 H3 编译内容优先透传而非旧提示词拼接", async () => {
    const item = shot({ imageUrl: png, h3Prompt: { subject_definitions: "固定人物", summary: "重逢", retention_analysis: "悬念", detailed_description: "走近", overall_soundscape: "环境音", non_diegetic_music: "无" } });
    await generation.generateShotVideo(config(), item);
    expect(submit.mock.calls[0][1]).toBe(formatH3Prompt(item.h3Prompt));
});

test("Qwen 实际三图上限明确拒绝第四张及更多，不静默截断", async () => {
    for (const count of [4, 5, 8]) await expect(generation.generateShotImage(config(), shot(), { references: Array.from({ length: count }, (_, i) => ref(String(i))) })).rejects.toThrow("最多支持 3 张参考图");
    expect(edit).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
});

test("参考板布局完整容纳横竖图，标签留白且最大边限定在 1024–1536", () => {
    for (const count of [1, 2, 3, 4, 7, 11, 20]) {
        const sources = Array.from({ length: count }, (_, i) => i % 2 ? { width: 120, height: 2400 } : { width: 3600, height: 180 });
        const snapshot = JSON.stringify(sources);
        const layout = generation.planReferenceBoard(sources);
        expect(layout.cells).toHaveLength(count);
        expect(Math.max(layout.width, layout.height)).toBeGreaterThanOrEqual(1024);
        expect(Math.max(layout.width, layout.height)).toBeLessThanOrEqual(1536);
        for (const [index, cell] of layout.cells.entries()) {
            expect(cell.image.width / cell.image.height).toBeCloseTo(sources[index].width / sources[index].height);
            expect(cell.image.x).toBeGreaterThan(cell.x);
            expect(cell.image.y).toBeGreaterThan(cell.y);
            expect(cell.image.x + cell.image.width).toBeLessThan(cell.x + cell.width);
            expect(cell.image.y + cell.image.height).toBeLessThan(cell.label.y);
            expect(cell.label.y + layout.lineHeight * 2).toBeLessThan(cell.y + cell.height);
            expect(cell.x + cell.width).toBeLessThanOrEqual(layout.width + 0.001);
            expect(cell.y + cell.height).toBeLessThanOrEqual(layout.height + 0.001);
        }
        expect(JSON.stringify(sources)).toBe(snapshot);
    }
    for (const sources of [[], [{ width: 0, height: 10 }], [{ width: 10, height: NaN }], [{ width: Infinity, height: 10 }]]) expect(() => generation.planReferenceBoard(sources)).toThrow("尺寸有效");
});

test("Qwen 开启拼板后保留两个人物单图，场景道具完整入板并绑定身份", async () => {
    const dom = mockReferenceCanvas({ sizes: [{ width: 3000, height: 600 }, { width: 200, height: 1000 }] });
    const fills: string[] = [];
    dom.context.fillRect.mockImplementation(() => { fills.push(dom.context.fillStyle); });
    const references = [ref("hero"), ref("guest"), ref("yard"), ref("cup")];
    const item = shot({ refs: { characters: ["hero", "guest"], scene: "yard", props: ["cup"] } });
    const snapshot = JSON.stringify({ references, item });
    const controller = new AbortController();
    await generation.generateShotImage(config(), item, { references, packReferences: true, signal: controller.signal });
    const [selected, prompt, sent, options] = edit.mock.calls[0];
    expect(selected).toMatchObject({ model: encoded("image-qwen21"), imageMode: "edit" });
    expect(sent).toHaveLength(3);
    expect(sent[0]).toBe(references[0]);
    expect(sent[1]).toBe(references[1]);
    expect(sent[2]).toMatchObject({ name: "参考拼板：素材-yard、素材-cup", type: "image/png", dataUrl: png });
    expect(prompt).toContain("最后一张是参考拼板");
    expect(prompt).toContain("独立素材，不是最终画面");
    expect(prompt).toContain("不生成拼图、边框、标签或文字");
    expect(prompt).toContain("参考图1 = 素材-hero（id: hero）；人物：锁定脸部身份、服装与发型");
    expect(prompt).toContain("参考图2 = 素材-guest（id: guest）；人物：锁定脸部身份、服装与发型");
    expect(prompt).toContain("参考图3第1格 = 素材-yard（id: yard）；场景：锁定布局、环境与光线");
    expect(prompt).toContain("参考图3第2格 = 素材-cup（id: cup）；道具：锁定外观、材质与比例");
    expect(options).toEqual({ signal: controller.signal, negative: "换脸、换装" });
    expect(dom.createElement).toHaveBeenCalledWith("canvas");
    expect(dom.canvas.getContext).toHaveBeenCalledWith("2d");
    expect(fills).toEqual(["#ffffff"]);
    expect(dom.context.font).toContain("Microsoft YaHei");
    expect(dom.context.fillRect).toHaveBeenCalledWith(0, 0, dom.canvas.width, dom.canvas.height);
    expect(dom.context.drawImage).toHaveBeenCalledTimes(2);
    for (const [index, draw] of dom.context.drawImage.mock.calls.entries()) {
        expect(draw).toHaveLength(5);
        expect(draw[0]).toBe(dom.loaded[index]);
        expect(draw[3] / draw[4]).toBeCloseTo(dom.loaded[index].naturalWidth / dom.loaded[index].naturalHeight);
    }
    expect(dom.context.fillText.mock.calls.map((call) => call[0])).toEqual(["1. 素材-yard", "id: yard", "2. 素材-cup", "id: cup"]);
    expect(dom.canvas.toDataURL).toHaveBeenCalledWith("image/png");
    expect(JSON.stringify({ references, item })).toBe(snapshot);
});

test("超额拼板按人物身份挑选独立图，不将输入前两张场景道具误当人物", async () => {
    const dom = mockReferenceCanvas();
    const references = [ref("yard"), ref("hero"), ref("cup"), ref("guest"), ref("third")];
    await generation.generateShotImage(config(), shot({ refs: { characters: ["hero", "guest", "third"], scene: "yard", props: ["cup"] } }), { references, packReferences: true });
    const [, prompt, sent] = edit.mock.calls[0];
    expect(sent.slice(0, 2)).toEqual([references[1], references[3]]);
    expect(sent[2].name).toBe("参考拼板：素材-yard、素材-cup、素材-third");
    expect(prompt).toContain("参考图3第3格 = 素材-third（id: third）；人物：锁定脸部身份");
    expect(dom.loaded).toHaveLength(3);
    expect(dom.context.fillText.mock.calls.map((call) => call[0])).toContain("id: third");
});

test("单图容量或无人物时全部来源入板，人物不足时不拆出场景冒充人物", async () => {
    const dom = mockReferenceCanvas();
    const effective = config();
    effective.channels[0].models.push({ name: "one-ref", capability: "image", imageInputs: 1 });
    const references = [ref("hero"), ref("yard"), ref("cup"), ref("book")];
    await generation.generateShotImage(generation.localGatewayConfig(effective, { imageModel: "one-ref" }), shot({ refs: { characters: ["hero"], scene: "yard", props: ["cup", "book"] } }), { references, packReferences: true });
    expect(edit.mock.calls[0][2]).toHaveLength(1);
    expect(edit.mock.calls[0][2][0].name).toBe("参考拼板：素材-hero、素材-yard、素材-cup、素材-book");
    expect(edit.mock.calls[0][1]).toContain("参考图1第1格 = 素材-hero（id: hero）；人物");
    await generation.generateShotImage(config(), shot(), { references, packReferences: true });
    expect(edit.mock.calls[1][2]).toHaveLength(1);
    expect(edit.mock.calls[1][2][0].name).toContain("素材-hero、素材-yard、素材-cup、素材-book");
    await generation.generateShotImage(config(), shot({ refs: { characters: ["hero"], scene: "yard", props: ["cup", "book"] } }), { references, packReferences: true });
    expect(edit.mock.calls[2][2]).toHaveLength(2);
    expect(edit.mock.calls[2][2][0]).toBe(references[0]);
    expect(edit.mock.calls[2][2][1].name).toBe("参考拼板：素材-yard、素材-cup、素材-book");
    expect(dom.context.drawImage).toHaveBeenCalledTimes(11);
});

test("开启拼板但未超容量仍原样发送，显式关闭则保留超额报错", async () => {
    const dom = mockReferenceCanvas();
    const references = [ref("hero"), ref("yard"), ref("cup")];
    await generation.generateShotImage(config(), shot(), { references, packReferences: true });
    expect(edit.mock.calls[0][2]).toBe(references);
    expect(edit.mock.calls[0][1]).not.toContain("参考拼板");
    await generation.generateShotImage(config(), shot(), { packReferences: true });
    expect(text).toHaveBeenCalledTimes(1);
    await expect(generation.generateShotImage(config(), shot(), { references: [...references, ref("book")], packReferences: false })).rejects.toThrow("最多支持 3 张参考图");
    expect(dom.createElement).not.toHaveBeenCalled();
});

test("拼板不绕过零容量、负容量或未知能力，也不接受非法容量", async () => {
    const dom = mockReferenceCanvas();
    await expect(generation.generateShotImage(config({ imageModel: "image-krea2-turbo" }), shot(), { references: [ref("hero")], packReferences: true })).rejects.toThrow("最多支持 0 张参考图");
    for (const capacity of [-1, undefined, NaN, Infinity, 1.5]) {
        const effective = config();
        effective.channels[0].models.push({ name: "invalid-ref", capability: "image", imageInputs: capacity });
        await expect(generation.generateShotImage(generation.localGatewayConfig(effective, { imageModel: "invalid-ref" }), shot(), { references: [ref("hero")], packReferences: true })).rejects.toThrow(capacity === -1 ? "最多支持 -1" : "参考图容量");
    }
    expect(dom.createElement).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
});

test("任一拼板来源加载失败或内容为空均阻止提交，不用空白图冒充素材", async () => {
    const dom = mockReferenceCanvas({ failAt: 1 });
    const references = [ref("hero"), ref("guest"), ref("yard"), ref("cup")];
    const item = shot({ refs: { characters: ["hero", "guest"], scene: "yard", props: ["cup"] } });
    await expect(generation.generateShotImage(config(), item, { references, packReferences: true })).rejects.toThrow("素材-cup");
    expect(dom.loaded).toHaveLength(2);
    expect(dom.canvas.toDataURL).not.toHaveBeenCalled();
    const empty = mockReferenceCanvas();
    await expect(generation.generateShotImage(config(), item, { references: references.map((reference) => reference.id === "yard" ? { ...reference, dataUrl: "" } : reference), packReferences: true })).rejects.toThrow("素材-yard");
    expect(empty.loaded).toHaveLength(0);
    const invalid = mockReferenceCanvas({ sizes: [{ width: 0, height: 10 }] });
    await expect(generation.generateShotImage(config(), item, { references, packReferences: true })).rejects.toThrow("素材-yard");
    expect(invalid.context.drawImage).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
});

test("Canvas 不可用或导出失败直接报错，不退回文生图或丢图", async () => {
    const references = [ref("a"), ref("b"), ref("c"), ref("d")];
    replaceGlobal("document", undefined);
    await expect(generation.generateShotImage(config(), shot(), { references, packReferences: true })).rejects.toThrow("不支持浏览器 Canvas");
    const dom = mockReferenceCanvas();
    dom.canvas.toDataURL.mockReturnValueOnce("data:,");
    await expect(generation.generateShotImage(config(), shot(), { references, packReferences: true })).rejects.toThrow("参考拼板导出失败");
    replaceGlobal("document", { createElement: () => ({ getContext: () => null }) });
    await expect(generation.generateShotImage(config(), shot(), { references, packReferences: true })).rejects.toThrow("无法创建 Canvas");
    expect(edit).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
});

test("拼板加载前及加载中取消保留原始原因、清理监听且不提交", async () => {
    const dom = mockReferenceCanvas({ pendingAt: 0 });
    const references = [ref("a"), ref("b"), ref("c"), ref("d")];
    const early = new AbortController();
    const cause = new DOMException("停止拼板", "AbortError");
    early.abort(cause);
    await expect(generation.generateShotImage(config(), shot(), { references, packReferences: true, signal: early.signal })).rejects.toBe(cause);
    expect(dom.createElement).not.toHaveBeenCalled();
    const controller = new AbortController();
    const remove = remember(spyOn(controller.signal, "removeEventListener"));
    const pending = generation.generateShotImage(config(), shot(), { references, packReferences: true, signal: controller.signal });
    expect(dom.loaded).toHaveLength(1);
    controller.abort(cause);
    await expect(pending).rejects.toBe(cause);
    expect(dom.loaded[0].src).toBe("");
    expect(dom.loaded[0].onload).toBeNull();
    expect(dom.loaded[0].onerror).toBeNull();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(dom.canvas.toDataURL).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
});

test("拼板完成后提交前再次检查取消信号", async () => {
    const dom = mockReferenceCanvas();
    const controller = new AbortController();
    dom.canvas.toDataURL.mockImplementation(() => { controller.abort(); return png; });
    await expect(generation.generateShotImage(config(), shot(), { references: [ref("a"), ref("b"), ref("c"), ref("d")], packReferences: true, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(edit).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
});

test("首帧提示词加入起始状态与屏幕方向，不提前采用终止状态", async () => {
    const item = shot({ continuity: { openingState: "甲站门外，乙坐桌边", closingState: "甲已走到桌前", screenDirection: "甲左乙右，朝向保持不变" } });
    await generation.generateShotImage(config(), item);
    await generation.generateShotImage(config(), item, { references: [ref("hero")] });
    for (const prompt of [text.mock.calls[0][1], edit.mock.calls[0][1]]) {
        expect(prompt).toContain("首帧起始状态：甲站门外，乙坐桌边");
        expect(prompt).toContain("屏幕方向：甲左乙右，朝向保持不变");
        expect(prompt).not.toContain("甲已走到桌前");
    }
});

test("动态五图模型完整发送五图，第六张明确报错", async () => {
    const effective = config();
    effective.channels[0].models.push({ name: "five-ref", capability: "image", imageInputs: 5 });
    const selected = generation.localGatewayConfig(effective, { imageModel: "five-ref" });
    const references = Array.from({ length: 5 }, (_, i) => ref(String(i)));
    await generation.generateShotImage(selected, shot(), { references });
    expect(edit.mock.calls[0][2]).toBe(references);
    expect(edit.mock.calls[0][0].model).toBe(encoded("five-ref"));
    await expect(generation.generateShotImage(selected, shot(), { references: [...references, ref("6")] })).rejects.toThrow("最多支持 5 张参考图");
    expect(edit).toHaveBeenCalledTimes(1);
});

test("首帧逐图绑定人物脸衣发、场景和道具，透传负面提示词及取消信号", async () => {
    const references = [ref("hero"), ref("yard"), ref("cup")];
    const controller = new AbortController();
    await generation.generateShotImage({ ...config(), imageMode: "outpaint" }, shot({ refs: { characters: ["hero"], scene: "yard", props: ["cup"] }, positionLock: "人物在左，杯在右" }), { references, signal: controller.signal });
    const [requestConfig, prompt, sent, options] = edit.mock.calls[0];
    expect(requestConfig).toMatchObject({ model: encoded("image-qwen21"), imageMode: "edit" });
    expect(prompt).toContain("参考图1 = 素材-hero（id: hero）；人物：锁定脸部身份、服装与发型");
    expect(prompt).toContain("参考图2 = 素材-yard（id: yard）；场景：锁定布局、环境与光线");
    expect(prompt).toContain("参考图3 = 素材-cup（id: cup）；道具：锁定外观、材质与比例");
    expect(prompt).toContain("空间锚点：人物在左，杯在右");
    expect(sent).toBe(references);
    expect(options).toEqual({ negative: "换脸、换装", signal: controller.signal });
    expect(upload).toHaveBeenCalledWith(png, "drama-shot");
});

test("纯文生图模型拒绝参考图，不偷偷更换为 Qwen", async () => {
    await expect(generation.generateShotImage(config({ imageModel: "image-krea2-turbo" }), shot(), { references: [ref("hero")] })).rejects.toThrow("最多支持 0 张参考图");
    expect(edit).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
});

test("无参考图老项目仍可文生图，Qwen 使用自身 t2i 模式", async () => {
    await generation.generateShotImage(config(), shot());
    expect(text.mock.calls[0][0]).toMatchObject({ model: encoded("image-qwen21"), imageModel: encoded("image-qwen21"), imageMode: "t2i" });
    expect(text.mock.calls[0][2]).toMatchObject({ negative: "换脸、换装" });
    await generation.generateAssetImage(config(), asset("hero", "characters"));
    expect(text.mock.calls[1][0].model).toBe(encoded("image-qwen21"));
    expect(upload.mock.calls[1][1]).toBe("drama-asset");
    expect(edit).not.toHaveBeenCalled();
});

test("所选文生图模型失败立即抛出，不轮换本地模型掩盖问题", async () => {
    text.mockRejectedValue(new Error("所选权重未安装"));
    await expect(generation.generateShotImage(config({ imageModel: "image-krea2-turbo" }), shot())).rejects.toThrow("所选权重未安装");
    expect(text).toHaveBeenCalledTimes(1);
    expect(text.mock.calls[0][0].model).toBe(encoded("image-krea2-turbo"));
    expect(upload).not.toHaveBeenCalled();
});

test("引用保留人物→场景→道具顺序，重复 ID 只读取一次", async () => {
    const source = project({ characters: [asset("a", "characters"), asset("b", "characters")], scenes: [asset("s", "scenes")], props: [asset("p", "props")] });
    const item = shot({ refs: { characters: ["b", "a", "b"], scene: "s", props: ["p", "p"] } });
    const snapshot = JSON.stringify({ source, item });
    const result = await generation.collectShotReferences(source, item);
    expect(result.map((image) => image.id)).toEqual(["b", "a", "s", "p"]);
    expect(result.map((image) => image.name)).toEqual(["素材-b", "素材-a", "素材-s", "素材-p"]);
    expect(toData).toHaveBeenCalledTimes(4);
    expect(JSON.stringify({ source, item })).toBe(snapshot);
});

test("显式引用的任一人物、场景或道具不存在时拒绝继续", async () => {
    for (const refs of [{ characters: ["missing"], scene: "", props: [] }, { characters: [], scene: "missing", props: [] }, { characters: [], scene: "", props: ["missing"] }]) await expect(generation.collectShotReferences(project(), shot({ refs }))).rejects.toThrow("missing");
    expect(toData).not.toHaveBeenCalled();
});

test("明确引用但无媒体、持久化丢失或 URL 失效时错误包含素材身份", async () => {
    const item = shot({ refs: { characters: ["hero"], scene: "", props: [] } });
    await expect(generation.collectShotReferences(project({ characters: [asset("hero", "characters", { url: undefined })] }), item)).rejects.toThrow("素材-hero");
    await expect(generation.collectShotReferences(project({ characters: [asset("hero", "characters", { url: undefined, storageKey: "missing" })] }), item)).rejects.toThrow("图片读取失败");
    toData.mockRejectedValueOnce(new Error("连接失败"));
    await expect(generation.collectShotReferences(project({ characters: [asset("hero", "characters")] }), item)).rejects.toThrow("素材-hero");
});

test("完整片段合成保留实际时长，旧定长模式不变", async () => {
    const continuity = await import("../src/lib/drama/continuity");
    const duration = remember(spyOn(continuity, "fullShotDuration").mockResolvedValueOnce(5.166667).mockResolvedValueOnce(6.583333));
    const merge = remember(spyOn(videoApi, "createVideoMergeTask").mockResolvedValue({ id: "merge", provider: "openai", model: encoded("video-hyperflow-ref2va-6p2") }));
    const clips = [shot({ id: "a", duration: 5, videoStorageKey: "a" }), shot({ id: "b", duration: 6, videoStorageKey: "b" })];
    await generation.mergeShotVideos(config(), clips, { fullClips: true });
    const request = merge.mock.calls[0][1];
    expect(request.totalSeconds).toBeCloseTo(11.75, 5);
    expect(request.clips[1].start).toBeCloseTo(5.166667, 5);
    expect(request.clips[1].outPoint).toBeCloseTo(6.583333, 5);
    expect(clips.map((item) => item.duration)).toEqual([5, 6]);
    duration.mockClear();
    await generation.mergeShotVideos(config(), clips);
    expect(merge.mock.calls[1][1].totalSeconds).toBe(11);
    expect(duration).not.toHaveBeenCalled();
});

test("读取真实时长失败阻止完整合成，不能回退裁尾", async () => {
    const continuity = await import("../src/lib/drama/continuity");
    remember(spyOn(continuity, "fullShotDuration").mockRejectedValue(new Error("元数据丢失")));
    const merge = remember(spyOn(videoApi, "createVideoMergeTask").mockResolvedValue({ id: "merge", provider: "openai", model: "local" }));
    await expect(generation.mergeShotVideos(config(), [shot({ videoStorageKey: "v" })], { fullClips: true })).rejects.toThrow("元数据丢失");
    expect(merge).not.toHaveBeenCalled();
});

test("旧项目没有 refs 或 refs 全空时仍返回空参考列表", async () => {
    const legacy = shot();
    Reflect.deleteProperty(legacy, "refs");
    expect(await generation.collectShotReferences(project(), legacy)).toEqual([]);
    expect(await generation.collectShotReferences(project(), shot())).toEqual([]);
    expect(toData).not.toHaveBeenCalled();
});

test("实际视频 API 请求体保留 12 秒、720p 与所选模型", async () => {
    submit.mockRestore();
    const post = remember(spyOn(axios, "post").mockResolvedValue({ data: { id: "wire-task", status: "queued" } }));
    await generation.generateShotVideo(config({ videoModel: "video-h3-t2v-novdn" }), shot({ duration: 12 }));
    const body = post.mock.calls[0][1] as FormData;
    expect(body.get("seconds")).toBe("12");
    expect(body.get("resolution_name")).toBe("720p");
    expect(body.get("model")).toBe("video-h3-t2v-novdn");
    expect(body.get("mode")).toBe("text");
});

test("实际编辑请求把四份素材打包为三图，保留全部名字与拼板格位绑定", async () => {
    const dom = mockReferenceCanvas();
    edit.mockRestore();
    const post = remember(spyOn(axios, "post").mockResolvedValue({ data: { data: [{ b64_json: "AA==" }] } }));
    await generation.generateShotImage(config(), shot({ refs: { characters: ["hero", "guest"], scene: "yard", props: ["cup"] } }), { references: [ref("hero"), ref("guest"), ref("yard"), ref("cup")], packReferences: true });
    const body = post.mock.calls[0][1] as FormData;
    expect(body.get("model")).toBe("image-qwen21");
    expect(body.get("mode")).toBe("edit");
    expect(body.getAll("image[]")).toHaveLength(3);
    expect(body.get("prompt")).toContain("参考图1 = 素材-hero");
    expect(body.get("prompt")).toContain("参考图2 = 素材-guest");
    expect(body.get("prompt")).toContain("参考图3 = 参考拼板：素材-yard、素材-cup");
    expect(body.get("prompt")).toContain("参考图3第2格 = 素材-cup（id: cup）");
    expect(dom.context.drawImage).toHaveBeenCalledTimes(2);
});

test("实际图像编辑请求体包含全部参考图、负面提示词和逐图绑定", async () => {
    edit.mockRestore();
    const post = remember(spyOn(axios, "post").mockResolvedValue({ data: { data: [{ b64_json: "AA==" }] } }));
    await generation.generateShotImage(config(), shot(), { references: [ref("a"), ref("b"), ref("c")] });
    const body = post.mock.calls[0][1] as FormData;
    expect(body.get("model")).toBe("image-qwen21");
    expect(body.getAll("image[]")).toHaveLength(3);
    expect(body.get("negative")).toBe("换脸、换装");
    expect(body.get("mode")).toBe("edit");
    expect(body.get("prompt")).toContain("参考图3 = 素材-c（id: c）");
});
