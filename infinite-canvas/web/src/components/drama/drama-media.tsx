import { useEffect, useState } from "react";
import { Film, ImageOff, Music } from "lucide-react";

import { resolveMediaUrl } from "@/services/file-storage";
import { resolveImageUrl } from "@/services/image-storage";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { isPersistedDramaMedia, resolveDramaMediaUrl } from "@/services/api/drama-jobs";

/**
 * 漫剧里的媒体展示。
 *
 * 新媒体持久化到网关 /files；旧媒体仍兼容 IndexedDB（storageKey）。
 *
 * 注意图片有两个库：通用图片走 image 库（uploadImage），漫剧的镜头首帧和素材图
 * 走 media 库（uploadMediaFile）。只查 image 库会全程未命中，退回 fallback ——
 * 而 fallback 是上一次会话的 blob URL，刷新后已经失效，表现就是「图明明生成过却是空白」。
 * 所以两个库都试，命中即用。
 */
function useResolvedMedia(storageKey?: string, fallbackUrl?: string, kind: "image" | "media" = "image") {
    const config = useEffectiveConfig();
    const fallback = resolveDramaMediaUrl(config.baseUrl, fallbackUrl);
    const persisted = isPersistedDramaMedia(fallbackUrl, config.baseUrl);
    const [src, setSrc] = useState(fallback);
    useEffect(() => {
        let alive = true;
        setSrc(fallback);
        // 迁移后保留旧 storageKey，也必须优先显示服务端产物，不能被旧 blob 遮盖。
        if (!storageKey || persisted) return;
        const resolve = async () => {
            const primary = kind === "image" ? await resolveImageUrl(storageKey, "") : "";
            if (primary) return primary;
            return resolveMediaUrl(storageKey, "");
        };
        void resolve().then((resolved) => {
            // 共享 storageKey 缓存不能在单个预览卸载时 revoke。
            if (alive && resolved) setSrc(resolved);
        }).catch(() => undefined);
        return () => { alive = false; };
    }, [storageKey, kind, fallback, persisted]);
    return persisted ? fallback : src;
}

export function DramaImage({ storageKey, url, alt, className }: { storageKey?: string; url?: string; alt: string; className?: string }) {
    const src = useResolvedMedia(storageKey, url, "image");
    if (!src) {
        return (
            <div className={`flex items-center justify-center bg-muted text-muted-foreground/70 ${className || ""}`}>
                <ImageOff className="size-5" />
            </div>
        );
    }
    return <img src={src} alt={alt} className={`object-cover ${className || ""}`} loading="lazy" />;
}

export function DramaVideo({ storageKey, url, className, label }: { storageKey?: string; url?: string; className?: string; label: string }) {
    const src = useResolvedMedia(storageKey, url, "media");
    if (!src) {
        return (
            <div className={`flex items-center justify-center bg-muted text-muted-foreground/70 ${className || ""}`}>
                <Film className="size-5" />
            </div>
        );
    }
    return <video src={src} className={`bg-black object-contain ${className || ""}`} controls preload="metadata" aria-label={label} />;
}

export function DramaAudio({ storageKey, url, label }: { storageKey?: string; url?: string; label: string }) {
    const src = useResolvedMedia(storageKey, url, "media");
    if (!src) {
        return (
            <div className="flex h-9 items-center gap-2 rounded-md bg-muted px-2 text-[11px] text-muted-foreground/70">
                <Music className="size-3.5" />
                还没有音频
            </div>
        );
    }
    return <audio src={src} controls preload="metadata" className="h-9 w-full" aria-label={label} />;
}
