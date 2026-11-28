import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildVoiceEntry, inspectVoiceCapabilities, normalizeVoiceRequest, validateVoiceReference, VOICE_MODELS, VOICE_WEIGHTS } from "../src/voice-studio.js";
import { createTaskStore } from "../src/tasks.js";

const design = (extra = {}) => ({ task_id: "audio_fixture", mode: "design", input: "你好", voice_description: "温暖清晰", ...extra });
const reference = { fieldname: "audios", originalname: "voice.wav", buffer: Buffer.from("音频测试") };
const clone = (extra = {}) => ({ task_id: "audio_clone", mode: "clone", input: "新台词", consent: "true", ...extra });
const audioInfo = (duration = 3) => ({ streams: [{ codec_type: "audio", codec_name: "pcm_s16le", duration }], format: { duration, format_name: "wav" } });

test("严格字段白名单、参数范围和真实 seed", () => {
  const request = normalizeVoiceRequest(design());
  assert.ok(Number.isSafeInteger(request.seed) && request.seed >= 0);
  assert.equal(request.params.seed, request.seed);
  assert.deepEqual(normalizeVoiceRequest(design({ params: '{"seed":0}' })).params, { seed: 0, max_new_tokens: 2048, temperature: 1, top_p: 0.8, repetition_penalty: 1.1 });
  for (const extra of [{ task_id: "bad" }, { task_id: "audio_../bad" }, { input: " " }, { input: "字".repeat(2001) }, { input: ["a", "b"] }, { mode: "anything" }, { workflow: "../../workflow.json" }, { model: "Qwen/evil" }, { language: "zh" }, { params: "[]" }, { params: "null" }, { params: "{" }, { ref_text: "不属于设计" }]) assert.throws(() => normalizeVoiceRequest(design(extra)));
  for (const params of [{ seed: -1 }, { seed: Number.MAX_SAFE_INTEGER + 1 }, { seed: 1.2 }, { max_new_tokens: 8193 }, { max_new_tokens: 1.1 }, { temperature: "1" }, { top_p: 0 }, { repetition_penalty: false }, { device: "cpu" }, { model_name: "bad" }, { __proto__: null, constructor: 1 }]) assert.throws(() => normalizeVoiceRequest(design({ params: JSON.stringify(params) })));
  assert.throws(() => normalizeVoiceRequest(design(), [reference]));
  assert.throws(() => normalizeVoiceRequest(clone({ consent: "false" }), [reference]));
  assert.throws(() => normalizeVoiceRequest(clone(), []));
  assert.throws(() => normalizeVoiceRequest(clone(), [reference, reference]));
  assert.throws(() => normalizeVoiceRequest(clone(), [{ ...reference, fieldname: "audio" }]));
  assert.throws(() => normalizeVoiceRequest(clone(), [{ ...reference, originalname: "in.mp4" }]));
  assert.throws(() => normalizeVoiceRequest(clone(), [{ ...reference, buffer: Buffer.alloc(33554433) }]), { code: "voice_upload_too_large" });
  assert.throws(() => normalizeVoiceRequest(clone({ transcript_mode: "manual" }), [reference]));
  assert.throws(() => normalizeVoiceRequest(clone({ transcript_mode: "auto", ref_text: "不应忽略" }), [reference]));
  assert.throws(() => normalizeVoiceRequest(clone({ transcript_mode: "x-vector", ref_text: "不应忽略" }), [reference]));
});

test("图仅包含选中分支，固定模型、设备、精度与禁用常驻/FlashAttention", () => {
  const entry = buildVoiceEntry(normalizeVoiceRequest(design({ params: '{"seed":123}' })));
  assert.deepEqual(Object.values(entry.workflow).map((node) => node.class_type).sort(), ["Qwen3TTSModelLoader", "Qwen3TTSVoiceDesign", "SaveAudio"].sort());
  assert.deepEqual(entry.workflow["2"].inputs, { model_name: VOICE_WEIGHTS.design, device: "cuda:0", dtype: "bfloat16", keep_model_loaded: false, use_flash_attn: false });
  assert.equal(entry.workflow["77"].inputs.seed, 123);
  for (const mode of ["auto", "manual", "x-vector"]) {
    const request = normalizeVoiceRequest(clone({ transcript_mode: mode, ...(mode === "manual" ? { ref_text: "这是参考音频原文" } : {}) }), [reference]);
    const result = buildVoiceEntry(request, { name: "uploaded.wav", subfolder: "voice" });
    assert.equal(result.workflow["41"].inputs.model_name, VOICE_WEIGHTS.clone);
    assert.equal(result.workflow["41"].inputs.keep_model_loaded, false);
    assert.equal(result.workflow["6"].inputs.audio, "voice/uploaded.wav");
    assert.equal(result.workflow["42"].inputs.x_vector_only, mode === "x-vector");
    assert.deepEqual(result.workflow["42"].inputs.ref_text, mode === "auto" ? ["40", 0] : mode === "manual" ? "这是参考音频原文" : "");
    assert.equal(Boolean(result.workflow["40"]), mode === "auto");
    assert.equal(Object.values(result.workflow).some((node) => node.class_type === "Qwen3TTSVoiceDesign"), false);
    assert.throws(() => buildVoiceEntry(request, { name: "../outside.wav" }));
  }
});

