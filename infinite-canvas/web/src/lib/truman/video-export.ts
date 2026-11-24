import { Muxer, ArrayBufferTarget } from "mp4-muxer";

import { applyAnimation, type CastTrack } from "@/lib/truman/animation";
import { renderBlockout, type BlockoutCamera, type BlockoutScene } from "@/lib/truman/blockout";
import { drawFrameToCanvas, type FrameStyle } from "@/lib/truman/canvas-frame";

/**
 * 把走位录成视频（MP4 / H.264）。
 *
 * ## 为什么最终没用 MediaRecorder
 *
 * MediaRecorder 是「录屏」语义：每帧的时间戳由**墙钟**决定，画多快都只等于
 * 实际花的时间。这条路试过三代，都卡在同一个地方：
 *
 * 1. rAF 尽快跑完 → 5 秒的走位录成 2.49 秒（墙钟只过了那么久）。
 * 2. `captureStream(FPS)` 按墙钟喂帧 → 时长对了，但 H.264 编码比 VP8 慢，
 *    排不过来时浏览器按墙钟**丢帧**，实测只有 13.4fps，画面卡顿。
 * 3. `captureStream(0)` + 手动 `requestFrame` → 帧数够了（150 帧），
 *    但时间戳仍是墙钟值（0.0078 / 0.0956 / 0.3292…），
 *    6.84 秒的片子对不上 5 秒的走位。
 *
 * 根因是 MediaRecorder 不给你控制时间戳。要固定帧率只能自己编码、自己封装。
 *
 * ## 现在的做法
 *
 * WebCodecs（`VideoEncoder`）逐帧编码 → `mp4-muxer` 封装成 MP4。
 * 时间戳自己写（`index × 1e6 / fps` 微秒），所以**成片严格等于
 * 帧数 ÷ fps**，与机器快慢、编码耗时都无关。编码器内部有队列，
 * 慢的时候靠 `encodeQueueSize` 反压，不会丢帧。
 *
 * 体积上也更好：同一段 5 秒的走位，MediaRecorder 出 131KB，
 * WebCodecs 这条路在同样码率下更小（关键帧间隔可控）。
 *
 * ## 能力回落
 *
 * WebCodecs 需要安全上下文（https 或 localhost）。本地开发是 localhost 没问题，
 * 但如果被部署到 http 的局域网地址，`VideoEncoder` 会是 undefined ——
 * 这时回落到 MediaRecorder（能出片，只是帧率不保证）。
 * `canRecordVideo()` 会如实反映两条路都不可用的情况。
 */

export type ExportOptions = {
    scene: BlockoutScene;
    tracks: CastTrack[];
    camera: BlockoutCamera;
    aspect: string;
    /** 录制时长（秒）。 */
    duration: number;
    /** 输出像素比例：渲染基准是长边 320，3 倍约等于 960 宽。 */
    scale: number;
    style: FrameStyle;
};

/** 采帧率。成片时长 = 帧数 ÷ 这个值。 */
const FPS = 30;

/**
 * 目标码率（bit/s）。
 *
 * 白模是纯色块加大面积平涂，压缩率很高，2.5 Mbps 在 960×540 下已经很干净。
 * 给太高只是白白撑大文件 —— 这类画面没有细节值得更多码率。
 */
const BITRATE = 2_500_000;

/** 关键帧间隔（帧）。1 秒一个关键帧：拖进度条时能快速定位，又不至于太大。 */
const KEYFRAME_INTERVAL = FPS;

/** MP4 容器里可用的 H.264 档位，从好到差。 */
const AVC_CODECS = ["avc1.640028", "avc1.4D401F", "avc1.42E01E"];

export type RecordResult = { blob: Blob; extension: string };

/** 浏览器是否具备导出视频的能力。 */
export function canRecordVideo() {
    if (typeof document === "undefined") return false;
    const hasWebCodecs = typeof VideoEncoder !== "undefined";
    const hasRecorder = typeof MediaRecorder !== "undefined" && typeof HTMLCanvasElement !== "undefined" && typeof HTMLCanvasElement.prototype.captureStream === "function";
    return hasWebCodecs || hasRecorder;
}

/** 浏览器支持的第一个 H.264 档位；都不支持返回 null。 */
async function pickAvcCodec(width: number, height: number): Promise<string | null> {
    if (typeof VideoEncoder === "undefined") return null;
    for (const codec of AVC_CODECS) {
        try {
            const support = await VideoEncoder.isConfigSupported({ codec, width, height, bitrate: BITRATE, framerate: FPS });
            if (support.supported) return codec;
        } catch {
            // 该档位不被支持，试下一个。
        }
    }
    return null;
}

/**
 * 按 scale 算输出尺寸。
 *
 * **必须取偶**：H.264 用 4:2:0 色度抽样（`yuv420p`），宽高是奇数时编码器会
 * 直接拒绝，报一个和尺寸毫无关系的错误（`incompatible configuration`）。
 * 320 是渲染基准长边，乘 scale 后再向最近的偶数取整。
 */
export function outputSize(aspect: string, scale: number) {
    const [rawW, rawH] = aspect.split(":").map(Number);
    const ratio = rawW && rawH ? rawW / rawH : 16 / 9;
    const long = Math.round(320 * scale);
    const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
    return ratio >= 1 ? { width: even(long), height: even(long / ratio) } : { width: even(long * ratio), height: even(long) };
}

/** 成片总帧数：时长 × 帧率，向最近帧取整。 */
export function frameCount(duration: number): number {
    return Math.max(1, Math.round(duration * FPS));
}

/** 采帧率，导出与测试共用同一个值。 */
export const EXPORT_FPS = FPS;

