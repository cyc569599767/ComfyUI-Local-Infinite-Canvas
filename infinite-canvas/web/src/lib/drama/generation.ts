import { nanoid } from "nanoid";

import { dataUrlToFile } from "@/lib/image-utils";
import { LOCAL_GATEWAY_BASE_URL, LOCAL_GATEWAY_CHANNEL_ID, LOCAL_GATEWAY_MODELS, isLocalGatewayUrl } from "@/constant/app-mode";
import { channelModelOf, encodeChannelModel, decodeChannelModel, defaultConfig, resolveModelRequestConfig, type AiConfig, type ChannelModel } from "@/stores/use-config-store";
import { resolveVideoWorkflowMode } from "@/lib/canvas/video-model-mode";
import { VIDEO_SECONDS_MIN, VIDEO_SECONDS_MAX } from "@/lib/media-size";
import { getImageBlob, imageToDataUrl, resolveImageUrl } from "@/services/image-storage";
import { getMediaBlob, resolveMediaUrl, uploadMediaFile } from "@/services/file-storage";
import { requestEdit, requestGeneration } from "@/services/api/image";
import { createVideoMergeTask, createVideoGenerationTask, ensureVideoTaskSupport, storeGeneratedVideo, waitForVideoGenerationTask } from "@/services/api/video";
import { generateCanvasAudio, storeGeneratedAudio } from "@/services/api/audio";
import type { ReferenceImage } from "@/types/image";
import { formatH3Prompt, type DramaAsset, type DramaProject, type DramaShot, type DramaVideoTask } from "@/services/api/drama";

/**
 * 漫剧的媒体生产：一镜一图一视频、素材出图/出声、成片拼接。
 *
 * 全部走本地网关：漫剧是批量生产（几十上百镜），走云端等于把成本乘上镜数；
 * 而且本地模型才能保证同一角色跨镜不漂移。
 */
export type DramaMedia = { url: string; storageKey: string };

function pickModel(config: AiConfig, capability: "image" | "video" | "audio", preferred?: string): ChannelModel {
    const name = decodeChannelModel(preferred || "")?.model || preferred;
    const local = config.channels.filter((channel) => isLocalGatewayUrl(channel.baseUrl)).flatMap((channel) => channel.models);
    const exact = name ? local.find((model) => model.name === name) || LOCAL_GATEWAY_MODELS.find((model) => model.name === name) : undefined;
    if (name && (!exact || exact.capability !== capability)) throw new Error(`本地网关没有可用的 ${capability} 模型「${name}」，请重新选择模型`);
    const model: ChannelModel = exact || LOCAL_GATEWAY_MODELS.find((item) => item.capability === capability)!;
    const workflow = model.workflowId || model.name;
    const fallback = LOCAL_GATEWAY_MODELS.find((item) => item.name === workflow);
    // 当前 Qwen 2.1 多图编辑工作流只有 3 个图像入口，不能沿用旧静态表的 4 图上限。
    return { ...model, imageInputs: workflow === "image-qwen21" ? 3 : model.imageInputs ?? fallback?.imageInputs };
}

function imageModelInfo(config: AiConfig, model: string) {
    const name = decodeChannelModel(model)?.model || model;
    const meta: ChannelModel | undefined = channelModelOf(config, model)?.model || LOCAL_GATEWAY_MODELS.find((item) => item.name === name);
    const workflow = meta?.workflowId || name;
    const imageInputs = workflow === "image-qwen21" ? 3 : meta?.imageInputs ?? LOCAL_GATEWAY_MODELS.find((item) => item.name === workflow)?.imageInputs;
    return { name, imageInputs, textToImage: workflow === "image-qwen21" || meta?.variantModes?.includes("t2i") };
}

/** 使用所选模型的文生图模式；失败直接报告，不偷偷换成其它模型。 */
async function requestTextToImage(config: AiConfig, prompt: string, options: { signal?: AbortSignal; negative?: string }): Promise<{ id: string; dataUrl: string }[]> {
    const model = config.imageModel || config.model || encodeChannelModel(LOCAL_GATEWAY_CHANNEL_ID, pickModel(config, "image").name);
    const info = imageModelInfo(config, model);
    if (info.imageInputs && !info.textToImage) throw new Error(`模型「${info.name}」需要参考图，不能生成无参考素材，请选择支持文生图的模型`);
    const images = await requestGeneration({ ...config, model, imageModel: model, imageMode: info.textToImage ? "t2i" : "" }, prompt, options);
    if (!images?.length) throw new Error("网关没有返回图片");
    return images;
}