test("参考音频使用探针验证容器、音轨与 0.5–30 秒真实时长", async () => {
  for (const duration of [0.5, 30]) assert.equal(await validateVoiceReference(reference, { probe: async () => audioInfo(duration) }), duration);
  for (const duration of [0, 0.49, 30.01, "NaN"]) await assert.rejects(validateVoiceReference(reference, { probe: async () => audioInfo(duration) }), { code: "invalid_voice_duration" });
  for (const info of [{ streams: [], format: { duration: 2 } }, { ...audioInfo(), format: { format_name: "flac" } }, { ...audioInfo(), streams: [...audioInfo().streams, { codec_type: "video" }] }]) await assert.rejects(validateVoiceReference(reference, { probe: async () => info }), { code: "invalid_voice_audio" });
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-capabilities-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const nodeDir = path.join(root, "custom_nodes", "ComfyCanvas-Qwen3-TTS-Isolated"), modelsDir = path.join(root, "models", "TTS");
  await fs.mkdir(nodeDir, { recursive: true });
  await fs.mkdir(modelsDir, { recursive: true });
  const sourceHashes = {};
  for (const name of ["nodes.py", "worker.py"]) {
    const content = `仅用于 mock 的 ${name}`;
    await fs.writeFile(path.join(nodeDir, name), content);
    sourceHashes[name] = crypto.createHash("sha256").update(content).digest("hex");
  }
  const python = path.join(root, "python.exe");
  await fs.writeFile(python, "不可执行的 mock");
  await fs.writeFile(path.join(nodeDir, "runtime.json"), JSON.stringify({ python, worker: path.join(nodeDir, "worker.py"), modelsDir, timeoutSeconds: 600 }));
  for (const mode of ["design", "clone", "asr"]) {
    const directory = path.join(modelsDir, mode === "asr" ? "SenseVoiceSmall" : VOICE_WEIGHTS[mode].split("/").pop());
    await fs.mkdir(path.join(directory, "speech_tokenizer"), { recursive: true });
    const files = mode === "asr" ? ["config.yaml", "configuration.json", "model.pt", "am.mvn", "chn_jpn_yue_eng_ko_spectok.bpe.model"] : ["config.json", "preprocessor_config.json", "tokenizer_config.json", "vocab.json", "merges.txt", "model.safetensors", "speech_tokenizer/config.json", "speech_tokenizer/preprocessor_config.json", "speech_tokenizer/model.safetensors"];
    for (const name of files) await fs.writeFile(path.join(directory, name), name === "config.json" ? JSON.stringify({ tts_model_type: mode === "design" ? "voice_design" : "base" }) : name.endsWith(".json") ? "{}" : "mock");
  }
  const info = Object.fromEntries(Object.entries({ Qwen3TTSModelLoader: "Qwen3 TTS Model Loader (Isolated)", Qwen3TTSVoiceDesign: "Qwen3 TTS Voice Design (Isolated)", Qwen3TTSVoiceClone: "Qwen3 TTS Voice Clone (Isolated)", Qwen3TTSSenseVoiceASR: "Qwen3-TTS SenseVoice ASR (Isolated)", SaveAudio: "Save Audio", LoadAudio: "Load Audio" }).map(([name, display_name]) => [name, { display_name, python_module: "custom_nodes.ComfyCanvas-Qwen3-TTS-Isolated" }]));
  info.LoadAudio.python_module = info.SaveAudio.python_module = "comfy_extras.nodes_audio";
  info.Qwen3TTSModelLoader.input = { required: { model_name: [[...Object.values(VOICE_WEIGHTS)]] } };
  return { root, modelsDir, nodeDir, info, options: { comfyDir: root, comfyUrl: "http://127.0.0.1:8188", sourceHashes, objectInfo: async () => info } };
}

test("离线检查只读确切配置，完整权重可用，缺分片不可用且不下载", async (t) => {
  const f = await fixture(t);
  const before = await inspectVoiceCapabilities(f.options);
  assert.equal(before.design.available, true, JSON.stringify(before));
  assert.equal(before.clone.available, true);
  assert.equal(before.asr.available, true);
  const vocab = path.join(f.modelsDir, VOICE_WEIGHTS.clone.split("/").pop(), "vocab.json");
  await fs.writeFile(vocab, JSON.stringify({ token: "x".repeat(2 * 1024 * 1024) }));
  assert.equal((await inspectVoiceCapabilities(f.options)).clone.available, true);
  assert.equal(before.design.model, VOICE_MODELS.design);
  const designDir = path.join(f.modelsDir, VOICE_WEIGHTS.design.split("/").pop());
  await fs.writeFile(path.join(designDir, "model.safetensors.index.json"), JSON.stringify({ weight_map: { missing: "model-00002-of-00002.safetensors" } }));
  const missing = await inspectVoiceCapabilities(f.options);
  assert.equal(missing.design.available, false);
  assert.equal(missing.clone.available, true);
  assert.match(missing.design.problems.join(" "), /分片|00002/);
  await assert.rejects(fs.stat(path.join(designDir, "model-00002-of-00002.safetensors")), { code: "ENOENT" });
  await fs.rm(path.join(designDir, "model.safetensors.index.json"));
  await fs.rm(path.join(designDir, "speech_tokenizer", "model.safetensors"));
  assert.equal((await inspectVoiceCapabilities(f.options)).design.available, false);
});

test("远端、未知源码、未知节点、无效运行时均 fail closed", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const remote = await inspectVoiceCapabilities({ ...f.options, comfyUrl: "https://remote.invalid", objectInfo: async () => { calls++; return f.info; } });
  assert.equal(remote.design.available, false);
  assert.equal(calls, 0);
  f.info.Qwen3TTSVoiceClone.display_name = "同名在线节点";
  assert.equal((await inspectVoiceCapabilities(f.options)).clone.available, false);
  await fs.writeFile(path.join(f.nodeDir, "worker.py"), "被替换的实现");
  assert.equal((await inspectVoiceCapabilities(f.options)).design.available, false);
  const runtimePath = path.join(f.nodeDir, "runtime.json");
  const runtime = JSON.parse(await fs.readFile(runtimePath, "utf8"));
  runtime.python = "relative/python";
  await fs.writeFile(runtimePath, JSON.stringify(runtime));
  assert.match((await inspectVoiceCapabilities(f.options)).design.problems.join(" "), /绝对路径/);
});