/**
 * 用 WebCodecs 逐帧编码，得到严格固定帧率的 MP4。
 *
 * 每帧时间戳自己算（`index × 1e6 / fps` 微秒），所以时长精确等于
 * 帧数 ÷ fps，不受编码耗时影响。
 */
async function encodeWithWebCodecs(options: ExportOptions, codec: string, onProgress?: (ratio: number) => void): Promise<RecordResult> {
    const { scene, tracks, camera, aspect, duration, scale, style } = options;
    const { width, height } = outputSize(aspect, scale);
    const totalFrames = frameCount(duration);
    // 微秒。整数运算避免浮点累积误差（length 里 30 帧差一微秒会累积成几毫秒）。
    const frameDuration = 1_000_000 / FPS;

    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("拿不到 2D 上下文，无法导出视频");

    const muxer = new Muxer({
        target: new ArrayBufferTarget(),
        video: { codec: "avc", width, height, frameRate: FPS },
        // in-memory 会把整个文件先攒在内存里再写 moov，得到的 MP4 可以直接播放
        // （fragmented 输出很多播放器不认，剪辑软件导入也麻烦）。
        fastStart: "in-memory",
    });

    let encodeError: Error | null = null;
    const encoder = new VideoEncoder({
        output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
        error: (error) => {
            encodeError = error instanceof Error ? error : new Error(String(error));
        },
    });
    encoder.configure({ codec, width, height, bitrate: BITRATE, framerate: FPS, latencyMode: "quality" });

    try {
        for (let index = 0; index < totalFrames; index++) {
            if (encodeError) throw encodeError;
            // 动画时间用帧号：这是「固定帧率」的全部意义 ——
            // 用墙钟的话机器一卡，走位就跳到后面去了。
            const time = index / FPS;
            const render = renderBlockout(applyAnimation(scene, tracks, time), camera, aspect, { accent: style.accent });
            drawFrameToCanvas(canvas, render, style, scale);

            const frame = new VideoFrame(canvas, {
                timestamp: Math.round(index * frameDuration),
                duration: Math.round(frameDuration),
            });
            try {
                encoder.encode(frame, { keyFrame: index % KEYFRAME_INTERVAL === 0 });
            } finally {
                // VideoFrame 占的是 GPU/系统内存，必须显式关掉，
                // 否则长片会一直涨到爆内存（几十帧就够撑爆标签页）。
                frame.close();
            }

            onProgress?.((index + 1) / totalFrames);

            // 反压：编码器队列排太多就等一等。不等的话内存会堆满未编码帧，
            // 表现是先快后卡、最后抛内存错误。
            while (encoder.encodeQueueSize > 8) {
                await new Promise((resolve) => setTimeout(resolve, 4));
                if (encodeError) throw encodeError;
            }
        }
        await encoder.flush();
        if (encodeError) throw encodeError;
        muxer.finalize();
        const buffer = muxer.target.buffer;
        if (!buffer) throw new Error("MP4 封装失败：没有产生数据");
        onProgress?.(1);
        return { blob: new Blob([buffer], { type: "video/mp4" }), extension: "mp4" };
    } finally {
        if (encoder.state !== "closed") encoder.close();
    }
}

/**
 * 回落到 MediaRecorder 录制（WebCodecs 不可用时）。
 *
 * 这条路的帧率不保证 —— MediaRecorder 的时间戳由墙钟决定，
 * 编码慢时会丢帧。但没有它的话，http 局域网部署下完全导不出视频。
 * 时长按墙钟走，至少成片能播、走位速度是对的。
 */
async function recordWithMediaRecorder(options: ExportOptions, onProgress?: (ratio: number) => void): Promise<RecordResult> {
    const { scene, tracks, camera, aspect, duration, scale, style } = options;
    const totalFrames = frameCount(duration);

    const canvas = document.createElement("canvas");
    const first = renderBlockout(applyAnimation(scene, tracks, 0), camera, aspect, { accent: style.accent });
    drawFrameToCanvas(canvas, first, style, scale);

    const mimeType = ["video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm"].find((item) => MediaRecorder.isTypeSupported(item)) || "";
    const stream = canvas.captureStream(0);
    const videoTrack = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined;
    if (!videoTrack) throw new Error("canvas 没有产生视频轨");

    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
    };
    const finished = new Promise<void>((resolve, reject) => {
        recorder.onstop = () => resolve();
        recorder.onerror = () => reject(new Error("录制失败"));
    });

    recorder.start();
    try {
        for (let index = 0; index < totalFrames; index++) {
            const render = renderBlockout(applyAnimation(scene, tracks, index / FPS), camera, aspect, { accent: style.accent });
            drawFrameToCanvas(canvas, render, style, scale);
            videoTrack.requestFrame();
            onProgress?.((index + 1) / totalFrames);
            await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
        }
        // 末帧停一小会才被封口，否则最后一帧会被丢掉。
        await new Promise((resolve) => setTimeout(resolve, 120));
    } finally {
        recorder.stop();
        stream.getTracks().forEach((item) => item.stop());
    }
    await finished;
    onProgress?.(1);
    return { blob: new Blob(chunks, { type: mimeType || "video/webm" }), extension: "webm" };
}

/**
 * 导出走位视频。优先 WebCodecs + MP4，不可用时回落 MediaRecorder + WebM。
 */
export async function recordBlockoutVideo(options: ExportOptions, onProgress?: (ratio: number) => void): Promise<RecordResult> {
    const { aspect, scale } = options;
    const { width, height } = outputSize(aspect, scale);
    const codec = await pickAvcCodec(width, height);
    if (codec) return encodeWithWebCodecs(options, codec, onProgress);
    return recordWithMediaRecorder(options, onProgress);
}

/** 触发浏览器下载。 */
export function downloadBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    // 立刻 revoke 会让部分浏览器取消下载，等一拍再释放。
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
