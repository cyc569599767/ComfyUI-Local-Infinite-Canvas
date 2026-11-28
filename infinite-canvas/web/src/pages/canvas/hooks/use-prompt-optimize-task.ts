import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { requestPromptOptimize } from "@/services/api/image";
import { cancelPromptOptimizeTask, createPromptOptimizeTaskId, PromptOptimizeTaskError, waitForPromptOptimizeTask } from "@/services/api/prompt-optimize-task";
import { LOCAL_GATEWAY_BASE_URL } from "@/constant/app-mode";
import { flushCanvasStore, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { AiConfig } from "@/stores/use-config-store";
import type { CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";

export type OptimizeParams = Parameters<typeof requestPromptOptimize>[1];
export type PrepareOptimization = (signal: AbortSignal) => Promise<OptimizeParams>;
type Job = { id: string; controller: AbortController; submitted: boolean };
const gateway = { baseUrl: LOCAL_GATEWAY_BASE_URL, apiKey: "local" };

export function usePromptOptimizeTask({ projectId, projectLoaded, nodesRef, setNodes }: {
    projectId: string; projectLoaded: boolean; nodesRef: MutableRefObject<CanvasNodeData[]>; setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
}) {
    const jobs = useRef(new Map<string, Job>());
    const lifecycle = useRef(0);
    const activeProject = useRef(projectId);
    activeProject.current = projectId;
    const patch = useCallback((nodeId: string, metadata: Partial<CanvasNodeMetadata>, taskId?: string) => {
        if (activeProject.current !== projectId) return false;
        const node = nodesRef.current.find(n => n.id === nodeId);
        if (!node || (taskId && node.metadata?.promptOptimizeTaskId !== taskId)) return false;
        const next = nodesRef.current.map(n => n.id === nodeId ? { ...n, metadata: { ...n.metadata, ...metadata } } : n);
        nodesRef.current = next;
        setNodes(next);
        useCanvasStore.getState().updateProject(projectId, { nodes: next });
        return true;
    }, [nodesRef, projectId, setNodes]);

    const execute = useCallback(async (nodeId: string, config?: AiConfig, prepare?: PrepareOptimization, source?: string) => {
        if (jobs.current.has(nodeId)) return;
        const node = nodesRef.current.find(n => n.id === nodeId);
        if (!node) return;
        const previousId = node.metadata?.promptOptimizeTaskId;
        const retrySubmit = Boolean(prepare && node.metadata?.promptOptimizeTaskNotFound);
        const id = previousId || createPromptOptimizeTaskId();
        const controller = new AbortController();
        const job = { id, controller, submitted: Boolean(previousId && !retrySubmit) };
        jobs.current.set(nodeId, job);
        const current = () => jobs.current.get(nodeId) === job && !controller.signal.aborted;
        patch(nodeId, {
            promptOptimizeTaskId: id, promptOptimizeKind: "h3", promptOptimizeStatus: node.metadata?.promptOptimizeStatus === "cancelling" ? "cancelling" : "running",
            promptOptimizeError: undefined, promptOptimizeTaskNotFound: undefined,
            promptOptimizeStartedAt: previousId ? node.metadata?.promptOptimizeStartedAt || Date.now() : Date.now(),
            ...(source !== undefined ? { promptOptimizeSource: source, composerContent: source } : {}),
        });
        try {
            await flushCanvasStore();
            const onProgress = (task: { status: string }) => {
                if (!current()) return;
                if (["queued", "running", "cancelling"].includes(task.status)) {
                    const stopping = nodesRef.current.find(n => n.id === nodeId)?.metadata?.promptOptimizeStatus === "cancelling";
                    patch(nodeId, { promptOptimizeStatus: stopping ? "cancelling" : task.status as "queued" | "running" | "cancelling" }, id);
                }
            };
            let result;
            if (previousId && !retrySubmit) {
                result = await waitForPromptOptimizeTask(gateway, { id }, { signal: controller.signal, onProgress });
            } else {
                if (!prepare || !config) throw new Error("缺少优化任务的提交参数");
                const params = await prepare(controller.signal);
                if (!current()) return;
                result = await requestPromptOptimize(config, { ...params, taskId: id }, {
                    signal: controller.signal, onProgress,
                    onTaskCreated: async () => {
                        await flushCanvasStore();
                        if (current()) job.submitted = true;
                    },
                });
            }
            if (!current()) return;
            patch(nodeId, { promptOptimizeStatus: "done", promptOptimizePrompt: result.prompt, promptOptimizeError: undefined, promptOptimizeTaskId: undefined, promptOptimizeTaskNotFound: undefined }, id);
            await flushCanvasStore();
        } catch (error) {
            if (!current()) return;
            const known = error instanceof PromptOptimizeTaskError;
            patch(nodeId, {
                promptOptimizeStatus: known && error.status === "cancelled" ? "cancelled" : "error",
                promptOptimizeError: known && error.status === "cancelled" ? undefined : error instanceof Error ? error.message : "优化失败",
                promptOptimizeTaskNotFound: known && error.notFound,
                ...(known && error.terminal ? { promptOptimizeTaskId: undefined } : {}),
            }, id);
            await flushCanvasStore().catch(() => undefined);
        } finally {
            if (jobs.current.get(nodeId) === job) jobs.current.delete(nodeId);
        }
    }, [nodesRef, patch]);

    const stop = useCallback(async (nodeId: string) => {
        const node = nodesRef.current.find(n => n.id === nodeId);
        const id = node?.metadata?.promptOptimizeTaskId;
        if (!id) return;
        const epoch = lifecycle.current;
        const current = () => lifecycle.current === epoch && activeProject.current === projectId && nodesRef.current.find(n => n.id === nodeId)?.metadata?.promptOptimizeTaskId === id;
        const job = jobs.current.get(nodeId);
        patch(nodeId, { promptOptimizeStatus: "cancelling", promptOptimizeError: undefined }, id);
        try {
            await flushCanvasStore();
            if (!current()) return;
            // 素材准备阶段还没提交时仅停止准备；已提交的任务要等服务端确认取消。
            const state = job && !job.submitted ? { status: "cancelled", result: undefined } : await cancelPromptOptimizeTask(gateway, id);
            if (!current()) return;
            if ("cancelFailed" in state && state.cancelFailed) throw new Error("下游尚未确认取消，任务编号已保留，请再次停止");
            if (state.status === "cancelling") {
                if (!jobs.current.has(nodeId)) void execute(nodeId);
                return;
            }
            if (job) { job.controller.abort("cancel-confirmed"); jobs.current.delete(nodeId); }
            if (state.status === "completed" && state.result?.prompt) {
                patch(nodeId, { promptOptimizeStatus: "done", promptOptimizePrompt: state.result.prompt, promptOptimizeTaskId: undefined, promptOptimizeError: undefined }, id);
            } else if (state.status === "cancelled") {
                patch(nodeId, { promptOptimizeStatus: "cancelled", promptOptimizeTaskId: undefined, promptOptimizeError: undefined }, id);
            } else {
                throw new Error("尚未确认取消，请重试停止或继续查询");
            }
            await flushCanvasStore();
        } catch (error) {
            if (!current()) return;
            // 未确认不能清掉任务号；刷新后仍可追踪，按钮也可再次停止。
            patch(nodeId, { promptOptimizeStatus: "running", promptOptimizeError: error instanceof Error ? error.message : "取消失败，请重试" }, id);
            await flushCanvasStore();
        }
    }, [execute, nodesRef, patch, projectId]);

    useEffect(() => {
        if (!projectLoaded) return;
        for (const node of nodesRef.current) {
            if (node.metadata?.promptOptimizeTaskId) {
                void execute(node.id);
                if (node.metadata.promptOptimizeStatus === "cancelling") void stop(node.id);
            }
            else if (node.metadata?.promptOptimizeKind === "h3" && ["queued", "running", "cancelling"].includes(node.metadata?.promptOptimizeStatus || "")) {
                patch(node.id, { promptOptimizeStatus: "error", promptOptimizeError: "旧版优化任务没有保存任务编号，请重新优化；原提示词已保留。" });
            }
        }
        // 只在项目恢复时续查，节点更新不能再次提交。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectLoaded]);

    useEffect(() => () => {
        lifecycle.current += 1;
        for (const job of jobs.current.values()) job.controller.abort("page-detach");
        jobs.current.clear();
    }, [projectId]);

    return { startPromptOptimization: execute, stopPromptOptimization: stop };
}
