import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { HomeAttachment } from "../src/lib/home-generation";

const globals = ["localStorage", "document", "Image"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
const { DEFAULT_HOME_SETTINGS } = await import("../src/lib/home-generation");
const media = await import("../src/lib/home-agent-media");
const images = await import("../src/services/image-storage");
const files = await import("../src/services/file-storage");
const spies: Array<{ mockRestore: () => void }> = [];
const remember = <T extends { mockRestore: () => void }>(value: T): T => { spies.push(value); return value; };
let dimensions = { width: 4096, height: 2048 };
let silent = false;
let failDecode = false;
let encoded = "data:image/jpeg;base64,anBlZw==";
let canvasSizes: Array<{ width: number; height: number }> = [];
let seekTimes: number[] = [];
let createdImages = 0;
let paused = 0;
function png(width = 4096, height = 2048) {
    const bytes = new Uint8Array(24);
    bytes.set([137, 80, 78, 71]);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, width); view.setUint32(20, height);
    return new Blob([bytes], { type: "image/png" });
}
const attachment = (kind: HomeAttachment["kind"], index = 0): HomeAttachment => ({ id: `${kind}-${index}`, kind, name: `${kind}-${index}`, url: "blob:stale", storageKey: `${kind}:source-${index}`, mimeType: kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "audio/mpeg" });
class FakeImage extends EventTarget {
    naturalWidth = dimensions.width;
    naturalHeight = dimensions.height;
    constructor() { super(); createdImages++; }
    set src(_value: string) { if (!silent) queueMicrotask(() => this.dispatchEvent(new Event(failDecode ? "error" : "load"))); }
    removeAttribute() {}
}
class FakeVideo extends EventTarget {
    videoWidth = dimensions.width;
    videoHeight = dimensions.height;
    duration = 8;
    preload = "";
    muted = false;
    playsInline = false;
    src = "";
    set currentTime(time: number) { seekTimes.push(time); if (!silent) queueMicrotask(() => this.dispatchEvent(new Event("seeked"))); }
    load() { if (this.src && !silent) queueMicrotask(() => this.dispatchEvent(new Event(failDecode ? "error" : "loadedmetadata"))); }
    pause() { paused++; }
    removeAttribute() { this.src = ""; }
}

beforeEach(() => {
    dimensions = { width: 4096, height: 2048 }; silent = false; failDecode = false;
    encoded = "data:image/jpeg;base64,anBlZw==";
    canvasSizes = []; seekTimes = []; createdImages = 0; paused = 0;
    Object.defineProperty(globalThis, "Image", { configurable: true, value: FakeImage });
    Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: (tag: string) => {
        if (tag === "video") return new FakeVideo();
        if (tag === "canvas") return { width: 0, height: 0, getContext: () => ({ fillStyle: "", fillRect() {}, drawImage() {} }), toDataURL(this: { width: number; height: number }, type: string) { expect(type).toBe("image/jpeg"); canvasSizes.push({ width: this.width, height: this.height }); return encoded; } };
        throw new Error(`意外元素：${tag}`);
    } } });
    remember(spyOn(images, "getImageBlob").mockImplementation(async () => png()));
    remember(spyOn(files, "getMediaBlob").mockResolvedValue(new Blob(["video"], { type: "video/mp4" })));
    remember(spyOn(images, "uploadImage").mockResolvedValue({ url: "blob:saved-image", storageKey: "image:persisted", width: 4096, height: 2048, bytes: 24, mimeType: "image/png" }));
    remember(spyOn(files, "uploadMediaFile").mockResolvedValue({ url: "blob:saved-video", storageKey: "video:persisted", bytes: 5, mimeType: "video/mp4" }));
    remember(spyOn(globalThis, "fetch").mockResolvedValue(new Response(png(), { headers: { "content-type": "image/png" } })));
    remember(spyOn(URL, "revokeObjectURL"));
});
afterEach(() => { for (const spy of spies.splice(0).reverse()) spy.mockRestore(); });
afterAll(() => { for (const [key, value] of globals) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); } });

test("图片读取 storageKey 中的真实字节并压为最长1024 JPEG，不传 blob URL", async () => {
    const result = await media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("image")], new AbortController().signal);
    expect(images.getImageBlob).toHaveBeenCalledWith("image:source-0");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(images.uploadImage).not.toHaveBeenCalled();
    expect(result.agentAttachments).toEqual([{ kind: "image", name: "image-0", visual: [{ dataUrl: encoded }] }]);
    expect(canvasSizes).toEqual([{ width: 1024, height: 512 }]);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result.agentAttachments)).not.toContain("blob:");
});

test("视频抽取4帧各带time，混合素材总帧受限且释放视频资源", async () => {
    const result = await media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("video"), attachment("image"), attachment("video", 1)], new AbortController().signal);
    expect(result.agentAttachments.map((item) => item.visual?.length)).toEqual([4, 1, 4]);
    expect(result.agentAttachments[0].visual?.map((frame) => frame.time)).toEqual([1, 3, 5, 7]);
    expect(seekTimes).toEqual([1, 3, 5, 7, 1, 3, 5, 7]);
    expect(paused).toBe(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
    expect(files.uploadMediaFile).not.toHaveBeenCalled();
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, Array.from({ length: 4 }, (_, i) => attachment("video", i)), new AbortController().signal)).rejects.toThrow("3 个");
});

