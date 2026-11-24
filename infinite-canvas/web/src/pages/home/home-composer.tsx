import { ChevronDown, FolderPlus, Paperclip, X, ArrowUp } from "lucide-react";
import { Button, Dropdown, Tooltip } from "antd";
import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { nanoid } from "nanoid";

import { ModelPicker } from "@/components/model-picker";
import { NODE_DEFAULT_SIZE, NODE_SPECS } from "@/constant/canvas";
import { imageMetadata } from "@/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { modelCapabilityOf, resolveModelForCapability, useConfigStore, useEffectiveConfig, type ModelCapability } from "@/stores/use-config-store";
import { uploadImage } from "@/services/image-storage";
import { uploadMediaFile } from "@/services/file-storage";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

type DraftAttachment = {
    id: string;
    name: string;
    kind: "image" | "video" | "audio";
    file: File;
    previewUrl: string;
};

const ACCEPT = "image/*,video/*,audio/*";

/** 只收后面真能落成画布节点的媒体：其他类型上传完也没有能承接的节点，不如当场拒绝。 */
function attachmentKind(file: File): DraftAttachment["kind"] | null {
    if (file.type.startsWith("image/")) return "image";
    if (file.type.startsWith("video/")) return "video";
    if (file.type.startsWith("audio/")) return "audio";
    return null;
}

function nodeTypeForCapability(capability: ModelCapability) {
    if (capability === "video") return CanvasNodeType.Video;
    if (capability === "audio") return CanvasNodeType.Audio;
    return CanvasNodeType.Image;
}

