import type { CanvasNodeData } from "@/types/canvas";
import type { Model3DTaskResult } from "@/services/api/model3d-task";

export function applyModel3DTaskResult(node: CanvasNodeData, result: Model3DTaskResult): CanvasNodeData {
    return {
        ...node,
        metadata: {
            ...node.metadata,
            status: "success",
            errorDetails: undefined,
            model3dTaskId: undefined,
            model3dTaskNotFound: undefined,
            model3dEngine: result.engine,
            model3d: {
                url: result.modelUrl, bytes: result.modelBytes, filename: result.fileName,
                format: result.engine === "idol" ? "ply" : "glb",
                ...(result.engine === "idol" ? { mode: result.mode, steps: 50 } : { steps: result.resolution }),
            },
            ...(result.engine === "idol" && result.seed != null ? { seed: String(result.seed) } : {}),
        },
    };
}

export const MODEL3D_NODE_TYPE = "model3d";
export const MODEL3D_DEFAULT_SIZE = { width: 520, height: 580 };
export const STAGE3D_NODE_TYPE = "stage3d";
export const STAGE3D_DEFAULT_SIZE = { width: 1000, height: 680 };
