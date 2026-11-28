import { useState } from "react";
import { App, Button, Empty, Input, Modal, Segmented, Tag, Tooltip } from "antd";
import { Music, Plus, RefreshCw, Settings2, Sparkles, Trash2, Users } from "lucide-react";

import { DramaAudio, DramaImage } from "@/components/drama/drama-media";
import { MediaDeleteDialog } from "@/components/media-delete-dialog";
import type { DramaController } from "@/lib/drama/use-drama-project";
import { useDramaDraft } from "@/lib/drama/use-drama-draft";
import { useDramaSelection } from "@/lib/drama/use-drama-selection";
import type { DramaAsset, DramaAssetKind } from "@/services/api/drama";

const KIND_LABEL: Record<DramaAssetKind, string> = {
    characters: "人物",
    scenes: "场景",
    props: "道具",
    audios: "配音 / 旁白",
    musics: "背景音乐",
};

const KIND_HINT: Record<DramaAssetKind, string> = {
    characters: "定妆提示词越具体，跨镜越不容易漂移：年龄、发型、服装、气质。",
    scenes: "写清时间、天气、空间结构；同一场景的镜头都引用它。",
    props: "反复出现的关键道具，单独出图后可以被镜头引用。",
    audios: "一条台词或旁白一条素材；文案就是朗读内容。",
    musics: "整片或分段的配乐，描述情绪与乐器即可。",
};

