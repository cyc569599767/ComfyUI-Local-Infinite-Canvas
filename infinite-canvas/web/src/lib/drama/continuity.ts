import type { DramaProject, DramaShot } from "@/services/api/drama";

/** Only offer continuity transfer between adjacent shots in the same scene and cast. */
export function previousContinuityShot(project: Pick<DramaProject, "shots">, shot: DramaShot): DramaShot | undefined {
    const ordered = project.shots.filter((item) => item.chapterId === shot.chapterId).slice().sort((a, b) => a.seq - b.seq);
    const index = ordered.findIndex((item) => item.id === shot.id);
    if (index < 1) return undefined;
    const previous = ordered[index - 1];
    const cast = (item: DramaShot) => [...new Set(item.refs?.characters || [])].sort().join("\u0000");
    if (previous.seq >= shot.seq || !shot.refs?.scene || previous.refs?.scene !== shot.refs.scene || cast(previous) !== cast(shot)) return undefined;
    return previous;
}

/** Match the merge outPoint, not an extra generated tail beyond the requested duration. */
export function continuityCutTime(shot: DramaShot) {
    if (!Number.isFinite(shot.duration) || shot.duration <= 0) throw new Error("上一镜时长无效，不能定位成片剪切点");
    return Math.max(0, shot.duration - 0.001);
}

export async function fullShotDuration(shot: DramaShot, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const { getMediaBlob } = await import("@/services/file-storage");
    const { useConfigStore } = await import("@/stores/use-config-store");
    const { resolveDramaMediaUrl } = await import("@/services/api/drama-jobs");
    let source = resolveDramaMediaUrl(useConfigStore.getState().config.baseUrl, shot.videoUrl);
    const gatewayFile = Boolean(shot.videoUrl?.startsWith("/files/"));
    let ownedUrl = "";
    const video = document.createElement("video");
    try {
        if (shot.videoStorageKey && !gatewayFile) {
            const blob = await getMediaBlob(shot.videoStorageKey);
            if (!blob) throw new Error(`镜头「${shot.title}」视频文件缺失`);
            ownedUrl = URL.createObjectURL(blob);
            source = ownedUrl;
        }
        if (!source) throw new Error(`镜头「${shot.title}」没有视频`);
        return await new Promise<number>((resolve, reject) => {
            const finish = (error?: Error) => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", abort);
                video.onloadedmetadata = null;
                video.onerror = null;
                if (error) reject(error);
                else if (!Number.isFinite(video.duration) || video.duration <= 0) reject(new Error("视频真实时长无效，不能静默裁切"));
                else resolve(video.duration);
            };
            const abort = () => finish(new DOMException("已停止读取视频时长", "AbortError"));
            const timer = setTimeout(() => finish(new Error("读取视频时长超时")), 15000);
            video.onloadedmetadata = () => finish();
            video.onerror = () => finish(new Error(`镜头「${shot.title}」视频元数据读取失败`));
            signal?.addEventListener("abort", abort, { once: true });
            if (signal?.aborted) return abort();
            video.preload = "metadata";
            video.src = source;
            video.load();
        });
    } finally {
        video.removeAttribute("src");
        video.load();
        if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    }
}

export async function takePreviousCutFrame(project: Pick<DramaProject, "shots">, shot: DramaShot, options: { fullClip?: boolean } = {}) {
    const previous = previousContinuityShot(project, shot);
    if (!previous) throw new Error("仅支持同章节、同场景、同人物的相邻镜头；转场请使用原出图方式");
    if (!previous.videoStorageKey && !previous.videoUrl) throw new Error("上一镜还没有视频，请先完成上一镜");
    const time = continuityCutTime(previous);
    const { getMediaBlob, uploadMediaFile } = await import("@/services/file-storage");
    const { captureVideoFrame } = await import("@/lib/canvas/canvas-video-frame");
    const { useConfigStore } = await import("@/stores/use-config-store");
    const { resolveDramaMediaUrl } = await import("@/services/api/drama-jobs");
    let source = resolveDramaMediaUrl(useConfigStore.getState().config.baseUrl, previous.videoUrl);
    const gatewayFile = Boolean(previous.videoUrl?.startsWith("/files/"));
    let ownedUrl = "";
    try {
        if (previous.videoStorageKey && !gatewayFile) {
            const blob = await getMediaBlob(previous.videoStorageKey);
            if (!blob) throw new Error("上一镜视频文件缺失，请恢复视频后再接力");
            ownedUrl = URL.createObjectURL(blob);
            source = ownedUrl;
        }
        const frame = await captureVideoFrame(source, options.fullClip ? "last" : "current", time);
        const media = await uploadMediaFile(frame, "drama-continuity");
        return { url: media.url, storageKey: media.storageKey, previousShotId: previous.id, cutTime: options.fullClip ? "last" as const : time };
    } finally {
        if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    }
}
