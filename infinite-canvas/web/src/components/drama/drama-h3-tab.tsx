import { useDramaSelection } from "@/lib/drama/use-drama-selection";
import { useDramaDraft } from "@/lib/drama/use-drama-draft";
import { App, Alert, Button, Collapse, Empty, Input, Select, Space, Tag, Tooltip } from "antd";
import { ClipboardCopy, Cpu, LayoutList } from "lucide-react";

import type { DramaController } from "@/lib/drama/use-drama-project";
import { hasDramaAssets } from "@/lib/drama/pipeline";
import { formatH3Prompt, type DramaH3Prompt } from "@/services/api/drama";

const H3_FIELDS = [
    ["subject_definitions", "主体定义"],
    ["summary", "内容摘要"],
    ["retention_analysis", "留存分析"],
    ["detailed_description", "详细描述"],
    ["overall_soundscape", "整体声景"],
    ["non_diegetic_music", "非叙事音乐"],
] as const;
const EMPTY_H3: DramaH3Prompt = { subject_definitions: "", summary: "", retention_analysis: "", detailed_description: "", overall_soundscape: "", non_diegetic_music: "" };

/** 草案只写入章节；已有分镜与媒体不会因编辑提示词而改变。 */
export function DramaH3Tab({ drama, onOpenAssets }: { drama: DramaController; onOpenAssets: () => void }) {
    const { message } = App.useApp();
    const project = drama.project!;
    const [drafts, setDrafts] = useDramaDraft<Record<string, string>>(project.id, "h3.fields", {});
    const [chapterId, setChapterId] = useDramaSelection("h3Chapter", project.chapters.map((chapter) => chapter.id), project.chapters[0]?.id || "");
    const chapter = project.chapters.find((item) => item.id === chapterId) || project.chapters[0];
    const plan = chapter?.h3Plan || [];
    const partial = chapter?.h3Generation?.done === false;
    const planComplete = plan.length > 0 && !partial;
    const existingShots = project.shots.filter((shot) => shot.chapterId === chapter?.id);
    const legacyShots = existingShots.filter((shot) => shot.h3Prompt);
    const legacy = !plan.length && legacyShots.length > 0;
    const shots = plan.length ? plan : legacyShots;
    const hasAssets = hasDramaAssets(project);
    const busy = drama.running || Boolean(drama.busy);
    const cloudBlocked = project.settings.engine === "cloud" && !drama.cloudConfigured;

    const updateField = async (shotId: string, field: keyof DramaH3Prompt, value: string) => {
        if (!chapter || busy) return;
        const key = `${chapter.id}:${shotId}:${field}`;
        const h3Plan = plan.map((shot) => shot.id === shotId ? { ...shot, h3Prompt: { ...EMPTY_H3, ...shot.h3Prompt, [field]: value } } : shot);
        try {
            await drama.patch({ chapters: project.chapters.map((item) => item.id === chapter.id ? { ...item, h3Plan } : item) });
            setDrafts((saved) => { if (saved[key] !== value) return saved; const next = { ...saved }; delete next[key]; return next; });
        } catch { /* Keep unsaved draft visible and persisted. */ }
    };
    const runH3 = async () => {
        if (!chapter || !hasAssets || planComplete) return;
        const result = await drama.generate({ step: "h3plan", chapterId: chapter.id });
        if (result) message.success("H3 后台任务已提交，刷新不影响逐镜生成");
    };
    const runStoryboard = async () => {
        if (!chapter || !planComplete || existingShots.length) return;
        const result = await drama.generate({ step: "storyboard", chapterId: chapter.id });
        if (result) message.success("已提交分镜落地后台任务，未调用模型；完成后自动显示");
    };
    const copy = async (text: string) => {
        await navigator.clipboard.writeText(text);
        message.success("已复制");
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="app-tab-toolbar" data-fixed-title>
                <h2 className="app-section-title">H3 提示词</h2>
                <div className="app-header-actions">
                <Select size="small" value={chapter?.id} onChange={setChapterId} style={{ minWidth: 200 }} placeholder="选择章节" options={project.chapters.map((item) => ({ value: item.id, label: `第${item.seq}章 ${item.title}` }))} />
                <Tag color={plan.length ? "blue" : "default"}>H3 草案 {plan.length} 镜</Tag>
                <div className="flex-1" />
                <Tooltip title={!hasAssets ? "请先去素材页生成素材" : planComplete ? "已有完整草案直接编辑，不重复生成" : "每次生成一镜完整 H3，保存后自动继续；中断后可从已保存位置续跑"}>
                    <Button data-execute-action size="small" type="primary" icon={<Cpu className="size-3.5" />} disabled={busy || !chapter || !(chapter.content.trim() || chapter.outline.trim()) || !hasAssets || cloudBlocked || planComplete} onClick={() => void runH3()}>
                        {partial ? "继续 H3 草案" : "生成 H3 草案"}
                    </Button>
                </Tooltip>
                <Tooltip title={existingShots.length ? "已有分镜保留，草案编辑不会覆盖已有分镜" : "将本章草案落成分镜，不再调用模型"}>
                    <Button data-execute-action size="small" icon={<LayoutList className="size-3.5" />} disabled={busy || !planComplete || Boolean(existingShots.length)} onClick={() => void runStoryboard()}>
                        根据草案生成分镜
                    </Button>
                </Tooltip>
                </div>
            </div>

            <div className="rounded-lg bg-muted px-3 py-2 text-xs leading-5 text-muted-foreground">素材 → H3 提示词 → 分镜。六段内容失焦自动保存到本章草案；不改已有分镜、图片或视频。分镜只是草案落地，不再调用模型。</div>
            {partial ? <Alert type="info" showIcon message={`已保存 ${plan.length} 镜，本章尚未全部完成；继续生成只补下一镜，全部完成后再落成分镜。`} /> : null}
            {!hasAssets ? <Alert type="warning" showIcon message="素材库为空，请先生成素材再生成 H3 草案" action={<Button size="small" onClick={onOpenAssets}>去素材页</Button>} /> : null}
            {cloudBlocked && !plan.length ? <Alert type="warning" showIcon message="生成新草案需要配置云端模型；已有草案生成分镜无需模型" action={<Button size="small" onClick={drama.openCloudSettings}>去配置</Button>} /> : null}
            {legacy ? <Alert type="info" showIcon message="旧数据兼容：正在展示已有分镜中的 H3 提示词，无需重新生成；原分镜和媒体保留。" /> : existingShots.length ? <Alert type="info" showIcon message="本章已有分镜，编辑草案不会覆盖它们；请在分镜页管理已有结果。" /> : null}

            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
                {shots.length ? <Collapse size="small" items={shots.map((shot) => ({
                    key: `${chapter?.id}-${shot.id}-${legacy ? "legacy" : "draft"}`,
                    label: <Space size={6} wrap><span>{shot.seq}. {shot.title}</span><Tag className="!m-0">{shot.duration}s</Tag><Tag className="!m-0" color={legacy ? "default" : "blue"}>{legacy ? "旧分镜 · 只读" : "草案"}</Tag></Space>,
                    children: <div className="space-y-3">
                        <div className="text-xs text-muted-foreground">{[shot.shotType, shot.cameraAngle, shot.storyBeat].filter(Boolean).join(" · ")}</div>
                        {shot.continuity ? <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs leading-6">
                            <div><strong>开场状态：</strong>{shot.continuity.openingState}</div>
                            <div><strong>结束状态：</strong>{shot.continuity.closingState}</div>
                            <div><strong>站位与轴线：</strong>{shot.continuity.screenDirection}</div>
                        </div> : null}
                        {H3_FIELDS.map(([field, label]) => <label key={field} className="block text-xs text-muted-foreground">
                            {label} · {field}
                            <Input.TextArea className="mt-1 text-xs" autoSize={{ minRows: 2, maxRows: 12 }} key={`${shot.id}-${field}`} value={drafts[`${chapter?.id}:${shot.id}:${field}`] ?? shot.h3Prompt?.[field] ?? ""} onChange={(event) => setDrafts((saved) => ({ ...saved, [`${chapter?.id}:${shot.id}:${field}`]: event.target.value }))} readOnly={legacy || busy} onBlur={(event) => {
                                if (!legacy && event.target.value !== (shot.h3Prompt?.[field] || "")) updateField(shot.id, field, event.target.value);
                            }} />
                        </label>)}
                        <Button size="small" icon={<ClipboardCopy className="size-3.5" />} onClick={() => void copy(formatH3Prompt(shot.h3Prompt))}>复制六段提示词</Button>
                    </div>,
                }))} /> : <div className="rounded-xl border border-dashed border-border bg-card py-12">
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={!chapter ? "还没有章节：请在小说页建立章节，或在 Agent 中填写故事想法直接开始" : "本章还没有 H3 草案，请先生成素材，再点「生成 H3 草案」"} />
                </div>}
            </div>
        </div>
    );
}
