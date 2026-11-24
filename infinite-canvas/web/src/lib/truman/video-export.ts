import { applyAnimation, type CastTrack } from "@/lib/truman/animation";
import { renderBlockout, type BlockoutCamera, type BlockoutScene } from "@/lib/truman/blockout";
import { drawFrameToCanvas, type FrameStyle } from "@/lib/truman/canvas-frame";

/**
 * 把走位录成视频（WebM）。
 *
 * 用 canvas.captureStream + MediaRecorder，不引 ffmpeg.wasm（几十 MB 的下载）
 * 也不引 gif 编码库。代价是输出 WebM 而不是 MP4 —— 浏览器原生就能录、能播，
 * 剪辑软件也都吃得下，对「给导演看走位」这个用途足够。
 *
 * **必须是实时录制，不能快推。** 这一版踩过一次：一开始用「画一帧 → rAF →
 * 画下一帧」尽快跑完 120 帧，结果 5 秒的走位录出来只有 2.5 秒 ——
 * MediaRecorder 给每帧盖的是**真实时钟**时间戳，不管你画得多快，
 * 音视频时长只等于录制实际花的时间。要得到正确时长只有两条路：
 * 按真实时间喂帧，或者换 WebCodecs 自己写时间戳再 mux（要额外几十 KB 的 muxer）。
 * 这里选前者：录制耗时 = 视频长度，界面上给进度百分比，用户能预期要等多久。
 *
 * 也因此不能用「帧序号 ÷ fps」当作动画时间，必须用录制实际经过的时间 ——
 * 机器一慢，rAF 就只有 30fps，用理想帧号算会让走位比视频跑得快。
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

/** 采帧率。浏览器自动采样用这个值；也决定每帧的时间粒度。 */
const FPS = 30;

/**
 * MediaRecorder 支持的容器里挑一个。
 *
 * 顺序上 vp8 在 vp9 之前：实测同一台机器录 960×540，
 * vp9 只有约 17fps（编码跟不上 30fps 的采帧，成片明显卡顿），
 * vp8 能稳定在 30fps。白模画面是纯色块、没有渐变细节，
 * vp8 的压缩损失在这里几乎看不出来，换帧率更划算。
 */
function pickMimeType(): { mimeType: string; extension: string } {
    const candidates: Array<{ mimeType: string; extension: string }> = [
        { mimeType: "video/webm;codecs=vp8", extension: "webm" },
        { mimeType: "video/webm;codecs=vp9", extension: "webm" },
        { mimeType: "video/webm", extension: "webm" },
        { mimeType: "video/mp4", extension: "mp4" },
    ];
    for (const candidate of candidates) {
        if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(candidate.mimeType)) return candidate;
    }
    return { mimeType: "", extension: "webm" };
}

/** 浏览器是否具备录制能力（老 Safari / 某些内嵌 WebView 没有）。 */
export function canRecordVideo() {
    return typeof MediaRecorder !== "undefined" && typeof HTMLCanvasElement !== "undefined" && typeof HTMLCanvasElement.prototype.captureStream === "function";
}

/**
 * 按真实时间逐帧录制，保证输出时长等于时间轴长度。
 *
 * 时间取 `performance.now()` 的实际经过值，不用「帧序号 ÷ fps」：
 * 机器慢的时候 rAF 只有 30fps，按理想帧号算会让走位比视频跑得快
 * （5 秒的片子 2 秒就播完了）。
 *
 * 采帧方式用 `captureStream(FPS)` 让浏览器自动按固定帧率采样，
 * 而不是 `captureStream(0)` + 手动 `requestFrame`。后者看起来更可控，
 * 实测会丢帧：录制跑了 4.96 秒，成片只有 4.84 秒 —— 手动推的帧和
 * 编码器的时间戳对不齐，末尾几帧被封口时丢掉。交给浏览器采样，
 * 时间戳由它自己管，时长就准了。
 */
export async function recordBlockoutVideo(options: ExportOptions, onProgress?: (ratio: number) => void): Promise<{ blob: Blob; extension: string }> {
    const { scene, tracks, camera, aspect, duration, scale, style } = options;
    const { mimeType, extension } = pickMimeType();
    // 末帧要停留一小段才被封口，录制总时长多给一点。
    const tail = 0.15;

    const canvas = document.createElement("canvas");
    // 先画第一帧把画布尺寸定下来，captureStream 会沿用这个尺寸。
    const first = renderBlockout(applyAnimation(scene, tracks, 0), camera, aspect, { accent: style.accent });
    drawFrameToCanvas(canvas, first, style, scale);

    const stream = canvas.captureStream(FPS);
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
    };
    const finished = new Promise<void>((resolve, reject) => {
        recorder.onstop = () => resolve();
        recorder.onerror = () => reject(new Error("录制失败"));
    });

    const renderFrame = (time: number) => {
        // 超过片长后不再推进时间，末帧停住等封口。
        const render = renderBlockout(applyAnimation(scene, tracks, Math.min(time, duration)), camera, aspect, { accent: style.accent });
        drawFrameToCanvas(canvas, render, style, scale);
    };

    recorder.start();
    const startedAt = performance.now();
    try {
        await new Promise<void>((resolve) => {
            const step = () => {
                const elapsed = (performance.now() - startedAt) / 1000;
                renderFrame(elapsed);
                onProgress?.(Math.min(1, elapsed / duration));
                if (elapsed >= duration + tail) {
                    onProgress?.(1);
                    resolve();
                    return;
                }
                requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
        });
    } finally {
        recorder.stop();
        stream.getTracks().forEach((item) => item.stop());
    }
    await finished;
    return { blob: new Blob(chunks, { type: mimeType || "video/webm" }), extension };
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
