import fsp from "node:fs/promises";
import path from "node:path";

import { writeJsonAtomic } from "./util.js";

// 仅用于旧安装的初始值；运行时统一从可持久化的设置读取，不在各业务模块写死。
export const DEFAULT_LOCAL_LLM_SETTINGS = Object.freeze({
  model: "Qwen3.5-9B-Q4_K_M.gguf",
  mmproj: "mmproj-BF16.gguf",
  chatHandler: "Qwen3.5",
});

export class LocalLlmConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "LocalLlmConfigError";
    this.status = 400;
    this.code = "local_llm_invalid_config";
  }
}

function modelName(value, field, optional = false) {
  if (typeof value !== "string") throw new LocalLlmConfigError(`${field}必须是模型文件名`);
  const name = value.trim();
  if (optional && (!name || name === "None")) return "None";
  // ComfyUI 下拉值可带相对子目录，但不是任意磁盘路径或下载 URL。
  if (!name || name.length > 512 || /[\x00-\x1f\x7f]/.test(name) || /^(?:[\\/]|[a-z]:|\w+:\/\/)/i.test(name)
    || name.replace(/\\/g, "/").split("/").includes("..") || !/\.gguf$/i.test(name)) {
    throw new LocalLlmConfigError(`${field}请填写 ComfyUI 中的 GGUF 文件名（可含相对子目录），不能使用绝对路径或 URL`);
  }
  return name;
}

export function normalizeLocalLlmSettings(input, current = DEFAULT_LOCAL_LLM_SETTINGS) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new LocalLlmConfigError("本地 LLM 配置格式无效");
  const model = modelName(input.model ?? current.model, "本地 LLM 模型");
  const changed = model !== current.model;
  const mmproj = modelName(input.mmproj ?? (changed ? "None" : current.mmproj), "视觉投影", true);
  const chatHandler = input.chatHandler ?? (changed ? "None" : current.chatHandler);
  if (typeof chatHandler !== "string" || chatHandler.trim().length > 128 || /[\x00-\x1f\x7f]/.test(chatHandler)) {
    throw new LocalLlmConfigError("视觉对话处理器格式无效");
  }
  return { model, mmproj, chatHandler: chatHandler.trim() || "None" };
}

export function createLocalLlmStore({ dataDir, logger } = {}) {
  const file = path.join(dataDir, "local-llm.json");
  let settings = { ...DEFAULT_LOCAL_LLM_SETTINGS };
  let configured = false;
  let saving = Promise.resolve();
  const snapshot = () => ({ ...settings });

  async function load() {
    try {
      const saved = JSON.parse((await fsp.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
      settings = normalizeLocalLlmSettings(saved);
      configured = true;
    } catch (error) {
      if (error?.code !== "ENOENT") logger?.warn?.(`读取本地 LLM 配置失败：${error.message}`);
    }
    return snapshot();
  }

  function save(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new LocalLlmConfigError("本地 LLM 配置格式无效");
    const patch = { ...input };
    // 磁盘写入成功才发布新配置；并发保存顺序与最终落盘保持一致。
    const operation = saving.catch(() => {}).then(async () => {
      const next = normalizeLocalLlmSettings(patch, settings);
      await writeJsonAtomic(file, next);
      settings = next;
      configured = true;
      return snapshot();
    });
    saving = operation;
    return operation;
  }

  // 未保存过新配置时保留旧模板的显式模型别名；保存后由新配置统一接管。
  return { load, save, snapshot, model: () => settings.model, overrides: () => configured ? snapshot() : null };
}

export async function resolveLocalLlmModel(source = DEFAULT_LOCAL_LLM_SETTINGS.model) {
  return modelName(typeof source === "function" ? await source() : source, "本地 LLM 模型");
}

/** 覆盖模板中的 LLM，而不是改动图像/视频底模或 Florence 模型。调用方传入本次请求的快照。 */
export function applyLocalLlmSettings(workflow, settings) {
  if (!settings) return workflow;
  const selected = normalizeLocalLlmSettings(settings);
  for (const node of Object.values(workflow)) {
    const inputs = node?.inputs;
    if (!inputs) continue;
    if (node.class_type === "llama_cpp_model_loader") {
      const hasVision = Boolean(inputs.mmproj && inputs.mmproj !== "None");
      if (hasVision) {
        const missing = [];
        if (selected.mmproj === "None") missing.push("视觉投影（mmproj）");
        if (selected.chatHandler === "None") missing.push("聊天处理器（chat handler）");
        if (missing.length) {
          throw new LocalLlmConfigError(`看图推理尚未配置${missing.join("和")}，当前值为 None。请在“配置与用户偏好 → 本地 LLM”中刷新候选列表，选择与当前模型配套的选项并点击“保存本地 LLM”；纯文本任务可保留 None`);
        }
      }
      inputs.model = selected.model;
      inputs.mmproj = hasVision ? selected.mmproj : "None";
      inputs.chat_handler = hasVision ? selected.chatHandler : "None";
    } else if (["QwenTE_ModelLoader", "TE_Qwen_Image_2_1_Prompt_Enhancer"].includes(node.class_type)) {
      inputs["主模型"] = selected.model;
      if ("mmproj" in inputs) inputs.mmproj = selected.mmproj;
    }
  }
  return workflow;
}

/** 候选来自正在运行的 ComfyUI 节点声明，不假设用户安装的是哪一个模型。 */
export function localLlmOptions(objectInfo) {
  const options = (classType, field) => {
    const input = objectInfo?.[classType]?.input;
    const definition = input?.required?.[field] ?? input?.optional?.[field];
    return Array.isArray(definition?.[0]) ? definition[0] : Array.isArray(definition?.[1]?.options) ? definition[1].options : [];
  };
  const strings = (values) => [...new Set(values.filter((value) => typeof value === "string" && value.trim()))];
  return {
    models: strings(options("llama_cpp_model_loader", "model")).filter((name) => /\.gguf$/i.test(name)),
    mmprojs: strings(["None", ...options("llama_cpp_model_loader", "mmproj")]),
    chatHandlers: strings(["None", ...options("llama_cpp_model_loader", "chat_handler")]),
  };
}
