import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { applyLocalLlmSettings, createLocalLlmStore, DEFAULT_LOCAL_LLM_SETTINGS, localLlmOptions, normalizeLocalLlmSettings } from "../src/local-llm.js";
import { createNovelAi } from "../src/novel-ai.js";
import { createDramaAi } from "../src/drama-ai.js";
import { createStoryboardAi } from "../src/storyboard-ai.js";

const custom = { model: "custom/story-model.gguf", mmproj: "custom/vision.gguf", chatHandler: "custom-handler" };

test("本地 LLM 配置保存、重载及并发写入，读取快照不可修改配置", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "local-llm-"));
  try {
    const store = createLocalLlmStore({ dataDir });
    assert.deepEqual(await store.load(), DEFAULT_LOCAL_LLM_SETTINGS);
    assert.equal(store.overrides(), null, "未配置时不覆盖原模板显式别名");
    await store.save(custom);
    store.snapshot().model = "mutated.gguf";
    assert.equal(store.model(), custom.model);
    assert.deepEqual(store.overrides(), custom);
    const reloaded = createLocalLlmStore({ dataDir });
    assert.deepEqual(await reloaded.load(), custom);
    assert.deepEqual(reloaded.overrides(), custom);
    await Promise.all([store.save({ model: "a.gguf" }), store.save({ model: "b.gguf" })]);
    assert.deepEqual(store.snapshot(), { model: "b.gguf", mmproj: "None", chatHandler: "None" });
    assert.deepEqual(await reloaded.load(), store.snapshot());
    await assert.rejects(() => store.save({ model: "" }), /GGUF/);
    assert.equal(store.model(), "b.gguf");
  } finally { await fs.rm(dataDir, { recursive: true, force: true }); }
});

