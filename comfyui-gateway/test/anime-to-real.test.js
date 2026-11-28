import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { applyBindings, buildContext } from "../src/bindings.js";
import { ALL_CREATION_WORKFLOWS } from "../src/creation-workflows.js";
import { MODEL_LOADER_SPECS } from "../src/model-loaders.js";
import { createRegistry, isApiWorkflow } from "../src/registry.js";
import { applyModelAliases, runWorkflow } from "../src/runner.js";
import { createSetupManager } from "../src/setup.js";
import { workflowAvailabilityProblem } from "../src/workflow-availability.js";
import { workflowModelFields } from "../src/workflow-model-overrides.js";

const id = "image-qwen21-anime-to-real";
const dir = path.resolve(import.meta.dirname, "../workflows");
const read = (file) => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
const rows = read("registry.json").workflows;
const descriptor = rows.find((row) => row.id === id);
const workflow = read("image-qwen21-anime-to-real.json");
const entry = { ...descriptor, workflow };
const uploadedImages = [{ name: "anime.png", subfolder: "anime-to-real/uploads" }];
const context = (options = {}) => buildContext({ prompt: "动漫转真人，真实光影与纹理", uploadedImages, ...options });
const bind = (options = {}) => applyBindings(workflow, entry, context(options));
const modelInputs = [
  ["480", "unet_name", "Qwen-Image-2.1-FP16.safetensors"],
  ["481", "clip_name", "qwen3vl_8b_bf16.safetensors"],
  ["482", "vae_name", "qwen_image_2.1_vae_bf16.safetensors"],
  ["491", "lora_name", "QI2.1-Anime‑to‑Real-lora.safetensors"],
  ["495", "lora_name", "Qwen-Image-2.1-viggle-turbo-4step-lora.safetensors"],
];

function objectInfo(graph = workflow) {
  const info = {};
  for (const node of Object.values(graph)) {
    const required = (info[node.class_type] ??= { input: { required: {} } }).input.required;
    for (const spec of MODEL_LOADER_SPECS.filter((item) => item.classType === node.class_type)) {
      const value = node.inputs[spec.input];
      if (typeof value !== "string") continue;
      const options = (required[spec.input] ??= [[]])[0];
      if (!options.includes(value)) options.push(value);
    }
  }
  return info;
}

async function setupFixture(t, info, target = entry) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "anime-to-real-setup-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  const manager = createSetupManager({
    config: { dataDir, comfyDir: "", comfyWorkflowsDir: "", maxWorkflowBytes: 5 * 1024 * 1024 },
    registry: { list: () => [target], resolve: (key) => key === target.id ? target : null, scan: async () => ({}) },
    comfy: { systemStats: async () => ({}), objectInfo: async () => info },
    mainModelFile: () => "Qwen-Image-2.1-FP8.safetensors",
  });
  await manager.scan();
  return manager;
}

test("动漫转真人以独立严格 ID 注册，不复用现有创作工作流", async () => {
  assert.equal(rows.filter((row) => row.id === id || row.name === id).length, 1);
  assert.equal(descriptor.id, id);
  assert.equal(descriptor.name, id);
  assert.equal(descriptor.type, "image");
  assert.equal(descriptor.strictModelNames, true);
  assert.deepEqual(descriptor.outputNodes, ["490"]);
  assert.equal(ALL_CREATION_WORKFLOWS.some((row) => row.id === id), false);
  assert.equal(rows.some((row) => row.id !== id && row.file === descriptor.file), false);
  const registry = createRegistry({ dir, mainModelFile: () => "other.safetensors" });
  await registry.load();
  const resolved = registry.resolveModel(id, { UNETLoader: ["other.safetensors"] });
  assert.equal(resolved.entry.name, id);
  assert.equal(resolved.entry.mainModelFile, undefined);
  assert.equal(resolved.variant, null);
  assert.deepEqual(resolved.entry.workflow, workflow);
  assert.equal(registry.list().find((row) => row.id === id).strictModelNames, true);
  for (const original of ALL_CREATION_WORKFLOWS) {
    const actual = registry.resolve(original.id);
    assert.notEqual(actual.file, descriptor.file);
    assert.deepEqual(actual.workflow, read(original.file));
  }
});