/**
 * 视频接口优先读 config.model（不是 videoModel）。
 *
 * 本地通道的 model 字段在出图时被顶上图像模型了，视频任务必须显式改回来，
 * 否则网关会收到「模型 image-xxx 的类型是 image，不是 video」。
 */
function textToVideoConfig(config: AiConfig): AiConfig {
    const currentName = decodeChannelModel(config.model)?.model || config.model;
    const current = channelModelOf(config, config.model)?.model || LOCAL_GATEWAY_MODELS.find((item) => item.name === currentName);
    const model = config.videoModel || (current?.capability === "video" ? config.model : encodeChannelModel(LOCAL_GATEWAY_CHANNEL_ID, "video-h3-t2v"));
    return { ...config, model };
}

/**
 * 把项目分辨率档 + 画面比例换成图像接口认识的像素尺寸。
 *
 * 图像侧有硬约束（16 对齐、最小 655,360 像素、最长边 3840、比例不超过 3），
 * 540p 直接算出来是 960x540 = 518,400 像素，会被后端拒掉，所以这里按最小像素
 * 等比抬一下 —— 用户选 540p 是想要「快」，不该因为尺寸不合法整批失败。
 */
export function imageSizeFor(resolution: string, aspectRatio: string) {
    const [rawW, rawH] = String(aspectRatio).split(":").map(Number);
    const w = rawW > 0 ? rawW : 16;
    const h = rawH > 0 ? rawH : 9;
    const shortSide = Math.min(Number(String(resolution).replace(/p$/i, "")) || 768, 1080);
    const landscape = w >= h;
    const longSide = Math.round((shortSide * (landscape ? w / h : h / w)) / 16) * 16;
    let width = landscape ? longSide : Math.ceil(shortSide / 16) * 16;
    let height = landscape ? Math.ceil(shortSide / 16) * 16 : longSide;
    // 低于最小像素时按比例放大到刚好达标（16 的倍数）。
    while (width * height < 655360) {
        width += 16;
        height = Math.round((width * h) / w / 16) * 16 || height + 16;
    }
    return `${width}x${height}`;
}

/** 视频侧的档位只认 480/720/1080 三档，768p 落到 720p 最接近。 */
function videoQualityFor(resolution: string) {
    const value = Number(String(resolution).replace(/p$/i, "")) || 720;
    if (value >= 1080) return "1080";
    if (value >= 720) return "720";
    return "480";
}

/**
 * 构造只含本地通道的配置。
 *
 * 只改 baseUrl 不够：请求通道由 channels 解析，本地通道必须真的在里面，
 * 否则切到云端模型后这里会悄悄把素材传出去。
 */
export function localGatewayConfig(
    effective: AiConfig,
    options: { imageModel?: string; videoModel?: string; audioModel?: string; resolution?: string; aspectRatio?: string } = {},
): AiConfig {
    const models = [pickModel(effective, "image", options.imageModel), pickModel(effective, "video", options.videoModel), pickModel(effective, "audio", options.audioModel)];
    const [imageModel, videoModel, audioModel] = models.map((model) => model.name);
    const channel = {
        id: LOCAL_GATEWAY_CHANNEL_ID,
        name: "本地网关",
        baseUrl: LOCAL_GATEWAY_BASE_URL,
        apiKey: "local",
        apiFormat: "openai" as const,
        models,
    };
    return {
        ...effective,
        baseUrl: LOCAL_GATEWAY_BASE_URL,
        apiKey: "local",
        apiFormat: "openai",
        channels: [channel],
        model: encodeChannelModel(LOCAL_GATEWAY_CHANNEL_ID, imageModel),
        imageModel: encodeChannelModel(LOCAL_GATEWAY_CHANNEL_ID, imageModel),
        videoModel: encodeChannelModel(LOCAL_GATEWAY_CHANNEL_ID, videoModel),
        audioModel: encodeChannelModel(LOCAL_GATEWAY_CHANNEL_ID, audioModel),
        count: "1",
        // 分辨率与比例落到接口真正读的字段：图像读 size（像素），视频读 size + vquality（档位）。
        ...(options.resolution || options.aspectRatio
            ? {
                  size: imageSizeFor(options.resolution || "768p", options.aspectRatio || "16:9"),
                  vquality: videoQualityFor(options.resolution || "768p"),
              }
            : {}),
    };
}

