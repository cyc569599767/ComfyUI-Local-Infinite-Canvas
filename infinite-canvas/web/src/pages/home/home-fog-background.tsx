import { useEffect, useRef } from "react";

// 首页背景：点阵雾 + logo 遮罩水印。
// 移植自 Toonflow 的 bg.vue（纯 Canvas 2D，无第三方依赖）：
// 点阵按固定间距铺满可视区，三条正弦雾带随时间横向流动，鼠标附近提亮；
// logo 的 alpha 通道被采样成「ink / halo」两张掩膜，落在遮罩内的点会被抑暗（ink）
// 或外发光（halo），于是水印是从雾里「长」出来的，而不是叠一张半透明图。
// 全部写入一块 1/2 分辨率的离屏掩膜后一次性 drawImage，避免逐点 fillRect。

type FogPoint = { x: number; y: number; nx: number; ny: number; ink: number; halo: number; variation: number; pixelIndex: number };
type LogoMask = { pixels: Uint8ClampedArray; halo: Uint8ClampedArray };

const MASK_SIZE = 320;
const FOG_PIXEL_SIZE = 2;
const STEP = 6;

export function HomeFogBackground({ scrollTop }: { scrollTop: number }) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const scrollTopRef = useRef(scrollTop);
    const onScrollRef = useRef<(value: number) => void>(() => {});
    scrollTopRef.current = scrollTop;

    useEffect(() => {
        const canvas = canvasRef.current;
        const parent = canvas?.parentElement;
        if (!canvas || !parent) return;
        const context = canvas.getContext("2d");
        if (!context) return;
        const fogLayer = document.createElement("canvas");
        const fogContext = fogLayer.getContext("2d");
        if (!fogContext) return;

        const events = new AbortController();
        const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
        const pointer = { x: -1000, y: -1000, targetX: -1000, targetY: -1000, strength: 0, targetStrength: 0 };
        let logo: LogoMask | undefined;
        let points: FogPoint[] = [];
        let fogPixels: ImageData | undefined;
        let image: HTMLImageElement | undefined;
        let animationFrame = 0;
        let elapsed = 9;
        let lastFrame = 0;
        let width = 0;
        let height = 0;
        let pixelRatio = 1;
        let inkColor = "";

        function sampleLogo(source: HTMLImageElement): LogoMask | undefined {
            const mask = document.createElement("canvas");
            mask.width = mask.height = MASK_SIZE;
            const maskContext = mask.getContext("2d", { willReadFrequently: true });
            if (!maskContext) return;
            maskContext.drawImage(source, 0, 0, MASK_SIZE, MASK_SIZE);
            let pixels = maskContext.getImageData(0, 0, MASK_SIZE, MASK_SIZE).data;
            // 先量出图形实际占用的包围盒，再等比放大居中，避免 logo 自带留白把水印缩小。
            let left = MASK_SIZE;
            let top = MASK_SIZE;
            let right = 0;
            let bottom = 0;
            for (let y = 0; y < MASK_SIZE; y++) {
                for (let x = 0; x < MASK_SIZE; x++) {
                    if (pixels[(y * MASK_SIZE + x) * 4 + 3]! < 96) continue;
                    left = Math.min(left, x);
                    top = Math.min(top, y);
                    right = Math.max(right, x);
                    bottom = Math.max(bottom, y);
                }
            }
            if (right < left || bottom < top) return;
            const spanX = right - left + 1;
            const spanY = bottom - top + 1;
            const scale = Math.min((MASK_SIZE - 44) / spanX, (MASK_SIZE - 44) / spanY);
            const logoWidth = spanX * scale;
            const logoHeight = spanY * scale;
            maskContext.clearRect(0, 0, MASK_SIZE, MASK_SIZE);
            maskContext.drawImage(
                source,
                (left / MASK_SIZE) * source.naturalWidth,
                (top / MASK_SIZE) * source.naturalHeight,
                (spanX / MASK_SIZE) * source.naturalWidth,
                (spanY / MASK_SIZE) * source.naturalHeight,
                (MASK_SIZE - logoWidth) / 2,
                (MASK_SIZE - logoHeight) / 2,
                logoWidth,
                logoHeight,
            );
            pixels = maskContext.getImageData(0, 0, MASK_SIZE, MASK_SIZE).data;
            const blurred = document.createElement("canvas");
            blurred.width = blurred.height = MASK_SIZE;
            const blurredContext = blurred.getContext("2d");
            if (!blurredContext) return;
            blurredContext.filter = "blur(7px)";
            blurredContext.drawImage(mask, 0, 0);
            return { pixels, halo: blurredContext.getImageData(0, 0, MASK_SIZE, MASK_SIZE).data };
        }

        function updateScrollPoints() {
            if (!logo || !width || !height) return;
            const logoSize = Math.min(height * 0.86, width * 0.82, 560);
            const logoX = width * (width < 600 ? 0.53 : 0.76);
            const logoY = height * 0.45;
            for (const point of points) {
                const contentY = point.y + scrollTopRef.current;
                point.ny = contentY / height;
                const maskX = Math.floor(((point.x - logoX) / logoSize) * MASK_SIZE + MASK_SIZE / 2);
                const maskY = Math.floor(((contentY - logoY) / logoSize) * MASK_SIZE + MASK_SIZE / 2);
                const index = (maskY * MASK_SIZE + maskX) * 4 + 3;
                const inMask = maskX >= 0 && maskX < MASK_SIZE && maskY >= 0 && maskY < MASK_SIZE;
                point.ink = inMask ? logo.pixels[index]! / 255 : 0;
                point.halo = inMask ? logo.halo[index]! / 255 : 0;
            }
        }

        function draw() {
            if (!fogContext || !fogPixels || !width || !height) return;
            context!.clearRect(0, 0, width, height);
            const time = elapsed * 0.7;
            const radius = width < 600 ? 78 : 112;
            let columnX = -1;
            let waveA = 0;
            let waveB = 0;
            let waveC = 0;
            let bandWidth = 0;
            let modulation = 0;
            for (const { x, y, nx, ny, ink, halo, variation, pixelIndex } of points) {
                if (ink > 0.65) {
                    fogPixels.data[pixelIndex] = ink * 0.32 * 255;
                    continue;
                }
                // 同一列的雾带参数一致，按列缓存，省掉逐点三角函数。
                if (x !== columnX) {
                    columnX = x;
                    const flowX = 0.7 - nx;
                    const amplitude = 0.08 + Math.abs(flowX) * 0.09;
                    waveA = 0.46 + Math.sin(nx * 7.5 - time) * amplitude + Math.sin(nx * 15 + time * 0.7) * 0.018;
                    waveB = 0.61 + Math.sin(nx * 6.3 - time * 0.79 + 1.7) * amplitude;
                    waveC = 0.24 + Math.sin(nx * 8.1 + time * 0.63 + 3.1) * amplitude;
                    bandWidth = 0.036 + Math.max(0, flowX) * 0.032;
                    modulation = 0.65 + Math.sin(nx * 15 - time * 1.3) * 0.35;
                }
                const fog =
                    ny < 1
                        ? Math.exp(-(((ny - waveA) / bandWidth) ** 2)) * 0.77 + Math.exp(-(((ny - waveB) / bandWidth) ** 2)) * 0.53 + Math.exp(-(((ny - waveC) / (bandWidth * 0.8)) ** 2)) * 0.42
                        : 0;
                const haloStrength = Math.min(1, halo * 2.4) * (0.77 + Math.sin(elapsed * 0.34 * 1.9 + nx * 10 - ny * 6) * 0.12);
                const hover = pointer.strength > 0.001 ? Math.max(0, 1 - Math.hypot(x - pointer.x, y - pointer.y) / radius) ** 2 * pointer.strength : 0;
                const mist = Math.min(1, fog * modulation);
                const size = Math.min(FOG_PIXEL_SIZE, (0.55 + STEP * (mist * 0.49 + haloStrength * 0.75 + hover * 0.47)) * variation);
                fogPixels.data[pixelIndex] =
                    Math.min(0.95, (ny < 1 ? 0.08 : 0) + mist * 0.3 + haloStrength * 1.1 + hover * 0.2) * (1 - ink) * Math.min(1, (size / FOG_PIXEL_SIZE) ** 2) * 255;
            }
            fogContext.putImageData(fogPixels, 0, 0);
            context!.drawImage(fogLayer, 0, 0, fogLayer.width * FOG_PIXEL_SIZE, fogLayer.height * FOG_PIXEL_SIZE);
            // 点阵本身是灰度，用 source-in 一次性染成当前主题的文字色。
            context!.globalCompositeOperation = "source-in";
            context!.fillStyle = inkColor;
            context!.fillRect(0, 0, width, height);
            context!.globalCompositeOperation = "source-over";
        }

        function tick(timestamp: number) {
            animationFrame = 0;
            if (events.signal.aborted || document.hidden || reducedMotion.matches || !width || !height) return;
            if (!lastFrame || timestamp - lastFrame >= 1000 / 30) {
                elapsed += lastFrame ? Math.min((timestamp - lastFrame) / 1000, 0.07) : 0;
                lastFrame = timestamp;
                pointer.x += (pointer.targetX - pointer.x) * 0.22;
                pointer.y += (pointer.targetY - pointer.y) * 0.22;
                pointer.strength += (pointer.targetStrength - pointer.strength) * 0.18;
                draw();
            }
            animationFrame = requestAnimationFrame(tick);
        }

        function syncAnimation() {
            cancelAnimationFrame(animationFrame);
            animationFrame = 0;
            lastFrame = 0;
            draw();
            if (logo && width && height && !document.hidden && !reducedMotion.matches && !events.signal.aborted) animationFrame = requestAnimationFrame(tick);
        }

        function resize() {
            if (!canvas || !logo) return;
            width = canvas.clientWidth;
            height = canvas.clientHeight;
            if (!width || !height) return syncAnimation();
            pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
            canvas.width = Math.round(width * pixelRatio);
            canvas.height = Math.round(height * pixelRatio);
            context!.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
            context!.imageSmoothingEnabled = false;
            fogLayer.width = Math.ceil(width / FOG_PIXEL_SIZE);
            fogLayer.height = Math.ceil(height / FOG_PIXEL_SIZE);
            fogPixels = fogContext!.createImageData(fogLayer.width, fogLayer.height);
            // 颗粒和点距都按 CSS 像素固定，点数随可视面积变化，避免窗口大小改变疏密。
            points = [];
            for (let x = STEP / 2; x < width; x += STEP) {
                for (let y = STEP / 2; y < height; y += STEP) {
                    const seed = Math.sin(x * 18.23 + y * 73.17) * 43758.55;
                    points.push({
                        x,
                        y,
                        nx: x / width,
                        ny: y / height,
                        ink: 0,
                        halo: 0,
                        variation: 0.82 + (seed - Math.floor(seed)) * 0.18,
                        pixelIndex: (Math.floor(y / FOG_PIXEL_SIZE) * fogLayer.width + Math.floor(x / FOG_PIXEL_SIZE)) * 4 + 3,
                    });
                }
            }
            updateScrollPoints();
            syncAnimation();
        }

        function updateColor() {
            if (!canvas) return;
            const color = getComputedStyle(canvas).color;
            if (color === inkColor) return;
            inkColor = color;
            draw();
        }

        const options = { passive: true, signal: events.signal } as AddEventListenerOptions;
        // 滚动只挪动 logo 遮罩的取样点，重算后立刻重绘一帧，不重启动画循环。
        onScrollRef.current = () => {
            updateScrollPoints();
            draw();
        };
        updateColor();
        image = new Image();
        image.onload = () => {
            if (events.signal.aborted || !image) return;
            logo = sampleLogo(image);
            resize();
        };
        image.src = "/logo.svg";
        const resizeObserver = new ResizeObserver(resize);
        resizeObserver.observe(canvas);
        const themeObserver = new MutationObserver(updateColor);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
        parent.addEventListener(
            "pointermove",
            (event) => {
                if (event.pointerType === "touch" || reducedMotion.matches) return;
                const bounds = canvas.getBoundingClientRect();
                pointer.targetX = event.clientX - bounds.left;
                pointer.targetY = event.clientY - bounds.top;
                pointer.targetStrength = +(pointer.targetX >= 0 && pointer.targetX <= bounds.width && pointer.targetY >= 0 && pointer.targetY <= bounds.height);
                if (pointer.strength < 0.01) {
                    pointer.x = pointer.targetX;
                    pointer.y = pointer.targetY;
                }
            },
            options,
        );
        const releasePointer = () => {
            pointer.targetStrength = 0;
        };
        parent.addEventListener("pointerleave", releasePointer, options);
        window.addEventListener("blur", releasePointer, options);
        document.addEventListener("visibilitychange", syncAnimation, options);
        reducedMotion.addEventListener(
            "change",
            () => {
                pointer.strength = pointer.targetStrength = 0;
                syncAnimation();
            },
            options,
        );

        return () => {
            events.abort();
            cancelAnimationFrame(animationFrame);
            resizeObserver.disconnect();
            themeObserver.disconnect();
            if (image) image.onload = null;
        };
    }, []);

    // 滚动只影响 logo 遮罩的取样位置，重算后立即重绘一帧，不重启动画循环。
    useEffect(() => {
        onScrollRef.current(scrollTop);
    }, [scrollTop]);

    return <canvas ref={canvasRef} className="pointer-events-none block h-full w-full text-stone-900 opacity-60 dark:text-stone-100" aria-hidden="true" />;
}