test("保存失败不发布未落盘的新模型", async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "local-llm-failure-"));
  try {
    const blocked = path.join(temp, "not-a-directory");
    await fs.writeFile(blocked, "fixture");
    const store = createLocalLlmStore({ dataDir: blocked });
    await assert.rejects(() => store.save(custom));
    assert.deepEqual(store.snapshot(), DEFAULT_LOCAL_LLM_SETTINGS);
    assert.equal(store.overrides(), null);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("模型名校验支持相对子目录，拒绝空值、绝对路径与非 GGUF", () => {
  for (const model of ["", "  ", "../model.gguf", "C:\\models\\test.gguf", "/models/test.gguf", "https://example.org/model.gguf", "model.safetensors", "model\n.gguf", 123, {}]) {
    assert.throws(() => normalizeLocalLlmSettings({ model }), { code: "local_llm_invalid_config" });
  }
  assert.equal(normalizeLocalLlmSettings({ model: "  models\\story.gguf  " }).model, "models\\story.gguf");
  assert.deepEqual(normalizeLocalLlmSettings({ model: custom.model }), { model: custom.model, mmproj: "None", chatHandler: "None" });
});

test("模型列表来源于 ComfyUI，兼容 required/optional 与 options 两种格式", () => {
  assert.deepEqual(localLlmOptions({ llama_cpp_model_loader: { input: {
    required: { model: [[custom.model, custom.model, "None", "bad.bin"]], mmproj: ["COMBO", { options: [custom.mmproj] }] },
    optional: { chat_handler: [["None", custom.chatHandler]] },
  } } }), { models: [custom.model], mmprojs: ["None", custom.mmproj], chatHandlers: ["None", custom.chatHandler] });
  assert.deepEqual(localLlmOptions({}), { models: [], mmprojs: ["None"], chatHandlers: ["None"] });
});

test("全局配置覆盖 LLM 模板，不改图像底模或 Florence；纯文本禁用视觉投影", () => {
  const workflow = {
    1: { class_type: "llama_cpp_model_loader", inputs: { model: "old.gguf", mmproj: "None", chat_handler: "None" } },
    2: { class_type: "UNETLoader", inputs: { unet_name: "image.safetensors" } },
    3: { class_type: "TE_Qwen_Image_2_1_Prompt_Enhancer", inputs: { "主模型": "old.gguf", mmproj: "old-vision.gguf" } },
    4: { class_type: "DownloadAndLoadFlorence2Model", inputs: { model: "Florence" } },
  };
  applyLocalLlmSettings(workflow, custom);
  assert.equal(workflow[1].inputs.model, custom.model);
  assert.equal(workflow[1].inputs.mmproj, "None");
  assert.equal(workflow[2].inputs.unet_name, "image.safetensors");
  assert.equal(workflow[3].inputs["主模型"], custom.model);
  assert.equal(workflow[3].inputs.mmproj, custom.mmproj);
  assert.equal(workflow[4].inputs.model, "Florence");
  workflow[1].inputs.mmproj = "old-vision.gguf";
  applyLocalLlmSettings(workflow, custom);
  assert.equal(workflow[1].inputs.mmproj, custom.mmproj);
  assert.equal(workflow[1].inputs.chat_handler, custom.chatHandler);
  assert.throws(() => applyLocalLlmSettings(workflow, { model: custom.model, mmproj: "None", chatHandler: "None" }), /配置与用户偏好/);
});

test("视觉配置错误精确指出缺少投影还是处理器，纯文本仍允许 None", () => {
  const graph = () => ({ 1: { class_type: "llama_cpp_model_loader", inputs: { model: "old.gguf", mmproj: "old-vision.gguf", chat_handler: "old-handler" } } });
  for (const [settings, missing, present] of [
    [{ ...custom, chatHandler: "None" }, "聊天处理器（chat handler）", "视觉投影（mmproj）"],
    [{ ...custom, mmproj: "None" }, "视觉投影（mmproj）", "聊天处理器（chat handler）"],
  ]) {
    const workflow = graph();
    assert.throws(() => applyLocalLlmSettings(workflow, settings), (error) => {
      assert.equal(error.code, "local_llm_invalid_config");
      assert.equal(error.status, 400);
      assert.ok(error.message.includes(missing));
      assert.ok(!error.message.includes(present));
      assert.match(error.message, /保存本地 LLM/);
      return true;
    });
    assert.deepEqual(workflow, graph(), "配置拒绝时不覆盖当前节点");
  }
  assert.throws(() => applyLocalLlmSettings(graph(), { ...custom, mmproj: "None", chatHandler: "None" }), /视觉投影（mmproj）和聊天处理器（chat handler）/);
  const text = graph();
  text[1].inputs.mmproj = "None";
  applyLocalLlmSettings(text, { ...custom, mmproj: "None", chatHandler: "None" });
  assert.equal(text[1].inputs.chat_handler, "None");
});

test("桌面 Qwen3.6 配置保留完整投影子目录并使用显式处理器", () => {
  const selected = {
    model: "Qwen3.6-35B-A3B\\Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-IQ2_M.gguf",
    mmproj: "Qwen3.6-35B-A3B\\mmproj-Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-f16.gguf",
    chatHandler: "Qwen3.6",
  };
  const workflow = { 1: { class_type: "llama_cpp_model_loader", inputs: { mmproj: "old-vision.gguf" } } };
  applyLocalLlmSettings(workflow, selected);
  assert.deepEqual(workflow[1].inputs, { model: selected.model, mmproj: selected.mmproj, chat_handler: selected.chatHandler });
});

for (const [name, create, invoke, reply] of [
  ["小说", createNovelAi, (ai, options) => ai.outline({ idea: "夜访", ...options }), { title: "夜访", outline: "正文" }],
  ["漫剧", createDramaAi, (ai, options) => ai.novel({ idea: "夜访", ...options }), { title: "夜访", chapters: [{ title: "一", outline: "夜访" }] }],
  ["分镜", createStoryboardAi, (ai, options) => ai.breakdown({ story: "夜访", ...options }), { shots: [{ positive: "门前的人" }] }],
]) {
  test(`${name}每次生成读取当前配置，实际提交工作流不再写死模型`, async () => {
    let model = "first.gguf";
    const workflows = [];
    const events = [];
    const ai = create({ localModel: () => model, comfy: {
      submit: async (workflow) => { workflows.push(workflow); return { promptId: "p1" }; },
      history: async () => ({ status: { completed: true }, outputs: { 4: { text: [JSON.stringify(reply)] } } }),
    } });
    await invoke(ai, { onProgress: (event) => events.push(event) });
    model = "second.gguf";
    await invoke(ai, { onProgress: (event) => events.push(event) });
    assert.deepEqual(workflows.map((workflow) => workflow[1].inputs.model), ["first.gguf", "second.gguf"]);
    assert.ok(workflows.every((workflow) => workflow[1].inputs.mmproj === "None"));
    if (name === "漫剧") assert.ok(events.some((event) => event.model === "second.gguf"));
  });
}