export function HomeComposer() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const config = useEffectiveConfig();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const projects = useCanvasStore((state) => state.projects);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const createProject = useCanvasStore((state) => state.createProject);
    const updateProject = useCanvasStore((state) => state.updateProject);

    const [prompt, setPrompt] = useState("");
    const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
    const [targetId, setTargetId] = useState("");
    const [model, setModel] = useState("");
    const [busy, setBusy] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);

    // 没选模型时用配置里的默认生图模型；选了模型就按模型声明的能力决定落哪种节点。
    const effectiveModel = useMemo(() => model || resolveModelForCapability(config, undefined, "image"), [config, model]);
    const capability: ModelCapability = (model && modelCapabilityOf(config, model)) || "image";
    const target = projects.find((project) => project.id === targetId);
    const sortedProjects = useMemo(() => [...projects].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 8), [projects]);
    const canSend = hydrated && !busy && (prompt.trim().length > 0 || attachments.length > 0);

    const addFiles = (files: File[]) => {
        const accepted: DraftAttachment[] = [];
        for (const file of files) {
            const kind = attachmentKind(file);
            // 100MB 与画布里手工上传保持同一个上限，避免首页能传、进画布却存不下。
            if (!kind || file.size > 100 * 1024 * 1024) continue;
            accepted.push({ id: nanoid(), name: file.name, kind, file, previewUrl: kind === "image" ? URL.createObjectURL(file) : "" });
        }
        if (accepted.length) setAttachments((current) => [...current, ...accepted].slice(0, 12));
    };

    const removeAttachment = (id: string) => {
        setAttachments((current) => {
            const found = current.find((item) => item.id === id);
            if (found?.previewUrl) URL.revokeObjectURL(found.previewUrl);
            return current.filter((item) => item.id !== id);
        });
    };

    /**
     * 一次提交 = 定位/新建画布 + 落节点 + 连好线 + 进画布自动开跑。
     *
     * 布局刻意排成「输入在左、生成在右」两列，连线方向与画布里手拖一致，
     * 进画布后用户能直接看懂这一步做了什么，而不是拿到一堆散落卡片。
     */
    const submit = async () => {
        if (!canSend) return;
        setBusy(true);
        const text = prompt.trim();
        const title = text ? text.split("\n")[0]!.slice(0, 24) : t("canvas.defaultTitle", { count: projects.length + 1 });
        const projectId = target?.id || createProject(title);
        try {
            const nodes: CanvasNodeData[] = [];
            const connections: CanvasConnection[] = [];
            const textSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
            const leftX = 120;
            const topY = 140;
            const rightX = leftX + textSpec.width + 96;

            if (text) {
                nodes.push({
                    id: nanoid(),
                    type: CanvasNodeType.Text,
                    title: t("canvas.nodeTypes.text"),
                    position: { x: leftX, y: topY },
                    width: textSpec.width,
                    height: textSpec.height,
                    metadata: { ...NODE_SPECS[CanvasNodeType.Text].metadata, content: text },
                });
            }

            // 参考媒体竖排在文本卡下方；图片按真实宽高缩放，视频/音频用默认卡片尺寸。
            let mediaY = topY + textSpec.height + 48;
            const mediaIds: string[] = [];
            for (const item of attachments) {
                const id = nanoid();
                if (item.kind === "image") {
                    const image = await uploadImage(item.file);
                    const size = fitNodeSize(image.width, image.height);
                    nodes.push({ id, type: CanvasNodeType.Image, title: item.name || t("canvas.nodeTypes.image"), position: { x: leftX, y: mediaY }, width: size.width, height: size.height, metadata: imageMetadata(image) });
                    mediaY += size.height + 24;
                } else {
                    const type = item.kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Audio;
                    const uploaded = await uploadMediaFile(item.file, item.kind);
                    const size = NODE_DEFAULT_SIZE[type];
                    const metadata: CanvasNodeMetadata = {
                        content: uploaded.url,
                        storageKey: uploaded.storageKey,
                        status: "success",
                        bytes: uploaded.bytes,
                        mimeType: uploaded.mimeType || (item.kind === "video" ? "video/mp4" : "audio/mpeg"),
                        ...(uploaded.width ? { naturalWidth: uploaded.width, naturalHeight: uploaded.height } : {}),
                        ...(uploaded.durationMs ? { durationMs: uploaded.durationMs } : {}),
                    };
                    nodes.push({ id, type, title: item.name || t(item.kind === "video" ? "canvas.nodeTypes.video" : "canvas.nodeTypes.audio"), position: { x: leftX, y: mediaY }, width: size.width, height: size.height, metadata });
                    mediaY += size.height + 24;
                }
                mediaIds.push(id);
            }

            // 生成节点只在真的要说「生成什么」时建：纯文本没提生成，硬塞一个节点等于替用户瞎猜。
            const shouldGenerate = Boolean(text || mediaIds.length) && capability !== "text";
            let generateId = "";
            if (shouldGenerate) {
                const type = nodeTypeForCapability(capability);
                generateId = nanoid();
                const size = NODE_DEFAULT_SIZE[type];
                nodes.push({
                    id: generateId,
                    type,
                    title: t(`canvas.nodeTypes.${capability === "audio" ? "audio" : capability === "video" ? "video" : "image"}`),
                    position: { x: rightX, y: topY },
                    width: size.width,
                    height: size.height,
                    metadata: { ...NODE_SPECS[type].metadata, model: effectiveModel, ...(text ? { prompt: text } : {}) },
                });
                const textNode = nodes.find((node) => node.type === CanvasNodeType.Text);
                if (textNode) connections.push({ id: nanoid(), fromNodeId: textNode.id, toNodeId: generateId });
                for (const mediaId of mediaIds) connections.push({ id: nanoid(), fromNodeId: mediaId, toNodeId: generateId });
            }

            const existing = projects.find((project) => project.id === projectId);
            updateProject(projectId, {
                nodes: [...(existing?.nodes || []), ...nodes],
                connections: [...(existing?.connections || []), ...connections],
            });
            for (const item of attachments) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
            setPrompt("");
            setAttachments([]);
            // ?generate= 让画布装载完成后自动开跑一次，省掉「进来再点一下生成」。
            navigate(`/canvas/${projectId}${generateId ? `?generate=${generateId}` : ""}`);
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="mt-7 rounded-3xl border border-stone-200 bg-white/70 p-2 shadow-sm backdrop-blur transition focus-within:border-stone-300 dark:border-stone-800 dark:bg-white/[.03] dark:focus-within:border-stone-700">
            <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPT}
                multiple
                className="hidden"
                onChange={(event) => {
                    addFiles(Array.from(event.target.files || []));
                    event.target.value = "";
                }}
            />

            {attachments.length ? (
                <div className="flex flex-wrap gap-2 px-3 pt-3">
                    {attachments.map((item) => (
                        <span key={item.id} className="relative inline-flex items-center gap-2 rounded-xl border border-stone-200 bg-white/80 py-1 pl-1 pr-7 text-xs text-stone-600 dark:border-stone-700 dark:bg-white/5 dark:text-stone-300">
                            {item.previewUrl ? (
                                <img src={item.previewUrl} alt="" className="size-7 rounded-lg object-cover" />
                            ) : (
                                <span className="grid size-7 place-items-center rounded-lg bg-stone-100 text-[10px] uppercase text-stone-500 dark:bg-white/10 dark:text-stone-300">{item.kind === "video" ? "V" : "A"}</span>
                            )}
                            <span className="max-w-[140px] truncate">{item.name || item.kind}</span>
                            <button type="button" className="absolute right-1 grid size-5 cursor-pointer place-items-center rounded-full text-stone-400 transition hover:bg-stone-200 hover:text-stone-700 dark:hover:bg-white/10" onClick={() => removeAttachment(item.id)} aria-label={t("home.composerRemoveAttachment")}>
                                <X className="size-3" />
                            </button>
                        </span>
                    ))}
                </div>
            ) : null}

            <textarea
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                    // Enter 直接提交，Shift+Enter 换行；输入法组字期间的 Enter 不能当提交。
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        void submit();
                    }
                }}
                rows={3}
                placeholder={t("home.promptPlaceholder")}
                aria-label={t("home.promptPlaceholder")}
                className="thin-scrollbar block w-full resize-none bg-transparent px-4 pb-2 pt-3 text-[15px] leading-7 text-stone-900 outline-none placeholder:text-stone-400 dark:text-stone-100 dark:placeholder:text-stone-500"
            />

            <div className="flex flex-wrap items-center justify-between gap-2 px-2 pb-1 pt-1">
                <div className="flex min-w-0 items-center gap-1.5">
                    <Tooltip title={t("home.composerAttach")}>
                        <Button
                            type="text"
                            shape="circle"
                            className="!h-9 !w-9 !min-w-9 !text-stone-500 hover:!bg-stone-100 hover:!text-stone-900 dark:!text-stone-400 dark:hover:!bg-white/10 dark:hover:!text-white"
                            icon={<Paperclip className="size-4" />}
                            onClick={() => fileInputRef.current?.click()}
                            aria-label={t("home.composerAttach")}
                        />
                    </Tooltip>
                    <Dropdown
                        trigger={["click"]}
                        menu={{
                            items: [
                                { key: "__new__", label: t("home.composerNewCanvas"), icon: <FolderPlus className="size-4" /> },
                                ...(sortedProjects.length ? [{ type: "divider" as const }, ...sortedProjects.map((project) => ({ key: project.id, label: project.title }))] : []),
                            ],
                            selectable: true,
                            selectedKeys: [targetId || "__new__"],
                            onClick: ({ key }) => setTargetId(key === "__new__" ? "" : key),
                        }}
                    >
                        <button type="button" className="inline-flex h-9 max-w-[190px] cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-sm text-stone-600 transition hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-white/10">
                            <FolderPlus className="size-4 shrink-0 opacity-70" />
                            <span className="truncate">{target ? target.title : t("home.composerNewCanvas")}</span>
                            <ChevronDown className="size-3.5 shrink-0 opacity-60" />
                        </button>
                    </Dropdown>
                </div>

                <div className="flex min-w-0 items-center gap-2">
                    <ModelPicker config={config} value={model} onChange={setModel} placeholder={t("home.composerSelectModel")} onMissingConfig={() => openConfigDialog(true)} className="!max-w-[220px]" />
                    <Button
                        type="primary"
                        shape="circle"
                        className="!h-9 !w-9 !min-w-9"
                        icon={<ArrowUp className="size-4" />}
                        loading={busy}
                        disabled={!canSend}
                        onClick={() => void submit()}
                        aria-label={t("home.startCanvas")}
                        title={t("home.startCanvas")}
                    />
                </div>
            </div>
        </div>
    );
}