/** 参考板按行排列；图像等比完整容纳，名称与 id 独占底部两行。 */
export function planReferenceBoard(sources: readonly { width: number; height: number }[]) {
    if (!sources.length || sources.some(({ width, height }) => !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)) throw new Error("参考拼板需要尺寸有效的图片，不能使用空白占位图");
    const columns = Math.ceil(Math.sqrt(sources.length));
    const rows = Math.ceil(sources.length / columns);
    const width = Math.min(1536, Math.max(1024, columns * 512));
    const cellSize = width / columns;
    const padding = cellSize / 32;
    const fontSize = Math.min(24, cellSize / 20);
    const lineHeight = fontSize * 1.4;
    const imageWidth = cellSize - padding * 2;
    const imageHeight = cellSize - padding * 3 - lineHeight * 2;
    return {
        width,
        height: Math.ceil(rows * cellSize),
        fontSize,
        lineHeight,
        cells: sources.map((source, index) => {
            const x = (index % columns) * cellSize;
            const y = Math.floor(index / columns) * cellSize;
            const scale = Math.min(imageWidth / source.width, imageHeight / source.height);
            const drawWidth = source.width * scale;
            const drawHeight = source.height * scale;
            return {
                x, y, width: cellSize, height: cellSize,
                image: { x: x + padding + (imageWidth - drawWidth) / 2, y: y + padding + (imageHeight - drawHeight) / 2, width: drawWidth, height: drawHeight },
                label: { x: x + padding, y: y + padding * 2 + imageHeight, width: imageWidth },
            };
        }),
    };
}

function loadReferenceImage(reference: ReferenceImage, signal?: AbortSignal): Promise<HTMLImageElement> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const image = new Image();
        const cleanup = () => {
            image.onload = null;
            image.onerror = null;
            signal?.removeEventListener("abort", abort);
        };
        const abort = () => {
            cleanup();
            image.src = "";
            reject(signal?.reason || new DOMException("参考拼板已取消", "AbortError"));
        };
        const fail = () => {
            cleanup();
            reject(new Error(`参考素材「${reference.name}」（${reference.id}）图片加载失败，不能生成参考拼板`));
        };
        image.onload = () => {
            if (!image.naturalWidth || !image.naturalHeight) return fail();
            cleanup();
            resolve(image);
        };
        image.onerror = fail;
        image.crossOrigin = "anonymous";
        signal?.addEventListener("abort", abort, { once: true });
        if (!reference.dataUrl) return fail();
        image.src = reference.dataUrl;
    });
}

async function createReferenceBoard(references: ReferenceImage[], signal?: AbortSignal): Promise<ReferenceImage> {
    signal?.throwIfAborted();
    if (typeof document === "undefined" || typeof Image === "undefined") throw new Error("当前环境不支持浏览器 Canvas 参考拼板");
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法创建 Canvas 参考拼板");
    const images: HTMLImageElement[] = [];
    for (const reference of references) images.push(await loadReferenceImage(reference, signal));
    signal?.throwIfAborted();
    const layout = planReferenceBoard(images.map((image) => ({ width: image.naturalWidth, height: image.naturalHeight })));
    canvas.width = layout.width;
    canvas.height = layout.height;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.font = `${layout.fontSize}px "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif`;
    context.textBaseline = "top";
    context.fillStyle = "#111111";
    layout.cells.forEach((cell, index) => {
        const { image, label } = cell;
        // 五参数 drawImage 不设源裁切区域，横图、竖图都完整保留。
        context.drawImage(images[index], image.x, image.y, image.width, image.height);
        context.fillText(`${index + 1}. ${references[index].name}`, label.x, label.y, label.width);
        context.fillText(`id: ${references[index].id}`, label.x, label.y + layout.lineHeight, label.width);
    });
    signal?.throwIfAborted();
    const dataUrl = canvas.toDataURL("image/png");
    if (!dataUrl.startsWith("data:image/png;base64,")) throw new Error("参考拼板导出失败，不能使用空白占位图");
    return { id: `reference-board-${nanoid(6)}`, name: `参考拼板：${references.map((reference) => reference.name).join("、")}`, type: "image/png", dataUrl };
}