test("项目模板仅净化比较器历史状态，保留源17节点、模型与全部连线", () => {
  assert.equal(isApiWorkflow(workflow), true);
  assert.equal(Object.keys(workflow).length, 17);
  // 摘要来自源 API 图仅删除 492.inputs.rgthree_comparer 后的对象，不依赖用户机器路径。
  assert.equal(crypto.createHash("sha256").update(JSON.stringify(workflow)).digest("hex"), "79315e1e43c7e9bab6d47dec9753bf97aca5da86ef50e00660e09a5d4e4c4898");
  assert.equal(workflow["492"].class_type, "Image Comparer (rgthree)");
  assert.deepEqual(workflow["492"].inputs, { image_a: ["484", 0], image_b: ["470", 0] });
  assert.doesNotMatch(JSON.stringify(workflow), /rgthree_comparer|Rh-Comfy-Auth|Rh-Identify|cos_url|storageProvider|auditRequestId|rgthree\.compare\._temp_|https?:\/\//i);
  for (const [nodeId, input, expected] of modelInputs) assert.equal(workflow[nodeId].inputs[input], expected);
  for (const binding of Object.values(descriptor.bindings)) {
    assert.ok(workflow[binding.node]);
    assert.ok(Object.hasOwn(workflow[binding.node].inputs, binding.input));
  }
});

test("上传图与正负提示词写入指定节点，输出前缀固定且不注入额外图片节点", () => {
  const result = bind({ prompt: "保留构图，转为真人摄影", negative: "模糊，水印", params: { seed: 42, filenamePrefix: "unrelated" } });
  assert.equal(result["470"].inputs.image, "anime-to-real/uploads/anime.png");
  assert.equal(result["488"].inputs.prompt, "保留构图，转为真人摄影");
  assert.equal(result["488"].inputs.negative_prompt, "模糊，水印");
  assert.deepEqual(result["488"].inputs["images.image_1"], ["470", 0]);
  assert.equal(result["490"].inputs.filename_prefix, "anime-to-real/result");
  assert.equal(Object.values(result).filter((node) => node.class_type === "LoadImage").length, 1);
  assert.deepEqual(result["490"].inputs.images, ["484", 0]);
  assert.equal(result["492"], undefined, "执行图只保留指定 SaveImage 输出的依赖");
  for (const negative of [undefined, null, ""]) assert.equal(bind({ negative })["488"].inputs.negative_prompt, "");
});

test("缺少参考图或必填提示词时不能复用模板示例输入", () => {
  assert.throws(() => bind({ uploadedImages: [] }), { code: "missing_reference_image" });
  for (const prompt of [undefined, "", "   "]) {
    assert.throws(() => bind({ prompt }), { code: "missing_parameter" });
  }
});

test("默认及显式原图模式保留 GetImageSize 分支，不受请求尺寸干扰", () => {
  for (const params of [{}, { fixedSize: false }]) {
    const result = bind({ size: "1536x864", params });
    assert.equal(result["486"].inputs.switch, false);
    assert.deepEqual(result["486"].inputs.on_false, ["494", 0]);
    assert.deepEqual(result["494"].inputs, { width: ["493", 0], height: ["493", 1], batch_size: 1 });
    assert.deepEqual(result["493"].inputs.image, ["470", 0]);
    assert.deepEqual(result["485"].inputs.latent_image, ["486", 0]);
  }
});

test("固定尺寸只改执行副本的483尺寸，默认864×1152且不裁改原图分支", () => {
  const before = structuredClone(workflow);
  const defaults = bind({ params: { fixedSize: true } });
  assert.equal(defaults["486"].inputs.switch, true);
  assert.deepEqual(defaults["486"].inputs.on_true, ["483", 0]);
  assert.deepEqual(defaults["483"].inputs, { width: 864, height: 1152, batch_size: 1 });
  const custom = bind({ size: "1024x1536", params: { fixedSize: true } });
  assert.deepEqual(custom["483"].inputs, { width: 1024, height: 1536, batch_size: 1 });
  const fractional = context({ params: { fixedSize: true } });
  fractional.size = { width: "1024.9", height: "1536.9" };
  const integer = applyBindings(workflow, entry, fractional);
  assert.deepEqual(integer["483"].inputs, { width: 1024, height: 1536, batch_size: 1 });
  assert.deepEqual(custom["494"], before["494"]);
  assert.deepEqual(custom["493"], before["493"]);
  assert.deepEqual(workflow, before);
  assert.deepEqual(read(descriptor.file), before);
  assert.deepEqual(workflow["483"].inputs.width, ["13", 0]);
  assert.deepEqual(workflow["483"].inputs.height, ["13", 1]);
});

test("步数CFG与种子可控，Euler/simple、denoise、双LoRA和Cache保持源链", () => {
  const defaults = bind();
  assert.equal(defaults["485"].inputs.steps, 8);
  assert.equal(defaults["485"].inputs.cfg, 1);
  assert.ok(Number.isSafeInteger(defaults["485"].inputs.seed));
  assert.ok(defaults["485"].inputs.seed >= 1 && defaults["485"].inputs.seed < 2147483647);
  assert.notEqual(defaults["485"].inputs.seed, workflow["485"].inputs.seed);
  const custom = bind({ params: { steps: "12", cfg: "1.5", seed: "0", sampler: "dpmpp_2m", scheduler: "karras", denoise: 0.5, unet: "other.safetensors", lora: "other.safetensors" } });
  assert.equal(custom["485"].inputs.steps, 12);
  assert.equal(custom["485"].inputs.cfg, 1.5);
  assert.equal(custom["485"].inputs.seed, 0);
  for (const result of [defaults, custom]) {
    assert.equal(result["485"].inputs.sampler_name, "euler");
    assert.equal(result["485"].inputs.scheduler, "simple");
    assert.equal(result["485"].inputs.denoise, 1);
    assert.deepEqual(result["485"].inputs.model, ["487", 0]);
    assert.deepEqual(result["485"].inputs.positive, ["488", 0]);
    assert.deepEqual(result["485"].inputs.negative, ["488", 1]);
    for (const nodeId of ["480", "481", "482", "484", "487", "491", "495"]) assert.deepEqual(result[nodeId], workflow[nodeId]);
    assert.equal(result["488"].inputs.resolution, 1024);
  }
  const parameters = Object.fromEntries(descriptor.parameters.map((parameter) => [parameter.key, parameter]));
  assert.deepEqual(Object.keys(parameters).sort(), ["cfg", "fixedSize", "seed", "steps"]);
  assert.equal(parameters.steps.default, 8);
  assert.equal(parameters.cfg.default, 1);
  assert.equal(parameters.fixedSize.type, "boolean");
  assert.equal(parameters.fixedSize.default, false);
  assert.equal(parameters.seed.min, 0);
});

test("模型字段包含精确五项权重，未安装源模型如实标记而非自动替代", async (t) => {
  const info = objectInfo();
  const fields = workflowModelFields(entry, info).fields;
  assert.deepEqual(fields.map(({ nodeId, input, defaultValue }) => [nodeId, input, defaultValue]), modelInputs);
  assert.ok(fields.every((field) => field.available && !field.overridden));
  const manager = await setupFixture(t, info);
  assert.equal(manager.isAvailable(id), true);
  for (const [nodeId, input, value] of modelInputs) {
    const classType = workflow[nodeId].class_type;
    const options = info[classType].input.required[input][0];
    const original = [...options];
    const similar = value.replace(".safetensors", "-fp8.safetensors");
    options.splice(options.indexOf(value), 1, similar);
    await manager.scan();
    assert.equal(manager.isAvailable(id), false, value);
    const problem = workflowAvailabilityProblem(manager, entry);
    assert.equal(problem.code, "workflow_unavailable");
    assert.ok(problem.details.problems.some((item) => item.type === "model" && item.value === value));
    assert.equal(manager.modelAliasFor(classType, input, value, null, entry), "");
    assert.equal(workflowModelFields(entry, info).fields.find((field) => field.nodeId === nodeId).available, false);
    options.splice(0, options.length, ...original);
  }
  await manager.scan();
  assert.equal(manager.isAvailable(id), true);
  assert.throws(() => applyModelAliases(workflow, () => "other.safetensors", MODEL_LOADER_SPECS, entry), { code: "strict_model_mismatch" });
});

test("所需节点缺失时提供具体诊断，不把缺插件误报为可以运行", async (t) => {
  const info = objectInfo();
  const manager = await setupFixture(t, info);
  for (const classType of ["TextEncodeQwenImage21", "QwenImage21Cache", "ComfySwitchNode", "ResolutionSelector", "Image Comparer (rgthree)"]) {
    const saved = info[classType];
    delete info[classType];
    await manager.scan();
    assert.equal(manager.isAvailable(id), false);
    const problem = workflowAvailabilityProblem(manager, entry);
    assert.ok(problem.details.problems.some((item) => item.type === "node" && item.message.includes(classType)));
    info[classType] = saved;
  }
});

test("runner模拟提交保留精确权重和种子，仅返回SaveImage输出且不污染模板", async () => {
  const before = structuredClone(workflow);
  let submitted;
  const result = await runWorkflow({
    entry: { ...entry, mainModelFile: "other.safetensors" },
    context: context({ params: { seed: 73, fixedSize: true } }),
    comfy: {
      submit: async (graph) => { submitted = graph; return { promptId: "anime-to-real-test" }; },
      history: async () => ({ status: { completed: true }, outputs: { "490": { images: [{ filename: "result.png", type: "output" }] } } }),
      view: async () => ({ buffer: Buffer.from("模拟图片输出"), contentType: "image/png" }),
    },
  });
  assert.equal(result.usedSeed, 73);
  assert.equal(submitted["485"].inputs.seed, 73);
  assert.equal(submitted["490"].inputs.filename_prefix, "anime-to-real/result");
  assert.equal(submitted["470"].inputs.image, "anime-to-real/uploads/anime.png");
  assert.equal(submitted["486"].inputs.switch, true);
  for (const [nodeId, input, expected] of modelInputs) assert.equal(submitted[nodeId].inputs[input], expected);
  assert.deepEqual(Object.values(submitted).filter((node) => node.class_type === "SaveImage"), [submitted["490"]]);
  assert.deepEqual(workflow, before);
});

const localId = "image-qwen21-anime-to-real-local6";
const localDescriptor = rows.find((row) => row.id === localId);
const localWorkflow = read(`${localId}.json`);
const localEntry = { ...localDescriptor, workflow: localWorkflow };
const localBind = (options = {}) => applyBindings(localWorkflow, localEntry, context(options));
const localSigmas = "1.0,0.961054,0.918949,0.769302,0.545554,0.222292,0";
const localModelInputs = [
  ["480", "unet_name", "qwen_image_2.1_bf16.safetensors"],
  ["481", "clip_name", "qwen3vl_8b_int8_convrot.safetensors"],
  ["482", "vae_name", "qwen_image_2.1_vae_bf16.safetensors"],
  ["491", "lora_name", "Anime2Real _Alpha.safetensors"],
  ["495", "lora_name", "p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors"],
];

function assertLocalChain(graph) {
  assert.equal(graph["485"].class_type, "SamplerCustom");
  assert.equal(graph["485"].inputs.cfg, 1);
  assert.equal(graph["485"].inputs.add_noise, true);
  assert.deepEqual(graph["485"].inputs.model, ["487", 0]);
  assert.deepEqual(graph["485"].inputs.positive, ["488", 0]);
  assert.deepEqual(graph["485"].inputs.negative, ["488", 1]);
  assert.deepEqual(graph["485"].inputs.latent_image, ["486", 0]);
  assert.deepEqual(graph["485"].inputs.sampler, ["496", 0]);
  assert.deepEqual(graph["485"].inputs.sigmas, ["497", 0]);
  assert.equal(graph["496"].class_type, "KSamplerSelect");
  assert.equal(graph["496"].inputs.sampler_name, "euler");
  assert.equal(graph["497"].class_type, "ManualSigmas");
  assert.equal(graph["497"].inputs.sigmas, localSigmas);
  assert.equal(graph["497"].inputs.sigmas.split(",").length - 1, 6);
  assert.equal(graph["495"].inputs.strength_model, 1);
  assert.deepEqual(graph["495"].inputs.model, ["491", 0]);
  assert.deepEqual(graph["491"].inputs.model, ["480", 0]);
  assert.deepEqual(graph["487"].inputs.model, ["495", 0]);
  assert.deepEqual(graph["484"].inputs.samples, ["485", 0]);
  assert.equal(Object.values(graph).some((node) => node.class_type === "KSampler"), false);
  assert.equal(graph["485"].inputs.steps, undefined);
  assert.equal(graph["485"].inputs.scheduler, undefined);
}

test("本地6步独立注册且原始工作流与注册契约保持不变", async () => {
  assert.equal(rows.filter((row) => row.id === localId || row.name === localId).length, 1);
  assert.equal(localDescriptor.name, localId);
  assert.equal(localDescriptor.file, `${localId}.json`);
  assert.equal(localDescriptor.strictModelNames, true);
  assert.deepEqual(localDescriptor.outputNodes, ["490"]);
  assert.equal(ALL_CREATION_WORKFLOWS.some((row) => row.id === localId), false);
  assert.equal(crypto.createHash("sha256").update(JSON.stringify(descriptor)).digest("hex"), "bcc64b66506c50db48196a85876cd35f62115fd35a2422bf839fd45b1bab99e8");
  assert.equal(crypto.createHash("sha256").update(JSON.stringify(workflow)).digest("hex"), "79315e1e43c7e9bab6d47dec9753bf97aca5da86ef50e00660e09a5d4e4c4898");
  const registry = createRegistry({ dir, mainModelFile: () => "qwen_image_2.1_turbo.safetensors" });
  await registry.load();
  const resolved = registry.resolveModel(localId, { UNETLoader: ["qwen_image_2.1_turbo.safetensors"] });
  assert.equal(resolved.variant, null);
  assert.equal(resolved.entry.mainModelFile, undefined);
  assert.deepEqual(resolved.entry.workflow, localWorkflow);
  assert.deepEqual(registry.resolve(id).workflow, workflow);
  for (const original of ALL_CREATION_WORKFLOWS) assert.deepEqual(registry.resolve(original.id).workflow, read(original.file));
  assert.deepEqual(localDescriptor.parameters.map((parameter) => parameter.key).sort(), ["fixedSize", "realismStrength", "seed"]);
});

test("本地6步模板使用精确权重与手动sigma，保留参考编码Cache双尺寸链且无比较器依赖", () => {
  assert.equal(isApiWorkflow(localWorkflow), true);
  assert.equal(Object.keys(localWorkflow).length, 18);
  for (const [nodeId, input, value] of localModelInputs) assert.equal(localWorkflow[nodeId].inputs[input], value);
  assert.equal(localWorkflow["481"].inputs.type, "qwen_image");
  assert.equal(localWorkflow["491"].inputs.strength_model, 1);
  assert.equal(localWorkflow["492"], undefined);
  for (const nodeId of ["13", "470", "482", "483", "484", "486", "487", "488", "493", "494"]) {
    assert.deepEqual(localWorkflow[nodeId], workflow[nodeId], nodeId);
  }
  assertLocalChain(localWorkflow);
  for (const binding of Object.values(localDescriptor.bindings)) assert.ok(Object.hasOwn(localWorkflow[binding.node].inputs, binding.input));
});

test("本地6步绑定原图与固定尺寸、正负提示词和noise_seed，缺图缺词拒绝且不污染模板", () => {
  const before = structuredClone(localWorkflow);
  for (const params of [{}, { fixedSize: false }]) {
    const graph = localBind({ size: "1536x864", params });
    assert.equal(graph["486"].inputs.switch, false);
    assert.deepEqual(graph["486"].inputs.on_false, ["494", 0]);
    assert.deepEqual(graph["494"], workflow["494"]);
    assert.deepEqual(graph["493"], workflow["493"]);
    assert.ok(Number.isSafeInteger(graph["485"].inputs.noise_seed));
    assert.ok(graph["485"].inputs.noise_seed >= 1 && graph["485"].inputs.noise_seed < 2147483647);
    assert.equal(graph["488"].inputs.negative_prompt, "");
  }
  const graph = localBind({ prompt: "保留构图，真实摄影", negative: "模糊", size: "1024x1536", params: { fixedSize: true, seed: "0" } });
  assert.equal(graph["485"].inputs.noise_seed, 0);
  assert.equal(graph["486"].inputs.switch, true);
  assert.deepEqual(graph["486"].inputs.on_true, ["483", 0]);
  assert.deepEqual(graph["483"].inputs, { width: 1024, height: 1536, batch_size: 1 });
  assert.deepEqual(localBind({ params: { fixedSize: true } })["483"].inputs, { width: 864, height: 1152, batch_size: 1 });
  assert.equal(graph["488"].inputs.prompt, "保留构图，真实摄影");
  assert.equal(graph["488"].inputs.negative_prompt, "模糊");
  assert.equal(graph["470"].inputs.image, "anime-to-real/uploads/anime.png");
  assert.deepEqual(graph["488"].inputs["images.image_1"], ["470", 0]);
  assert.equal(Object.values(graph).filter((node) => node.class_type === "LoadImage").length, 1);
  assert.throws(() => localBind({ uploadedImages: [] }), { code: "missing_reference_image" });
  for (const prompt of [undefined, "", "   "]) assert.throws(() => localBind({ prompt }), { code: "missing_parameter" });
  assert.deepEqual(localWorkflow, before);
  assert.deepEqual(read(localDescriptor.file), before);
  assert.deepEqual(read(descriptor.file), workflow);
});

test("本地6步固定契约抵抗任意steps/cfg/sigma/加速强度请求，只开放0..2真人化强度", () => {
  assert.equal(localBind()["491"].inputs.strength_model, 1);
  for (const realismStrength of [0, 0.4, 1, "1.5", 2]) {
    const graph = localBind({
      quality: "ultra", presets: { quality: { ultra: { steps: 50, cfg: 9 } } },
      params: { steps: 50, cfg: 9, sigmas: "1,0", sampler: "heun", scheduler: "simple", addNoise: false, denoise: 0.1, accelerationStrength: 0, lora_strength: 0, strength_model: 0, realismStrength, filenamePrefix: "other", unet: "other", lora: "other" },
    });
    assertLocalChain(graph);
    assert.equal(graph["491"].inputs.strength_model, Number(realismStrength));
    assert.equal(graph["490"].inputs.filename_prefix, "anime-to-real-local6/result");
    for (const [nodeId, input, value] of localModelInputs) assert.equal(graph[nodeId].inputs[input], value);
  }
  for (const realismStrength of [-0.1, 2.1, "abc", "Infinity", NaN, Infinity, true, [], {}, "   "]) {
    assert.throws(() => localBind({ params: { realismStrength } }), { code: "invalid_parameter" });
  }
  assert.deepEqual(localDescriptor.parameters.find((parameter) => parameter.key === "realismStrength"), { key: "realismStrength", label: "真人化 LoRA 强度", type: "number", min: 0, max: 2, step: 0.05, default: 1 });
});

test("本地6步严格模型alias不借用原版/近似权重，手动采样节点缺失时不可用", async (t) => {
  const info = objectInfo(localWorkflow);
  const manager = await setupFixture(t, info, localEntry);
  assert.equal(manager.isAvailable(localId), true);
  assert.deepEqual(workflowModelFields(localEntry, info).fields.map(({ nodeId, input, defaultValue }) => [nodeId, input, defaultValue]), localModelInputs);
  for (const [nodeId, input, value] of localModelInputs) {
    const classType = localWorkflow[nodeId].class_type;
    const options = info[classType].input.required[input][0];
    const saved = [...options];
    options.splice(options.indexOf(value), 1, `${value}.other.safetensors`);
    await manager.scan();
    assert.equal(manager.isAvailable(localId), false, value);
    assert.equal(manager.modelAliasFor(classType, input, value, null, localEntry), "");
    assert.equal(workflowModelFields(localEntry, info).fields.find((field) => field.nodeId === nodeId).available, false);
    options.splice(0, options.length, ...saved);
  }
  for (const classType of ["ManualSigmas", "SamplerCustom", "KSamplerSelect", "TextEncodeQwenImage21", "QwenImage21Cache"]) {
    const saved = info[classType];
    delete info[classType];
    await manager.scan();
    assert.equal(manager.isAvailable(localId), false);
    assert.ok(workflowAvailabilityProblem(manager, localEntry).details.problems.some((problem) => problem.type === "node" && problem.message.includes(classType)));
    info[classType] = saved;
  }
  await manager.scan();
  assert.equal(manager.isAvailable(localId), true);
  assert.equal(info["Image Comparer (rgthree)"], undefined);
  assert.throws(() => applyModelAliases(localWorkflow, () => "other.safetensors", MODEL_LOADER_SPECS, localEntry), { code: "strict_model_mismatch" });
  const aliased = applyModelAliases(localWorkflow, (_classType, _input, value) => `installed/${value}`, MODEL_LOADER_SPECS, localEntry);
  for (const [nodeId, input, value] of localModelInputs) assert.equal(aliased[nodeId].inputs[input], `installed/${value}`);
  for (const [nodeId, input, value] of localModelInputs) assert.equal(localWorkflow[nodeId].inputs[input], value);
});

test("本地6步runner模拟提交保留固定链和可复现种子，额外LoRA注入先于提交拒绝", async () => {
  const before = structuredClone(localWorkflow);
  let submitted;
  const result = await runWorkflow({
    entry: { ...localEntry, mainModelFile: "qwen_image_2.1_turbo.safetensors" },
    context: context({ params: { seed: 42, realismStrength: 0.7, steps: 30, cfg: 8, sigmas: "1,0" } }),
    comfy: {
      submit: async (graph) => { submitted = graph; return { promptId: "local6-mock" }; },
      history: async () => ({ status: { completed: true }, outputs: { "490": { images: [{ filename: "mock.png", type: "output" }] } } }),
      view: async () => ({ buffer: Buffer.alloc(0), contentType: "image/png" }),
    },
  });
  assertLocalChain(submitted);
  assert.equal(submitted["485"].inputs.noise_seed, 42);
  assert.equal(result.usedSeed, 42);
  assert.equal(submitted["491"].inputs.strength_model, 0.7);
  assert.deepEqual(result.files.map((file) => file.nodeId), ["490"]);
  for (const [nodeId, input, value] of localModelInputs) assert.equal(submitted[nodeId].inputs[input], value);
  await assert.rejects(runWorkflow({
    entry: localEntry, context: context({ params: { loras: [{ name: "other.safetensors", enabled: true }] } }),
    comfy: { submit: async () => assert.fail("额外LoRA不能提交") },
  }), { code: "fixed_workflow_loras" });
  assert.deepEqual(localWorkflow, before);
  assert.deepEqual(read(descriptor.file), workflow);
});

test("本地6步对真实object_info做只读静态节点、输入、枚举、连线类型检查（不采样）", { skip: process.env.COMFY_LOCAL6_SCHEMA_CHECK !== "1" }, async () => {
  const response = await fetch("http://127.0.0.1:8188/object_info", { signal: AbortSignal.timeout(15000) });
  assert.equal(response.ok, true);
  const info = await response.json();
  assert.equal(info.ManualSigmas.input.required.sigmas[0], "STRING");
  assert.deepEqual(info.ManualSigmas.output, ["SIGMAS"]);
  assert.deepEqual(Object.keys(info.SamplerCustom.input.required).sort(), Object.keys(localWorkflow["485"].inputs).sort());
  assert.deepEqual(info.SamplerCustom.output, ["LATENT", "LATENT"]);
  assert.deepEqual(info.KSamplerSelect.output, ["SAMPLER"]);
  for (const graph of [localWorkflow, localBind({ params: { fixedSize: true, seed: 0 } })]) {
    for (const [nodeId, node] of Object.entries(graph)) {
      const schema = info[node.class_type];
      assert.ok(schema, `${nodeId}: ${node.class_type}`);
      const definitions = { ...schema.input.required, ...schema.input.optional };
      for (const [input, definition] of Object.entries(schema.input.required)) {
        if (definition[0] === "COMFY_AUTOGROW_V3") {
          assert.ok(Object.keys(node.inputs).some((key) => key.startsWith(`${input}.`)), `${nodeId}.${input}`);
        } else assert.ok(Object.hasOwn(node.inputs, input), `${nodeId}.${input}`);
      }
      for (const [input, value] of Object.entries(node.inputs)) {
        const [group, child] = input.split(".");
        const definition = definitions[input] || (definitions[group]?.[0] === "COMFY_AUTOGROW_V3" && definitions[group][1].template.names.includes(child) ? definitions[group][1].template.input.required.image : null);
        assert.ok(definition, `${nodeId}.${input} 未知输入`);
        const type = definition[0];
        const options = Array.isArray(type) ? type : definition[1]?.options;
        if (Array.isArray(value)) {
          const source = graph[value[0]];
          assert.ok(source, `${nodeId}.${input} 悬空连线`);
          const output = info[source.class_type].output[value[1]];
          assert.ok(output, `${nodeId}.${input} 无效输出槽位`);
          if (![type, output].includes("COMFY_MATCHTYPE_V3")) assert.equal(output, type, `${nodeId}.${input} 类型不匹配`);
        } else if (Array.isArray(options) && node.class_type !== "LoadImage") {
          assert.ok(options.some((option) => option === value || (typeof option === "string" && typeof value === "string" && option.replace(/\\/g, "/").split("/").pop() === value)), `${nodeId}.${input}: ${value} 不在已安装枚举中`);
        } else if (type === "INT" || type === "FLOAT") {
          assert.ok(Number.isFinite(value), `${nodeId}.${input}`);
          if (type === "INT") assert.ok(Number.isSafeInteger(value));
          if (definition[1]?.min !== undefined) assert.ok(value >= definition[1].min);
          if (definition[1]?.max !== undefined) assert.ok(value <= definition[1].max);
        } else if (type === "BOOLEAN") assert.equal(typeof value, "boolean");
        else if (type === "STRING") assert.equal(typeof value, "string");
      }
    }
  }
});
