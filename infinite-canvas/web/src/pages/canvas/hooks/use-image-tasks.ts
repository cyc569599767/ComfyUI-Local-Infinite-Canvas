import { useCallback, useEffect, useMemo, useRef } from "react";
import type { MutableRefObject } from "react";
import { createImageTaskId, cancelImageTask, ImageTaskError, waitForImageTask, type ImageTaskReference } from "@/services/api/image-task";
import { imageTaskBaseUrl, requestEdit, requestGeneration } from "@/services/api/image";
import { uploadImage } from "@/services/image-storage";
import { flushCanvasStore, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { applyCanvasImageTaskResult, failCanvasImageTask, hasCanvasImageTask } from "@/lib/canvas/image-tasks";
import type { AiConfig } from "@/stores/use-config-store";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";

/** 页面只持有查询器；任务引用在POST之前写入原画布，卸载绝不取消后台采样。 */
export function useCanvasImageTasks({ projectId, nodesRef, connectionsRef, setNodes, onError }: {
    projectId: string;
    nodesRef: MutableRefObject<CanvasNodeData[]>;
    connectionsRef: MutableRefObject<CanvasConnection[]>;
    setNodes: (nodes: CanvasNodeData[]) => void;
    onError: (message: string) => void;
}) {
    const mounted = useRef(true);
    const active = useRef(new Map<string, AbortController>());
    const stopped = useRef(new Set<string>());
    const commit = useCallback((update: (nodes: CanvasNodeData[]) => CanvasNodeData[]) => {
        if (!mounted.current) return;
        const next = update(nodesRef.current);
        nodesRef.current = next;
        setNodes(next);
        useCanvasStore.getState().updateProject(projectId, { nodes: next, connections: connectionsRef.current });
    }, [projectId, nodesRef, connectionsRef, setNodes]);
    const patch = useCallback((nodeId: string, update: (node: CanvasNodeData) => CanvasNodeData) => {
        commit(nodes => {
            const next = nodes.map(node => node.id === nodeId ? update(node) : node);
            const target = next.find(n => n.id === nodeId);
            const originId = target?.metadata?.imageTaskOriginId;
            if (!originId || originId === nodeId || hasCanvasImageTask(target!)) return next;
            return next.map(node => node.id === originId && node.type === "config" ? { ...node, metadata: { ...node.metadata,
                status: next.some(n => n.metadata?.imageTaskOriginId === originId && hasCanvasImageTask(n)) ? "loading" : target!.metadata?.status,
                errorDetails: target!.metadata?.errorDetails,
            } } : node);
        });
    }, [commit]);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            for (const controller of active.current.values()) controller.abort("page-unload");
            active.current.clear();
        };
    }, [projectId]);

    const follow = useCallback(async (nodeId: string, task: ImageTaskReference & { imageId: string; phase?: "prepared" | "submitting" | "accepted" }, controller: AbortController, submit?: (beforePost: () => Promise<void>) => Promise<unknown>) => {
        const current = () => mounted.current && !controller.signal.aborted && nodesRef.current.some(n => n.id === nodeId && hasCanvasImageTask(n, task.id));
        let submitting = !submit;
        try {
            if (submit) {
                controller.signal.throwIfAborted();
                if (stopped.current.has(nodeId)) throw new ImageTaskError("已取消尚未提交的图片任务", true, "cancelled");
                await submit(async () => {
                    if (!current() || stopped.current.has(nodeId)) throw new ImageTaskError("已取消尚未提交的图片任务", true, "cancelled");
                    patch(nodeId, n => ({ ...n, metadata: { ...n.metadata, imageTasks: n.metadata?.imageTasks?.map(t => t.id === task.id ? { ...t, phase: "submitting" as const } : t) } }));
                    await flushCanvasStore();
                    controller.signal.throwIfAborted();
                    if (stopped.current.has(nodeId)) throw new ImageTaskError("已取消尚未提交的图片任务", true, "cancelled");
                    submitting = true;
                });
            } else if (task.phase === "prepared") {
                throw new ImageTaskError("页面离开时该图片尚未提交，未自动重新生成。", true);
            }
            if (!current()) return;
            const result = await waitForImageTask(task, {
                signal: controller.signal,
                onProgress: progress => {
                    if (!current()) return;
                    patch(nodeId, n => ({ ...n, metadata: { ...n.metadata, status: "loading", errorDetails: undefined,
                        ...(progress.steps ? { stepProgress: progress.steps } : {}),
                        imageTasks: n.metadata?.imageTasks?.map(t => t.id === task.id ? { ...t, status: progress.status, phase: "accepted" as const } : t),
                    } }));
                },
            });
            if (!current()) return;
            const image = await uploadImage(result[0].dataUrl, { signal: controller.signal });
            if (!current()) return;
            patch(nodeId, n => applyCanvasImageTaskResult(n, task.id, image));
            await flushCanvasStore();
        } catch (error) {
            if (!mounted.current || controller.signal.aborted) return;
            const message = error instanceof Error ? error.message : "图片任务查询失败，已保留原任务ID。";
            patch(nodeId, n => failCanvasImageTask(n, task.id, message, !submitting || error instanceof ImageTaskError && error.terminal));
            await flushCanvasStore().catch(() => {});
            onError(message);
        }
    }, [nodesRef, onError, patch]);

    const resume = useCallback(async (node: CanvasNodeData) => {
        if (!node.metadata?.imageTasks?.length || active.current.has(node.id)) return;
        const controller = new AbortController(); active.current.set(node.id, controller);
        try {
            await Promise.all(node.metadata.imageTasks.map(task => follow(node.id, task, controller)));
        } finally { if (active.current.get(node.id) === controller) active.current.delete(node.id); }
    }, [follow]);

    const start = useCallback(async ({ nodeId, originNodeId, imageIds, config, prompt, references }: {
        nodeId: string; originNodeId: string; imageIds: string[]; config: AiConfig; prompt: string; references: ReferenceImage[];
    }) => {
        if (active.current.has(nodeId)) return;
        const baseUrl = imageTaskBaseUrl(config);
        if (!baseUrl) throw new Error("此图片通道不支持本地后台任务。");
        const controller = new AbortController(); active.current.set(nodeId, controller); stopped.current.delete(nodeId);
        const tasks = imageIds.map(imageId => ({ id: createImageTaskId(), baseUrl, imageId, status: "queued" as const, phase: "prepared" as const }));
        try {
            patch(nodeId, n => ({ ...n, metadata: { ...n.metadata, imageTasks: tasks, imageTaskOriginId: originNodeId, status: "loading", errorDetails: undefined, generationStartedAt: Date.now() } }));
            // 整批 ID 和空产物槽位都已保存，才允许任何生成POST。
            await flushCanvasStore();
            controller.signal.throwIfAborted();
            await Promise.all(tasks.map(task => follow(nodeId, task, controller, beforePost => references.length
                ? requestEdit({ ...config, count: "1" }, prompt, references, { task, submitOnly: true, signal: controller.signal, onTaskSubmitting: beforePost })
                : requestGeneration({ ...config, count: "1" }, prompt, { task, submitOnly: true, signal: controller.signal, onTaskSubmitting: beforePost }))));
        } catch (error) {
            if (!mounted.current || controller.signal.aborted) return;
            // 提交前落盘失败没有生成POST，不能留下可以误查的幽灵任务。
            patch(nodeId, n => ({ ...n, metadata: { ...n.metadata, imageTasks: undefined, status: "error", errorDetails: "图片任务记录保存失败，未提交生成。", generationStartedAt: undefined,
                images: n.metadata?.images?.map(i => imageIds.includes(i.id) ? { ...i, status: "error", errorDetails: "任务记录保存失败" } : i),
            } }));
            throw error;
        } finally { if (active.current.get(nodeId) === controller) active.current.delete(nodeId); }
    }, [follow, patch]);

    const cancel = useCallback(async (nodeId: string) => {
        const node = nodesRef.current.find(n => n.id === nodeId);
        if (!node?.metadata?.imageTasks?.length) return;
        stopped.current.add(nodeId);
        // 不先清ID/改idle；只有网关确认终态后才由查询器移除引用。
        const results = await Promise.allSettled(node.metadata.imageTasks.map(task => cancelImageTask(task)));
        const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failures.length) onError("部分图片任务未确认取消，已保留任务ID并继续查询；请勿重复生成。");
        if (!active.current.has(nodeId)) await resume(node);
    }, [nodesRef, onError, resume]);
    return useMemo(() => ({ commit, start, resume, cancel, isActive: (nodeId: string) => active.current.has(nodeId) }), [commit, start, resume, cancel]);
}