test("生成模式只提供名称，既有 storageKey 直接复用且不解码", async () => {
    const refs = [attachment("image"), attachment("video"), attachment("audio")];
    const result = await media.prepareHomeAttachments({ ...DEFAULT_HOME_SETTINGS, kind: "video", videoMode: "reference" }, refs, new AbortController().signal);
    expect(result.attachments).toEqual(refs);
    expect(result.agentAttachments).toEqual(refs.map(({ kind, name }) => ({ kind, name })));
    expect(images.getImageBlob).not.toHaveBeenCalled();
    expect(files.getMediaBlob).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(createdImages).toBe(0);
});

test("缺少storageKey的输入先保存，图片和视频走各自持久化存储", async () => {
    const image = { ...attachment("image"), storageKey: undefined };
    const first = await media.prepareHomeAttachments({ ...DEFAULT_HOME_SETTINGS, kind: "image" }, [image], new AbortController().signal);
    expect(images.uploadImage).toHaveBeenCalledTimes(1);
    expect(first.attachments[0]).toMatchObject({ storageKey: "image:persisted", url: "blob:saved-image" });
    expect(first.agentAttachments[0].visual).toBeUndefined();
    remember(spyOn(globalThis, "fetch").mockResolvedValue(new Response(new Blob(["video"], { type: "video/mp4" }))));
    const second = await media.prepareHomeAttachments({ ...DEFAULT_HOME_SETTINGS, kind: "video" }, [{ ...attachment("video"), storageKey: undefined }], new AbortController().signal);
    expect(files.uploadMediaFile).toHaveBeenCalledWith(expect.any(Blob), "video");
    expect(second.attachments[0].storageKey).toBe("video:persisted");
});

test("音频明确拒绝，不能伪造理解内容", async () => {
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("audio")], new AbortController().signal)).rejects.toThrow("当前不支持音频分析");
    expect(files.getMediaBlob).not.toHaveBeenCalled();
});

test("像素预算在图片解码前检查，视频metadata超限也不抽帧", async () => {
    remember(spyOn(images, "getImageBlob").mockResolvedValue(png(16000, 16000)));
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("image")], new AbortController().signal)).rejects.toThrow("解码尺寸超过预算");
    expect(createdImages).toBe(0);
    dimensions = { width: 16000, height: 16000 };
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("video")], new AbortController().signal)).rejects.toThrow("解码尺寸超过预算");
    expect(seekTimes).toHaveLength(0);
    expect(paused).toBe(1);
});

test("压缩画面超1MiB、素材超100MiB、缺失文件都明确失败", async () => {
    encoded = "data:image/jpeg;base64," + "x".repeat(media.HOME_VISUAL_MAX_BYTES);
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("image")], new AbortController().signal)).rejects.toThrow("1 MiB");
    expect(canvasSizes).toHaveLength(4);
    const oversized = png();
    Object.defineProperty(oversized, "size", { value: media.HOME_MEDIA_MAX_BYTES + 1 });
    remember(spyOn(images, "getImageBlob").mockResolvedValue(oversized));
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("image")], new AbortController().signal)).rejects.toThrow("100 MiB");
    remember(spyOn(images, "getImageBlob").mockResolvedValue(null));
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("image")], new AbortController().signal)).rejects.toThrow("找不到素材");
});

test("读取URL检查 Content-Length，不下载超额素材", async () => {
    remember(spyOn(globalThis, "fetch").mockResolvedValue(new Response("oversized", { headers: { "content-length": String(media.HOME_MEDIA_MAX_BYTES + 1) } })));
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [{ ...attachment("image"), storageKey: undefined }], new AbortController().signal)).rejects.toThrow("100 MiB");
    expect(images.uploadImage).not.toHaveBeenCalled();
});

test("解码错误和取消都释放对象URL并停止后续上传", async () => {
    failDecode = true;
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("image")], new AbortController().signal)).rejects.toThrow("解码失败");
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    failDecode = false; silent = true;
    const controller = new AbortController();
    const pending = media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("video")], controller.signal);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    controller.abort("user-stop");
    await expect(pending).rejects.toThrow("用户停止");
    expect(files.uploadMediaFile).not.toHaveBeenCalled();
});

test("素材准备超时中断挂起解码，不让请求永久busy", async () => {
    silent = true;
    const original = globalThis.setTimeout;
    remember(spyOn(globalThis, "setTimeout").mockImplementation(((handler: TimerHandler) => original(handler, 0)) as typeof setTimeout));
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("video")], new AbortController().signal)).rejects.toThrow("超时");
    expect(paused).toBe(1);
});

test("混合素材总字节预算100MiB，达到上限立即停止后续解码", async () => {
    const blob = png();
    Object.defineProperty(blob, "size", { value: 60 * 1024 * 1024 });
    remember(spyOn(images, "getImageBlob").mockResolvedValue(blob));
    await expect(media.prepareHomeAttachments(DEFAULT_HOME_SETTINGS, [attachment("image"), attachment("image", 1)], new AbortController().signal)).rejects.toThrow("合计超过 100 MiB");
    expect(createdImages).toBe(1);
});

test("视频采样时间可追溯，非法时长拒绝", () => {
    expect(media.homeVideoSampleTimes(4)).toEqual([0.5, 1.5, 2.5, 3.5]);
    for (const value of [0, -1, Infinity, NaN]) expect(() => media.homeVideoSampleTimes(value)).toThrow("视频时长");
});