/** 分镜出图：默认拒绝超额参考图，可显式选择保留人物单图并拼板其余素材。 */
export async function generateShotImage(
    config: AiConfig,
    shot: DramaShot,
    options: { signal?: AbortSignal; references?: ReferenceImage[]; packReferences?: boolean } = {},
): Promise<DramaMedia> {
    options.signal?.throwIfAborted();
    const prompt = [shot.positive, shot.continuity?.openingState ? `首帧起始状态：${shot.continuity.openingState}` : "", shot.continuity?.screenDirection ? `屏幕方向：${shot.continuity.screenDirection}` : "", shot.positionLock ? `空间锚点：${shot.positionLock}` : "", shot.shotType ? `镜头：${shot.shotType}` : "", shot.cameraAngle ? `机位：${shot.cameraAngle}` : ""].filter(Boolean).join("\n");
    if (!prompt.trim()) throw new Error("这个镜头没有画面提示词");
    let references = options.references || [];
    const model = config.imageModel || config.model;
    const info = imageModelInfo(config, model);
    const capacity = info.imageInputs;
    if (references.length && capacity === undefined) throw new Error(`模型「${info.name}」未声明参考图容量，请先同步模型能力`);
    if (references.length && !Number.isInteger(capacity)) throw new Error(`模型「${info.name}」参考图容量无效，请先同步模型能力`);
    let packed: ReferenceImage[] = [];
    if (references.length && capacity !== undefined && (capacity < 1 || references.length > capacity)) {
        if (!options.packReferences || capacity < 1) throw new Error(`模型「${info.name}」最多支持 ${capacity} 张参考图，本镜头有 ${references.length} 张，不能丢弃参考图`);
        const retainedIndexes = new Set(references.flatMap((reference, index) => shot.refs?.characters?.includes(reference.id) ? [index] : []).slice(0, capacity - 1));
        const retained = references.filter((_, index) => retainedIndexes.has(index));
        packed = references.filter((_, index) => !retainedIndexes.has(index));
        references = [...retained, await createReferenceBoard(packed, options.signal)];
    }
    const binding = (reference: ReferenceImage, label: string) => {
        const lock = shot.refs?.characters?.includes(reference.id) ? "人物：锁定脸部身份、服装与发型，不换脸、不换装"
            : shot.refs?.scene === reference.id ? "场景：锁定布局、环境与光线"
            : shot.refs?.props?.includes(reference.id) ? "道具：锁定外观、材质与比例"
            : "按此图锁定对应人物的脸部、服装发型，或场景布局、道具外观";
        return `${label} = ${reference.name}（id: ${reference.id}）；${lock}`;
    };
    const bindings = references.map((reference, index) => packed.length && index === references.length - 1
        ? `参考图${index + 1} = ${reference.name}；最后一张是参考拼板，各格按从左到右、从上到下编号，是独立素材，不是最终画面。保留各主体、场景、道具身份，不得融合不同人物。只生成一个符合首帧描述的完整画面，不生成拼图、边框、标签或文字。\n${packed.map((source, cell) => binding(source, `参考图${index + 1}第${cell + 1}格`)).join("\n")}`
        : binding(reference, `参考图${index + 1}`));
    const referencePrompt = [prompt, "空间关系优先级：按本镜起始状态和空间锚点安排人物与机位。人物参考只锁身份、衣发和配饰，不照搬定妆图的背景、座椅、姿势或视线。场景参考锁建筑、家具形制、光源和时段，不照搬参考摄影机方向；必须明确区分画面左右与实际桌前/桌后/隔桌相对，禁止把相对而坐画成桌后并排。", "首帧参考绑定（编号严格对应上传顺序，不得串用、合并或忽略）：", ...bindings].join("\n");
    options.signal?.throwIfAborted();
    const images = references.length
        ? await requestEdit({ ...config, model, imageModel: model, imageMode: "edit" }, referencePrompt, references, { signal: options.signal, negative: shot.negative || undefined })
        : await requestTextToImage(config, prompt, { signal: options.signal, negative: shot.negative || undefined });
    const first = images?.[0]?.dataUrl;
    if (!first) throw new Error("网关没有返回图片");
    const media = await uploadMediaFile(first, "drama-shot");
    return { url: media.url, storageKey: media.storageKey };
}