test("任务音频扩展名与 MIME 恢复、重启不重采样、删除联动", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-store-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const registrations = [];
  const store = createTaskStore({ dataDir: root, outputRegistry: { registerGateway: async (file) => registrations.push(file) } });
  const { task, created } = store.reserve({ id: "audio_saved", object: "audio", kind: "voice_studio", model: VOICE_MODELS.design });
  assert.equal(created, true);
  assert.equal(store.reserve({ id: task.id, object: "audio", kind: "voice_studio" }).created, false);
  assert.throws(() => store.reserve({ id: task.id, object: "video", kind: "video" }), { code: "task_id_conflict" });
  const saved = await store.saveResult(task.id, { buffer: Buffer.from("fLaC mock"), filename: "audio.flac" });
  Object.assign(task, saved, { status: "completed", progress: 1 });
  store.create({ id: "audio_interrupted", object: "audio", kind: "voice_studio", model: VOICE_MODELS.clone }).status = "running";
  await store.persistNow({ strict: true });
  assert.equal(registrations.length, 1);
  const restored = createTaskStore({ dataDir: root });
  await restored.load();
  assert.equal(restored.get(task.id).status, "completed");
  assert.match(restored.get(task.id).file, /\.flac$/);
  assert.equal(restored.get(task.id).mimeType, "audio/flac");
  assert.equal(restored.get("audio_interrupted").status, "failed");
  assert.match(restored.get("audio_interrupted").error, /重启/);
  await restored.markArtifactsDeleted([saved.file]);
  assert.equal(restored.get(task.id).artifactDeleted, true);
  assert.equal(restored.contentPath(task.id), null);
  assert.equal(restored.get(task.id).url, null);
});