export function DramaAssetsTab({ drama }: { drama: DramaController }) {
    const { message } = App.useApp();
    const project = drama.project!;
    const [kind, setKind] = useDramaSelection("assetKind", Object.keys(KIND_LABEL), "characters");
    const [editing, setEditing] = useDramaDraft<DramaAsset | null>(project.id, "asset.editing", null);
    const [creating, setCreating] = useDramaDraft(project.id, "asset.creating", false);
    const [deleting, setDeleting] = useState<{ asset: DramaAsset; clearOnly: boolean } | null>(null);
    const [form, setForm] = useDramaDraft(project.id, "asset.form", { name: "", description: "", prompt: "", voice: "" });

    // 项目关掉背景音乐后，音乐分类整块藏掉：留着它只会让人以为「忘了生成」。
    const musicEnabled = project.settings.musicEnabled !== false;
    // 抽素材走剧本层引擎：选了云端却没配好时直接给配置入口，别让人点了吃 502。
    const assetCloudBlocked = project.settings.engine === "cloud" && !drama.cloudConfigured;
    const kinds = (Object.keys(KIND_LABEL) as DramaAssetKind[]).filter((value) => musicEnabled || value !== "musics");
    // 当前停在音乐分类但项目中途关了音乐时，退回人物，避免停在已隐藏的分类上。
    const activeKind: DramaAssetKind = kinds.includes(kind as DramaAssetKind) ? kind as DramaAssetKind : "characters";

    const list = project.assets[activeKind] || [];
    const pending = list.filter((asset) => (asset.kind === "audios" || asset.kind === "musics" ? !asset.storageKey && !asset.url && (asset.prompt || asset.description) : !asset.storageKey && !asset.url && (asset.prompt || asset.description))).map((asset) => asset.id);
    // 已生成的素材，带提示词才能重生成（没有提示词的重生成只会得到另一张无关的图）。
    const generated = list.filter((asset) => (asset.storageKey || asset.url) && (asset.prompt || asset.description)).map((asset) => asset.id);
    const hasMedia = (asset: DramaAsset) => Boolean(asset.storageKey || asset.url);

    const save = async (next: DramaAsset[]) => {
        await drama.saveAssets(activeKind, next);
    };

    const upsert = async () => {
        const name = form.name.trim();
        if (!name) {
            message.warning("先给素材起个名字");
            return;
        }
        const latestAsset = editing ? list.find((item) => item.id === editing.id) : undefined;
        if (editing && !latestAsset) { message.warning("原素材已不存在，草稿保留，请核对后另建素材"); return; }
        const base: DramaAsset = {
            id: editing?.id || `${activeKind}-${Date.now()}`,
            name,
            kind: activeKind,
            description: form.description,
            prompt: form.prompt,
            voice: form.voice,
            url: latestAsset?.url,
            storageKey: latestAsset?.storageKey,
            status: latestAsset?.status || "idle",
        };
        await save(editing ? list.map((item) => (item.id === editing.id ? { ...item, ...base } : item)) : [...list, base]);
        setEditing(null);
        setCreating(false);
        setForm({ name: "", description: "", prompt: "", voice: "" });
        message.success("已保存");
    };

    const remove = async () => {
        if (!deleting) return;
        const { asset, clearOnly } = deleting;
        if (clearOnly) await drama.clearAssetMedia(asset.kind, asset.id);
        else await drama.saveAssets(asset.kind, (project.assets[asset.kind] || []).filter(item => item.id !== asset.id));
        setDeleting(null);
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <MediaDeleteDialog targets={deleting ? [{ kind: deleting.asset.kind === "audios" || deleting.asset.kind === "musics" ? "audio" : "image", storageKey: deleting.asset.storageKey, url: deleting.asset.url, label: deleting.asset.name }] : null} beforeDelete={() => { if (drama.running) throw new Error("生成中的项目不能删除媒体"); }} onCancel={() => setDeleting(null)} onDeleted={remove} />
            <div className="app-tab-toolbar" data-fixed-title>
                <h2 className="app-section-title">素材</h2>
                <div className="app-header-actions">
                <Button data-execute-action size="small" icon={<Users className="size-3.5" />} disabled={Boolean(drama.busy) || drama.running || assetCloudBlocked} onClick={() => void drama.generate({ step: "assets", restart: project.textGeneration?.assets?.done !== false })} loading={drama.busy === "抽取素材"}>让 AI 从故事里抽素材</Button>
                <div className="max-w-full overflow-x-auto">
                <Segmented
                    size="small"
                    value={activeKind}
                    onChange={(value) => setKind(value as DramaAssetKind)}
                    options={kinds.map((value) => ({ value, label: `${KIND_LABEL[value]}（${(project.assets[value] || []).length}）` }))}
                />
                </div>
                <div className="flex-1" />
                <Tooltip title="按提示词批量生成缺图的素材 / 缺音频的配音配乐">
                    <Button size="small" icon={<Sparkles className="size-3.5" />} disabled={drama.running || !pending.length} onClick={() => void drama.runAssetMedia(activeKind, pending)}>
                        {activeKind === "audios" || activeKind === "musics" ? "生成音频" : "生成图"}（{pending.length}）
                    </Button>
                </Tooltip>
                <Tooltip title="对已生成的素材重新生成；新结果完成后更新引用，旧文件保留">
                    <Button size="small" icon={<RefreshCw className="size-3.5" />} disabled={drama.running || !generated.length} onClick={() => void drama.runAssetMedia(activeKind, generated, { force: true })}>
                        重新生成（{generated.length}）
                    </Button>
                </Tooltip>
                <Button
                    size="small"
                    type="primary"
                    icon={<Plus className="size-3.5" />}
                    onClick={() => {
                        setEditing(null);
                        setForm({ name: "", description: "", prompt: "", voice: "" });
                        setCreating(true);
                    }}
                >
                    新增{KIND_LABEL[activeKind]}
                </Button>
                </div>
            </div>

            <div className="rounded-lg bg-muted px-3 py-1.5 text-[11px] text-foreground/70">{KIND_HINT[activeKind]}</div>
            {drama.running || drama.progress ? <div className="rounded-lg bg-violet-500/10 px-3 py-1.5 text-xs text-violet-700 dark:text-violet-300">{drama.progress || "素材生成中…"}</div> : null}

            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
                {list.length ? (
                    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                        {list.map((asset) => (
                            <article key={asset.id} className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
                                {activeKind === "audios" || activeKind === "musics" ? (
                                    <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-muted to-muted px-4">
                                        <Music className="size-6 text-amber-500" />
                                        <DramaAudio storageKey={asset.storageKey} url={asset.url} label={asset.name} />
                                    </div>
                                ) : (
                                    <DramaImage storageKey={asset.storageKey} url={asset.url} alt={asset.name} className="aspect-video w-full" />
                                )}
                                <div className="flex flex-1 flex-col gap-2 p-3">
                                    <div className="app-panel-heading">
                                        <span className="min-w-0 flex-1 truncate text-sm font-medium">{asset.name}</span>
                                        <Button size="small" icon={hasMedia(asset) ? <RefreshCw className="size-3.5" /> : <Sparkles className="size-3.5" />} disabled={drama.running || !(asset.prompt || asset.description)} onClick={() => void drama.runAssetMedia(activeKind, [asset.id], hasMedia(asset) ? { force: true } : undefined)}>{hasMedia(asset) ? "重新生成" : "生成"}</Button>
                                    </div>
                                    <div>{asset.storageKey || asset.url ? <Tag color="green" className="!m-0 shrink-0">已生成</Tag> : <Tag className="!m-0 shrink-0">待生成</Tag>}</div>
                                    <p className="line-clamp-3 min-h-[2.5rem] text-[11px] leading-5 text-muted-foreground">{asset.prompt || asset.description || "还没有提示词"}</p>
                                    <div className="mt-auto flex items-center gap-1">
                                        {hasMedia(asset) ? (
                                            <>
                                                <Tooltip title="清空这份素材的画面/音频，回到待生成；旧文件同时删掉">
                                                    <Button size="small" disabled={drama.running} onClick={() => setDeleting({ asset, clearOnly: true })}>
                                                        清空
                                                    </Button>
                                                </Tooltip>
                                            </>
                                        ) : null}
                                        <Button
                                            size="small"
                                            onClick={() => {
                                                setEditing(asset);
                                                setForm({ name: asset.name, description: asset.description, prompt: asset.prompt, voice: asset.voice || "" });
                                                setCreating(true);
                                            }}
                                        >
                                            编辑
                                        </Button>
                                        <div className="flex-1" />
                                        <Button size="small" type="text" danger icon={<Trash2 className="size-3.5" />} aria-label="删除素材" disabled={drama.running} onClick={() => setDeleting({ asset, clearOnly: false })} />
                                    </div>
                                </div>
                            </article>
                        ))}
                    </div>
                ) : (
                    <div className="rounded-xl border border-dashed border-border bg-card py-16">
                        <Empty
                            image={Empty.PRESENTED_IMAGE_SIMPLE}
                            description={assetCloudBlocked ? "选了云端大模型但没配好，抽取素材会失败。先补全云端 API 或切回本地模型。" : `还没有${KIND_LABEL[activeKind]}素材`}
                        >
                            {assetCloudBlocked ? (
                                <Button icon={<Settings2 className="size-4" />} onClick={() => drama.openCloudSettings()}>
                                    去配置云端 API
                                </Button>
                            ) : null}
                        </Empty>
                    </div>
                )}
            </div>

            <Modal open={creating} title={`${editing ? "编辑" : "新增"}${KIND_LABEL[activeKind]}`} onCancel={() => setCreating(false)} onOk={() => void upsert()} okText="保存" destroyOnHidden>
                <div className="flex flex-col gap-3 pt-2">
                    <label className="text-xs text-foreground/70">
                        名称
                        <Input className="mt-1" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} maxLength={80} />
                    </label>
                    <label className="text-xs text-foreground/70">
                        {activeKind === "audios" || activeKind === "musics" ? "文案 / 描述" : "设定说明"}
                        <Input.TextArea className="mt-1" value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} autoSize={{ minRows: 2, maxRows: 6 }} />
                    </label>
                    <label className="text-xs text-foreground/70">
                        {activeKind === "audios" || activeKind === "musics" ? "生成提示词（音乐：情绪+乐器；配音：音色）" : "出图提示词"}
                        <Input.TextArea className="mt-1" value={form.prompt} onChange={(event) => setForm({ ...form, prompt: event.target.value })} autoSize={{ minRows: 4, maxRows: 10 }} placeholder={activeKind === "characters" ? "例如：18 岁少女，黑色短发，校服外套敞开，眼神冷淡，国漫厚涂" : ""} />
                    </label>
                    {activeKind === "audios" ? (
                        <label className="text-xs text-foreground/70">
                            音色描述
                            <Input className="mt-1" value={form.voice} onChange={(event) => setForm({ ...form, voice: event.target.value })} placeholder="低沉男声 / 少女感清亮" maxLength={120} />
                        </label>
                    ) : null}
                </div>
            </Modal>
        </div>
    );
}