/** 素材出图（人物定妆 / 场景 / 道具）：素材库里的图就是参考源头，一律文生图。 */
export async function generateAssetImage(config: AiConfig, asset: DramaAsset, options: { signal?: AbortSignal } = {}): Promise<DramaMedia> {
    const prompt = [asset.prompt || asset.description, asset.name].filter(Boolean).join("\n");
    if (!prompt.trim()) throw new Error("这个素材没有提示词");
    const images = await requestTextToImage(config, prompt, { signal: options.signal });
    const first = images?.[0]?.dataUrl;
    if (!first) throw new Error("网关没有返回图片");
    const media = await uploadMediaFile(first, "drama-asset");
    return { url: media.url, storageKey: media.storageKey };
}

/** 素材出声：音色设计（台词/旁白）或配乐。 */
export async function generateAssetAudio(config: AiConfig, asset: DramaAsset, options: { signal?: AbortSignal } = {}): Promise<DramaMedia> {
    const mode = asset.kind === "musics" ? "music" : "voice-design";
    const prompt = asset.prompt || asset.description || asset.name;
    if (!prompt.trim()) throw new Error("这个音频素材没有文案或描述");
    const blob = await generateCanvasAudio(config, mode, { prompt, voiceDescription: asset.voice, maxDuration: mode === "music" ? "60" : undefined }, { signal: options.signal });
    const media = await storeGeneratedAudio(blob, "mp3");
    return { url: media.url, storageKey: media.storageKey };
}

export function pendingShotVideoTask(shot: DramaShot) {
    return shot.videoTask?.id && ["pending", "running", "cancelling"].includes(shot.videoTask.status) ? shot.videoTask : undefined;
}

/** 续查固定到原本地端点与模型，不读取后来切换的渠道或密钥。 */
export function shotVideoTaskConfig(task: DramaVideoTask): AiConfig {
    const endpoint = new URL(task.config.baseUrl);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !isLocalGatewayUrl(task.config.baseUrl)) throw new Error("视频任务快照不是有效的本地网关地址，已停止续查");
    const name = decodeChannelModel(task.model)?.model || task.model;
    return {
        ...defaultConfig, ...task.config, apiKey: "local", apiFormat: "openai", proxyEnabled: false,
        model: task.model, videoModel: task.model,
        channels: [{ id: decodeChannelModel(task.model)?.channelId || LOCAL_GATEWAY_CHANNEL_ID, name: "本地视频任务", baseUrl: task.config.baseUrl, apiKey: "local", apiFormat: "openai", models: [{ name, capability: "video" }] }],
    };
}

