import { Alert, Button, Input, InputNumber, Select, Tag } from "antd";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { WorkflowModelConfigDialog } from "@/components/layout/workflow-model-config-dialog";
import { fetchRegisteredWorkflows, fetchWorkflowModels, type RegisteredWorkflow, type WorkflowModelConfig } from "@/services/api/resources";
import { ANIME_TO_REAL_SIZES, ANIME_TO_REAL_WORKFLOW, ANIME_TO_REAL_LOCAL6_WORKFLOW, ANIME_TO_REAL_SIGMAS } from "@/lib/anime-to-real";
import type { AiConfig } from "@/stores/use-config-store";

export function AnimeSettings({ config, onChange, busy, onReady }: { config: AiConfig; onChange: (patch: Partial<AiConfig>) => void; busy: boolean; onReady: (ready: boolean) => void }) {
    const { i18n } = useTranslation();
    const zh = i18n.language.startsWith("zh");
    const workflowId = config.model;
    const local6 = workflowId === ANIME_TO_REAL_LOCAL6_WORKFLOW;
    const [workflow, setWorkflow] = useState<RegisteredWorkflow | null>(null);
    const [models, setModels] = useState<WorkflowModelConfig | null>(null);
    const [error, setError] = useState("");
    const [checking, setChecking] = useState(false);
    const [open, setOpen] = useState(false);
    const serial = useRef(0);
    const refresh = async () => {
        const request = ++serial.current;
        setChecking(true);
        setError("");
        onReady(false);
        try {
            const [entries, modelConfig] = await Promise.all([fetchRegisteredWorkflows(), fetchWorkflowModels(workflowId)]);
            if (request !== serial.current) return;
            const entry = entries.find((item) => item.id === workflowId);
            if (!entry) throw new Error(zh ? "未找到动漫转真人工作流，请更新并重启网关。" : "Workflow not registered. Update and restart the gateway.");
            setWorkflow(entry);
            setModels(modelConfig);
            const ready =
                entry.enabled !== false && entry.availability?.available === true && !modelConfig.offline && modelConfig.fields.length > 0 && modelConfig.fields.every((field) => field.available && !field.compatibilityError && !field.missingNode);
            onReady(ready);
            if (!ready)
                setError(
                    [
                        ...(entry.availability?.problems || []).map((item) => item.message),
                        ...modelConfig.fields.filter((field) => !field.available || field.compatibilityError || field.missingNode).map((field) => field.compatibilityError || `${zh ? "缺少" : "Missing"}: ${field.value}`),
                        modelConfig.offline ? (zh ? "ComfyUI 离线" : "ComfyUI is offline") : "",
                    ]
                        .filter(Boolean)
                        .join("\n") || (zh ? "工作流暂不可用，请检查本地权重并重新检测。" : "Workflow unavailable. Check local weights and refresh."),
                );
        } catch (e) {
            if (request === serial.current) setError(e instanceof Error ? e.message : String(e));
        } finally {
            if (request === serial.current) setChecking(false);
        }
    };
    useEffect(() => {
        setWorkflow(null);
        setModels(null);
        setOpen(false);
        void refresh();
        return () => {
            serial.current++;
        };
    }, [workflowId]);
    const param = (key: string, value: unknown) => onChange({ params: { ...config.params, [key]: value } });
    return (
        <div className="col-span-2 space-y-3">
            <label className="block text-xs">
                {zh ? "工作流版本" : "Workflow profile"}
                <Select
                    className="mt-1 w-full"
                    aria-label={zh ? "工作流版本" : "Workflow profile"}
                    disabled={busy}
                    value={workflowId}
                    options={[
                        { value: ANIME_TO_REAL_LOCAL6_WORKFLOW, label: zh ? "本地已有权重 · 6 步版" : "Installed weights · 6 steps" },
                        { value: ANIME_TO_REAL_WORKFLOW, label: zh ? "原始参考工作流 · 8 步" : "Original reference · 8 steps" },
                    ]}
                    onChange={(model) => {
                        onReady(false);
                        onChange({ model, imageModel: model, params: { ...config.params, steps: model === ANIME_TO_REAL_LOCAL6_WORKFLOW ? 6 : 8, cfg: 1 } });
                    }}
                />
            </label>
            <div className="rounded-lg border border-stone-200 p-2.5 dark:border-stone-700">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <Tag color="blue">Qwen Image 2.1</Tag>
                    <span className="text-xs text-stone-500">{zh ? "本地 ComfyUI · 独立工作流" : "Local ComfyUI · Dedicated workflow"}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                    <Button size="small" disabled={busy || checking} onClick={() => setOpen(true)}>
                        {zh ? "配置本地权重" : "Local weights"}
                    </Button>
                    <Button size="small" loading={checking} onClick={() => void refresh()}>
                        {zh ? "重新检测" : "Check again"}
                    </Button>
                </div>
                {error ? (
                    <Alert
                        className="mt-2"
                        type="warning"
                        showIcon
                        title={zh ? "工作流尚未就绪" : "Workflow not ready"}
                        description={
                            <details>
                                <summary className="cursor-pointer text-xs">{zh ? "查看原因 / 缺失权重" : "Details / missing weights"}</summary>
                                <p className="mt-1 whitespace-pre-wrap break-all text-xs">{error}</p>
                            </details>
                        }
                    />
                ) : !checking && models ? (
                    <p className="mt-2 text-xs text-emerald-700 dark:text-emerald-300">{zh ? "节点与权重检查通过，兼容性仍需实际生成验证" : "Dependencies found; generation compatibility still needs validation"}</p>
                ) : null}
                <details className="app-help mt-2">
                    <summary>{zh ? "模型与采样说明" : "Model and sampling details"}</summary>
                    <p>
                    {local6
                        ? zh
                            ? "本地 BF16 主模型 + INT8 编码器 + Anime2Real + 6 步加速 LoRA。固定 6 步 / CFG 1 / 专用 sigma；不下载、不混用 Turbo。"
                            : "Local BF16 model + INT8 encoder + Anime2Real + 6-step LoRA. Fixed 6 steps / CFG 1 / dedicated sigmas. No downloads or Turbo mixing."
                        : zh
                          ? "保留原工作流双 LoRA、8 步、CFG 1。仅使用本地文件，不下载、不自动替换相近权重；选择候选不代表兼容。"
                          : "Original dual-LoRA chain, 8 steps, CFG 1. Local files only; no downloads or automatic substitutions. Availability does not guarantee compatibility."}
                    </p>
                </details>
                {local6 ? (
                    <details className="mt-1 text-[11px] text-stone-500">
                        <summary className="cursor-pointer">{zh ? "查看固定采样序列" : "Fixed sampling schedule"}</summary>
                        <p className="break-all">{ANIME_TO_REAL_SIGMAS}</p>
                    </details>
                ) : null}
            </div>
            <div className="grid grid-cols-2 gap-2">
                <label className="col-span-2 text-xs">
                    {zh ? "输出尺寸" : "Output size"}
                    <Select
                        aria-label={zh ? "输出尺寸" : "Output size"}
                        className="mt-1 w-full"
                        value={config.size}
                        onChange={(size) => onChange({ size })}
                        options={ANIME_TO_REAL_SIZES.map((value) => ({ value, label: value === "auto" ? (zh ? "跟随原图尺寸" : "Match input size") : `${value.replace("x", " × ")}` }))}
                    />
                </label>
                <label className="text-xs">
                    {zh ? "采样步数" : "Steps"}
                    <InputNumber disabled={local6} aria-label={zh ? "采样步数" : "Steps"} className="!mt-1 !w-full" min={1} max={50} precision={0} value={Number(config.params?.steps ?? 8)} onChange={(value) => param("steps", value ?? 8)} />
                </label>
                <label className="text-xs">
                    CFG
                    <InputNumber disabled={local6} aria-label="CFG" className="!mt-1 !w-full" min={0} max={20} step={0.5} value={Number(config.params?.cfg ?? 1)} onChange={(value) => param("cfg", value ?? 1)} />
                </label>
                <label className="text-xs">
                    {zh ? "种子（留空随机）" : "Seed (blank = random)"}
                    <InputNumber
                        aria-label={zh ? "种子" : "Seed"}
                        className="!mt-1 !w-full"
                        min={0}
                        max={Number.MAX_SAFE_INTEGER}
                        precision={0}
                        value={typeof config.params?.seed === "number" ? config.params.seed : null}
                        onChange={(value) => param("seed", value ?? undefined)}
                    />
                </label>
                <label className="text-xs">
                    {zh ? "生成张数" : "Count"}
                    <InputNumber aria-label={zh ? "生成张数" : "Count"} className="!mt-1 !w-full" min={1} max={10} precision={0} value={Number(config.count)} onChange={(value) => onChange({ count: String(value || 1) })} />
                </label>
                {local6 ? (
                    <label className="col-span-2 text-xs">
                        {zh ? "真人化 LoRA 强度" : "Realism LoRA strength"}
                        <InputNumber
                            aria-label={zh ? "真人化 LoRA 强度" : "Realism LoRA strength"}
                            className="!mt-1 !w-full"
                            min={0}
                            max={2}
                            step={0.1}
                            value={Number(config.params?.realismStrength ?? 1)}
                            onChange={(value) => param("realismStrength", value ?? 1)}
                        />
                    </label>
                ) : null}
                <label className="col-span-2 text-xs">
                    {zh ? "负向提示词" : "Negative prompt"}
                    <Input.TextArea aria-label={zh ? "负向提示词" : "Negative prompt"} className="mt-1" rows={2} value={String(config.params?.negativePrompt || "")} onChange={(event) => param("negativePrompt", event.target.value)} />
                </label>
            </div>
            <WorkflowModelConfigDialog
                workflow={open ? workflow || { id: workflowId, name: workflowId, label: zh ? (local6 ? "动漫转真人 · 本地6步" : "动漫转真人 · 原始版") : "Anime to Real", type: "image" } : null}
                onClose={() => setOpen(false)}
                onSaved={() => void refresh()}
            />
        </div>
    );
}