/** 分镜出视频：有图就以图生视频（多参），没有图走文生视频。 */
export async function generateShotVideo(
    config: AiConfig,
    shot: DramaShot,
    options: { signal?: AbortSignal; onProgress?: (text: string) => void; onTask?: (task: DramaVideoTask) => Promise<void> } = {},
): Promise<DramaMedia & { durationMs?: number }> {
    options.signal?.throwIfAborted();
    const pending = pendingShotVideoTask(shot);
    if (pending) {
        const savedConfig = shotVideoTaskConfig(pending);
        options.onProgress?.("按已保存任务 ID 查询（不重新提交）…");
        const result = await waitForVideoGenerationTask(savedConfig, pending, { signal: options.signal, cancelOnAbort: false });
        options.signal?.throwIfAborted();
        if (pending.status === "cancelling") throw new DOMException("已停止的视频任务不保存产物", "AbortError");
        return storeGeneratedVideo(result, `video:drama:${encodeURIComponent(pending.config.baseUrl)}:${pending.id}`);
    }
    const duration = Number(shot.duration);
    if (!Number.isInteger(duration) || duration < VIDEO_SECONDS_MIN || duration > VIDEO_SECONDS_MAX) throw new Error(`镜头「${shot.title || shot.id}」时长必须为 ${VIDEO_SECONDS_MIN}–${VIDEO_SECONDS_MAX} 秒的整数，不能静默改写时长`);
    const referenceImage = shot.imageStorageKey || shot.imageUrl ? await shotReferenceImage(shot, options) : null;
    const base = structuredClone(textToVideoConfig(config));
    const videoMode = resolveVideoWorkflowMode(base, base.model, referenceImage ? "reference" : "text");
    if (referenceImage && videoMode === "text") throw new Error(`模型「${decodeChannelModel(base.model)?.model || base.model}」不支持镜头首帧，请选择图生视频模型`);
    if (!referenceImage && videoMode !== "text") throw new Error("所选视频模型需要首帧，请先生成首帧或选择文生视频模型");
    const videoConfig: AiConfig = { ...base, videoModel: base.model, videoMode, videoSeconds: String(duration), ...(videoMode === "frames" ? { frameMode: "first" as const } : {}) };
    // 编译过 H3 就直接用六段式：人物锁定、气口、说话镜头都已在里面写死。
    // 没有编译时退回旧的拼接串，老项目不会因为新增字段而突然不能出片。
    const h3 = formatH3Prompt(shot.h3Prompt);
    const prompt = h3 || [shot.positive, shot.actionProgression, shot.dialogue ? `台词：${shot.dialogue}` : ""].filter(Boolean).join("\n");
    if (!prompt.trim()) throw new Error("这个镜头没有画面提示词");
    let savedTask: DramaVideoTask | undefined;
    if (options.onTask) {
        await ensureVideoTaskSupport(videoConfig);
        const request = resolveModelRequestConfig(videoConfig, videoConfig.model);
        savedTask = {
            id: `video_${nanoid()}`, provider: "openai", model: videoConfig.model, status: "pending", createdAt: new Date().toISOString(),
            config: { baseUrl: request.baseUrl, videoSeconds: videoConfig.videoSeconds, videoMode, size: videoConfig.size, vquality: videoConfig.vquality, ...(videoMode === "frames" ? { frameMode: "first" as const } : {}) },
        };
        shotVideoTaskConfig(savedTask);
        // 必须等项目 PUT 确认落盘后才发生成 POST；保存失败不提交。
        await options.onTask(savedTask);
    }
    options.signal?.throwIfAborted();
    options.onProgress?.("提交视频任务…");
    const task = await createVideoGenerationTask(videoConfig, prompt, referenceImage ? [referenceImage] : [], { signal: options.signal, ...(savedTask ? { taskId: savedTask.id } : {}) });
    options.signal?.throwIfAborted();
    if (savedTask) await options.onTask?.({ ...savedTask, status: "running" });
    options.onProgress?.("生成中…");
    const result = await waitForVideoGenerationTask(videoConfig, task, { signal: options.signal, ...(savedTask ? { cancelOnAbort: false } : {}) });
    options.signal?.throwIfAborted();
    const media = await storeGeneratedVideo(result, savedTask ? `video:drama:${encodeURIComponent(savedTask.config.baseUrl)}:${savedTask.id}` : undefined);
    options.signal?.throwIfAborted();
    return { url: media.url, storageKey: media.storageKey, durationMs: media.durationMs };
}

async function shotReferenceImage(shot: DramaShot, options: { signal?: AbortSignal }): Promise<ReferenceImage> {
    try {
        const dataUrl = await dramaImageToDataUrl({ storageKey: shot.imageStorageKey, url: shot.imageUrl }, options);
        if (!dataUrl) throw new Error("图片内容为空");
        const file = dataUrlToFile({ id: shot.id, name: `${shot.id}.png`, type: "image/png", dataUrl });
        return { id: shot.id, name: shot.id, type: file.type, dataUrl };
    } catch (cause) {
        if (options.signal?.aborted) throw cause;
        throw new Error(`镜头「${shot.title || shot.id}」首帧读取失败，请重新生成或恢复图片；不会退回文生视频：${cause instanceof Error ? cause.message : String(cause)}`);
    }
}

/** 镜头引用素材 → 参考图：人物、场景、道具保序去重，缺失素材必须阻止生成。 */
export async function collectShotReferences(project: DramaProject, shot: DramaShot): Promise<ReferenceImage[]> {
    const refs: DramaAsset[] = [];
    const seen = new Set<string>();
    const append = (kind: "characters" | "scenes" | "props", id: string) => {
        const label = { characters: "人物", scenes: "场景", props: "道具" }[kind];
        const asset = (project.assets[kind] || []).find((item) => item.id === id);
        if (!asset) throw new Error(`镜头「${shot.title || shot.id}」引用的${label}素材「${id}」不存在，请修复引用`);
        if (seen.has(asset.id)) return;
        seen.add(asset.id);
        refs.push(asset);
    };
    for (const id of shot.refs?.characters || []) append("characters", id);
    if (shot.refs?.scene) append("scenes", shot.refs.scene);
    for (const id of shot.refs?.props || []) append("props", id);
    const images: ReferenceImage[] = [];
    for (const asset of refs) {
        if (!asset.storageKey && !asset.url) throw new Error(`参考素材「${asset.name}」（${asset.id}）还没有图片，请先生成素材图`);
        try {
            const dataUrl = await dramaImageToDataUrl({ storageKey: asset.storageKey, url: asset.url });
            if (!dataUrl) throw new Error("图片内容为空");
            images.push({ id: asset.id, name: asset.name, type: "image/png", dataUrl });
        } catch (cause) {
            throw new Error(`参考素材「${asset.name}」（${asset.id}）图片读取失败：${cause instanceof Error ? cause.message : String(cause)}`);
        }
    }
    return images;
}

export type DramaMergeResult = { url: string; storageKey: string; durationMs: number };

/** 成片合成：把选中的镜头视频按顺序拼成一条 mp4（走网关 ffmpeg，不在浏览器里解）。 */
export async function mergeShotVideos(
    config: AiConfig,
    shots: DramaShot[],
    options: { signal?: AbortSignal; onProgress?: (text: string) => void; size?: string; fullClips?: boolean } = {},
): Promise<DramaMergeResult> {
    const clips = shots.filter((shot) => shot.videoStorageKey || shot.videoUrl);
    if (!clips.length) throw new Error("选中的章节还没有生成任何镜头视频");
    const sources = clips.map((shot) => ({ name: `${shot.id}.mp4`, type: "video/mp4", url: shot.videoUrl, storageKey: shot.videoStorageKey }));
    let cursor = 0;
    const durations: number[] = [];
    for (const shot of clips) {
        options.signal?.throwIfAborted();
        durations.push(options.fullClips ? await (await import("./continuity")).fullShotDuration(shot, options.signal) : Math.max(1, Number(shot.duration) || 5));
    }
    const timeline = clips.map((shot, index) => {
        const duration = durations[index];
        const clip = { source: index, inPoint: 0, outPoint: duration, duration, start: cursor, track: 0, layer: 0, volume: 1 };
        cursor += duration;
        return clip;
    });
    options.onProgress?.(`合成 ${clips.length} 段…`);
    const task = await createVideoMergeTask(config, { clips: timeline, sources, totalSeconds: cursor, size: options.size });
    const result = await waitForVideoGenerationTask(config, task, { signal: options.signal });
    const media = await storeGeneratedVideo(result);
    return { url: media.url, storageKey: media.storageKey, durationMs: media.durationMs || cursor * 1000 };
}

/** 新镜头的稳定本地 id：用 nanoid 而不是 Date.now()，批量并发时不会撞号。 */
export function newShotId(chapterId: string) {
    return `${chapterId}-${nanoid(6)}`;
}

/**
 * 漫剧的图转 dataURL。
 *
 * 不能直接用 imageToDataUrl：它只查 image 库，而漫剧的镜头首帧和素材图存在 media 库，
 * 查不到时会退回 url 字段 —— 那是上一次会话的 blob URL，刷新后已失效，
 * 拿它去 fetch 就是 "Failed to fetch"，图生视频整条链会断在这里。
 * 这里按 storageKey 两个库都读，确实读不到再退回 url。
 */
export async function dramaImageToDataUrl(image: { url?: string; storageKey?: string }, options: { signal?: AbortSignal } = {}): Promise<string> {
    const { storageKey } = image;
    if (image.url?.startsWith("/files/")) {
        const { useConfigStore } = await import("@/stores/use-config-store");
        const { resolveDramaMediaUrl } = await import("@/services/api/drama-jobs");
        return imageToDataUrl({ url: resolveDramaMediaUrl(useConfigStore.getState().config.baseUrl, image.url) }, options);
    }
    if (storageKey) {
        const blob = (await getImageBlob(storageKey)) || (await getMediaBlob(storageKey));
        if (blob) {
            // 走 imageToDataUrl 而不是自己手搓 FileReader：它内部有超时和 abort 处理。
            const url = await resolveImageUrl(storageKey, "") || await resolveMediaUrl(storageKey, "");
            if (url) return imageToDataUrl({ url }, options);
        }
    }
    return image.url ? imageToDataUrl({ url: image.url }, options) : "";
}
