import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { applyBindings, buildContext } from "../src/bindings.js";
import { applyModelAliases, runWorkflow } from "../src/runner.js";
import { convertUiWorkflow } from "../src/ui-workflow.js";
import { LIP_SYNC_ID, LIP_SYNC_FRAME_EXPRESSION, LIP_SYNC_OUTPUT_FRAME_EXPRESSION, applyLipSyncGraph, normalizeLipSyncParams, lipSyncSize, lipSyncUploadFiles, validateLipSyncRequest, probeLipSyncMedia } from "../src/lip-sync.js";

const registry = JSON.parse(await fs.readFile(new URL("../workflows/registry.json", import.meta.url), "utf8"));
const entry = registry.workflows.find((item) => item.id === LIP_SYNC_ID);
const template = JSON.parse(await fs.readFile(new URL(`../workflows/${entry.file}`, import.meta.url), "utf8"));
entry.workflow = template;
const upload = (name) => ({ name, subfolder: "" });
const context = (options = {}) => buildContext({ prompt: "人物自然说话", size: "1280x736", mode: "reference", uploadedImages: [upload("person.png")], uploadedAudios: [upload("speech.wav")], ...options });
const patch = (ctx = context()) => applyLipSyncGraph(applyBindings(template, entry, ctx), { entry, context: ctx });
const file = (kind, ext, extra = {}) => ({ fieldname: `${kind}s`, originalname: `input.${ext}`, mimetype: "application/octet-stream", buffer: Buffer.from("fixture"), ...extra });
const files = () => [file("image", "png"), file("audio", "wav")];
const body = (params = {}) => ({ mode: "reference", size: "1280x736", params });
const mediaProbe = (audioSeconds = 5, videoSeconds = 3) => async (item) => item.fieldname.startsWith("audio")
  ? { streams: [{ codec_type: "audio", duration: audioSeconds }] }
  : item.fieldname.startsWith("video") ? { streams: [{ codec_type: "video", duration: videoSeconds }] }
    : { streams: [{ codec_type: "video", codec_name: "png" }], format: { format_name: "png_pipe" } };

function wav(seconds = 1) {
  const bytes = Math.round(seconds * 8000) * 2, buffer = Buffer.alloc(44 + bytes);
  buffer.write("RIFF"); buffer.writeUInt32LE(36 + bytes, 4); buffer.write("WAVEfmt ", 8); buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(8000, 24); buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write("data", 36); buffer.writeUInt32LE(bytes, 40);
  return buffer;
}

test("独立注册且保留原始五权重、采样器和分块", () => {
  assert.equal(entry.strictModelNames, true); assert.deepEqual(entry.outputNodes, ["142"]);
  assert.equal(entry.lipSync.videoInput, true); assert.equal(entry.lipSync.negative, false);
  assert.equal(Object.keys(template).length, 23); assert.equal(template["177"], undefined);
  assert.equal(template["203"].inputs.unet_name, "minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors");
  assert.equal(template["128"].inputs.clip_name, "qwen3vl_32b_heretic_minimax_h3_nvfp4.safetensors");
  assert.equal(template["128"].inputs.type, "minimax");
  assert.equal(template["119"].inputs.vae_name, "minimax_h3_video_vae_fp16.safetensors");
  assert.equal(template["120"].inputs.vae_name, "minimax_h3_audio_vae_fp32.safetensors");
  assert.equal(template["202"].inputs.lora_name, "pika_h3_flex_turbo_8step_hd_ref2va.safetensors");
  assert.equal(template["123"].inputs.sampler_name, "er_sde"); assert.equal(template["124"].inputs.scheduler, "simple");
  assert.equal(template["204"].inputs.chunk_tokens, 4096); assert.equal(template["204"].inputs.mlp_chunk_tokens, 2048);
  assert.equal(template["204"].inputs.attention_backend, "existing");
});

test("默认整段沿真实波形计算帧数，不使用 body.seconds 或模板提示词", () => {
  const graph = patch(context({ seconds: 5 })), graphLong = patch(context({ seconds: 149, params: { seed: 7 } }));
  assert.deepEqual(graph["131"].inputs, graphLong["131"].inputs);
  assert.equal(graph["131"].inputs.expression, LIP_SYNC_FRAME_EXPRESSION);
  assert.deepEqual(graph["136"].inputs.length, ["131", 1]); assert.deepEqual(graph["132"].inputs.value, ["179", 0]);
  for (const value of [graph["179"].inputs.audio, graph["172"].inputs.source_audio, graph["136"].inputs["ref_audios.ref_audio_0"]]) assert.deepEqual(value, ["171", 0]);
  assert.deepEqual(graph["172"].inputs.av_latent, ["136", 1]); assert.deepEqual(graph["125"].inputs.latent_image, ["172", 0]);
  assert.deepEqual(graph["122"].inputs.samples, ["125", 0]); assert.deepEqual(graph["208"].inputs.images, ["207", 0]);
  assert.deepEqual(graph["206"], { class_type: "ComfyMathExpression", inputs: { expression: LIP_SYNC_OUTPUT_FRAME_EXPRESSION, "values.a": ["132", 0] } });
  assert.deepEqual(graph["207"], { class_type: "ImageFromBatch", inputs: { image: ["122", 0], batch_index: 0, length: ["206", 1] } });
  assert.deepEqual(graph["208"].inputs.audio, ["172", 1]);
  assert.equal(graph["208"].class_type, "CreateVideo"); assert.equal(graph["208"].inputs.fps, 24);
  assert.deepEqual(graph["142"], { class_type: "SaveVideo", inputs: { video: ["208", 0], filename_prefix: "lip-sync/pika", format: "mp4", "format.codec": "h264" } });
  assert.equal(graph["177"], undefined); assert.equal(graph["115"], undefined);
  assert.equal(graph["138"].inputs.value, "人物自然说话"); assert.equal(patch(context({ prompt: "" }))["138"].inputs.value, "");
  assert.ok(template["138"].inputs.value.length > 1000); assert.equal(template["136"].inputs.width[0], "115");
  assert.equal(graph["136"].inputs.width, 1280); assert.equal(graph["136"].inputs.height, 736);
});

test("输出截帧独立于采样对齐，整数秒精确且小数秒向上覆盖至多一帧", () => {
  const graph = patch(context({ seconds: 149, params: { firstSeconds: 3, seed: 42 } }));
  assert.equal(graph["206"].inputs.expression, "ceil(a * 24)");
  for (const duration of [0.2, 5 / 24, 0.25, 0.5, 1, 2.99, 3, 3.001, 3.041667, 5.152, 5.5, 15, 148.999, 149]) {
    const scope = { a: duration, ceil: Math.ceil, max: Math.max };
    const frames = runInNewContext(graph["206"].inputs.expression, scope);
    // ComfyMathExpression 使用 Python 取模；JS 对负数的 % 需规范化后才能对照采样帧数。
    const samplingFrames = runInNewContext(graph["131"].inputs.expression.replace("(5 - (max(5, ceil(a * 24)) % 17)) % 17", "(5 - (max(5, ceil(a * 24)) % 17) + 17) % 17"), scope);
    assert.equal(frames, Math.ceil(duration * 24));
    assert.ok(frames >= 1 && frames <= 4096);
    assert.ok(samplingFrames >= frames, `${duration} 秒采样不足`);
    assert.ok(frames / 24 >= duration && frames / 24 - duration < 1 / 24);
    if (Number.isInteger(duration)) assert.equal(frames, duration * 24);
  }
  assert.deepEqual(graph["206"].inputs["values.a"], ["132", 0]);
  assert.deepEqual(graph["179"].inputs.audio, ["177", 0]);
  assert.equal(runInNewContext(graph["206"].inputs.expression, { a: 3, ceil: Math.ceil }), 72);
  assert.equal(template["206"], undefined); assert.equal(template["207"], undefined);
  assert.deepEqual(template["142"].inputs.images, ["122", 0]); assert.equal(template["142"].inputs.trim_to_audio, true);
  for (const id of ["119", "120", "122", "123", "125", "126", "128", "131", "132", "197", "202", "203", "204"]) {
    assert.deepEqual(graph[id], template[id], `核心链 ${id} 不应被截帧改写`);
  }
  const repeated = applyLipSyncGraph(graph, { entry, context: context({ params: { firstSeconds: 3, seed: 42 } }) });
  assert.deepEqual(repeated, graph);
});

test("小数秒截取使用已核实原生节点并同步三处音频连接", () => {
  for (const firstSeconds of [0.2, 5.5, 149, 150]) {
    const graph = patch(context({ params: { firstSeconds, seed: 0, steps: 50, loraStrength: 1.5, attention: "pytorch attention" } }));
    assert.deepEqual(graph["177"], { class_type: "TrimAudioDuration", inputs: { audio: ["171", 0], start_index: 0, duration: firstSeconds } });
    for (const value of [graph["179"].inputs.audio, graph["172"].inputs.source_audio, graph["136"].inputs["ref_audios.ref_audio_0"]]) assert.deepEqual(value, ["177", 0]);
    assert.deepEqual(graph["208"].inputs.audio, ["172", 1]); assert.equal(graph["129"].inputs.noise_seed, 0);
    assert.equal(graph["124"].inputs.steps, 50); assert.equal(graph["202"].inputs.strength_model, 1.5); assert.equal(graph["197"].inputs.attention, "pytorch attention");
  }
});

test("视频分支接完整24fps帧序列，最多360帧且源音轨不混入", () => {
  const graph = patch(context({ uploadedImages: [], uploadedVideos: [upload("reference.mp4")] }));
  assert.equal(graph["137"], undefined); assert.equal(graph["136"].inputs["ref_images.ref_image_0"], undefined);
  assert.deepEqual(graph["136"].inputs["ref_videos.ref_video_0"], ["205", 0]);
  assert.deepEqual(graph["205"].inputs, { video: "reference.mp4", force_rate: 24, custom_width: 0, custom_height: 0, frame_load_cap: 360, skip_first_frames: 0, select_every_nth: 1, format: "None" });
  assert.equal(Object.keys(graph["136"].inputs).some((key) => key.startsWith("ref_video_audios")), false);
  assert.equal(Object.values(graph).some((node) => Object.values(node.inputs).some((v) => Array.isArray(v) && v[0] === "205" && v[1] === 2)), false);
  const switched = applyLipSyncGraph(graph, { entry, context: context() });
  assert.equal(switched["205"], undefined); assert.deepEqual(switched["136"].inputs["ref_images.ref_image_0"], ["137", 0]);
});

test("其他工作流不经过对口型图修改", () => {
  assert.equal(applyLipSyncGraph(template, { entry: { id: "video-pika_api" }, context: {} }), template);
});

test("严格权重拒绝异名替换，允许同名子目录映射", () => {
  assert.throws(() => applyModelAliases(patch(), () => "wrong.safetensors", undefined, entry), { code: "strict_model_mismatch" });
  const graph = applyModelAliases(patch(), (_class, _input, value) => `models/${value}`, undefined, entry);
  assert.equal(graph["203"].inputs.unet_name, `models/${template["203"].inputs.unet_name}`);
});

test("运行器在绑定之后应用独立分支且不改变主模型，不真实采样", async () => {
  let submitted;
  const result = await runWorkflow({ entry: { ...entry, mainModelFile: "wrong.safetensors" }, context: context({ params: { firstSeconds: 0.2, seed: 31 } }), comfy: {
    submit: async (graph) => { submitted = graph; return { promptId: "mock-only" }; },
    history: async () => ({ status: { completed: true }, outputs: { "142": { gifs: [{ filename: "result.mp4", type: "output" }] } } }),
    view: async () => ({ buffer: Buffer.from("mock"), contentType: "video/mp4" }),
  } });
  assert.equal(submitted["177"].class_type, "TrimAudioDuration"); assert.equal(result.usedSeed, 31);
  assert.deepEqual(submitted["208"].inputs.images, ["207", 0]);
  assert.deepEqual(submitted["208"].inputs.audio, ["172", 1]);
  assert.equal(submitted["142"].class_type, "SaveVideo");
  assert.deepEqual(submitted["142"].inputs.video, ["208", 0]);
  assert.equal(submitted["203"].inputs.unet_name, template["203"].inputs.unet_name);
});

for (const key of ["steps", "seed", "loraStrength", "firstSeconds"]) {
  test(`${key} 拒绝空值、布尔、字符串、NaN和无穷`, () => {
    for (const value of [null, true, false, "", " ", "8", NaN, Infinity, -Infinity, [], {}]) assert.throws(() => normalizeLipSyncParams({ [key]: value }), { code: "invalid_lip_sync_parameter" });
  });
}

test("特殊参数边界和不支持能力严格拒绝", () => {
  for (const params of [{ steps: 0 }, { steps: 51 }, { steps: 1.5 }, { seed: -1 }, { seed: 1.5 }, { seed: Number.MAX_SAFE_INTEGER + 1 }, { loraStrength: -0.1 }, { loraStrength: 1.51 }, { firstSeconds: 0.1 }, { firstSeconds: 151 }, { attention: "sage" }, { attention: null }, { interpolation: "2x" }, { negative: "bad" }, { loras: [] }, { lightx2v: true }]) assert.throws(() => normalizeLipSyncParams(params));
  for (const raw of [null, "", "null", "[]", "true", "{", []]) assert.throws(() => normalizeLipSyncParams(raw));
  assert.equal(normalizeLipSyncParams().steps, 8); assert.equal(normalizeLipSyncParams().loraStrength, 0.75);
  assert.equal(normalizeLipSyncParams({ seed: 0 }).seed, 0); assert.equal(normalizeLipSyncParams({ loraStrength: 0 }).loraStrength, 0);
});

test("显式尺寸不允许自动取整或超像素限制", () => {
  for (const size of [undefined, null, "", "1280x720", "3840x2176", "0x32", "32x99999", "32x32junk", { width: true, height: 32 }]) assert.throws(() => lipSyncSize(size));
  assert.deepEqual(lipSyncSize("1920x1088"), { width: 1920, height: 1088 });
  assert.deepEqual(lipSyncSize("1088x1920"), { width: 1088, height: 1920 });
});

test("媒体不去重不截断，图视频互斥且音频必须恰好一份", () => {
  for (const list of [[], [files()[0]], [files()[1]], [...files(), files()[0]], [...files(), files()[1]], [...files(), file("video", "mp4")], [file("image", "exe"), files()[1]], [...files(), file("image", "png", { fieldname: "unknown" })]]) assert.throws(() => lipSyncUploadFiles(list));
  assert.equal(lipSyncUploadFiles([files()[0], file("audio", "mp4", { mimetype: "video/mp4" })]).audios.length, 1);
});

test("音频探针拒绝未知时长和超限整段，不能被浏览器时长绕过", async () => {
  for (const duration of [0, -1, NaN, Infinity, 0.1, 149.01, 600]) await assert.rejects(validateLipSyncRequest({ body: { ...body(), seconds: 1, source_duration_seconds: 1 }, files: files(), probe: mediaProbe(duration) }));
  const request = await validateLipSyncRequest({ body: body({ firstSeconds: 8 }), files: files(), probe: mediaProbe(600) });
  assert.equal(request.audioDuration, 600); assert.equal(request.effectiveDuration, 8);
  assert.equal((await validateLipSyncRequest({ body: body({ firstSeconds: 150 }), files: files(), probe: mediaProbe(5) })).effectiveDuration, 5);
  assert.equal((await validateLipSyncRequest({ body: body(), files: files(), probe: mediaProbe(149) })).warnings.length, 1);
});

test("参考视频真实时长须2–15秒，未知或缺少视频节点明确报错", async () => {
  const list = [file("video", "mp4"), file("audio", "wav")];
  for (const seconds of [0, 1, 15.01, 100]) await assert.rejects(validateLipSyncRequest({ body: body(), files: list, probe: mediaProbe(5, seconds) }), /时长|2–15/);
  for (const seconds of [2, 15]) assert.equal((await validateLipSyncRequest({ body: body(), files: list, probe: mediaProbe(5, seconds) })).videoDuration, seconds);
  await assert.rejects(validateLipSyncRequest({ body: body(), files: list, probe: mediaProbe(), hasNodeClass: (name) => name !== "VHS_LoadVideo" }), { code: "lip_sync_nodes_missing" });
  await assert.rejects(validateLipSyncRequest({ body: body({ firstSeconds: 0.2 }), files: files(), probe: mediaProbe(), hasNodeClass: (name) => name !== "TrimAudioDuration" }), { code: "lip_sync_nodes_missing" });
});

test("运行时截帧和封装节点缺失时在探测、上传前拒绝", async () => {
  for (const missing of ["ComfyMathExpression", "ImageFromBatch", "CreateVideo", "SaveVideo"]) {
    await assert.rejects(validateLipSyncRequest({ body: body(), files: files(), probe: async () => assert.fail("缺节点不应继续探测"), hasNodeClass: (name) => name !== missing }), (error) => error.code === "lip_sync_nodes_missing" && error.message.includes(missing));
  }
});

test("伪装扩展名和不含音轨的音频不能通过内容探针", async () => {
  await assert.rejects(validateLipSyncRequest({ body: body(), files: files(), probe: async () => ({ streams: [{ codec_type: "video", duration: 5 }] }) }), { code: "invalid_lip_sync_media" });
  await assert.rejects(validateLipSyncRequest({ body: body(), files: files(), probe: async (f) => f.fieldname === "audios" ? { streams: [{ codec_type: "audio", duration: 5 }] } : { streams: [{ codec_type: "video", codec_name: "h264" }], format: { format_name: "mov,mp4" } } }), { code: "invalid_lip_sync_media" });
});

test("真实ffprobe读取上传WAV，探针临时文件清理且禁用shell", async () => {
  const info = await probeLipSyncMedia(file("audio", "wav", { buffer: wav(0.5) }));
  assert.equal(info.streams[0].codec_type, "audio"); assert.equal(Number(info.streams[0].duration), 0.5);
  let temp;
  await probeLipSyncMedia(file("audio", "wav"), { execute: async (_bin, args, options) => {
    temp = args.at(-1); assert.equal(options.shell, false); assert.equal(options.windowsHide, true);
    assert.ok(args.includes("file,pipe")); assert.ok((await fs.stat(temp)).size > 0);
    return { stdout: JSON.stringify(info) };
  } });
  await assert.rejects(fs.stat(temp), { code: "ENOENT" });
  await assert.rejects(probeLipSyncMedia(file("audio", "wav"), { execute: async () => { throw Object.assign(new Error("缺失"), { code: "ENOENT" }); } }), { code: "lip_sync_probe_unavailable" });
});

test("旧VHS封装诊断（非当前输出路径）：展示apad/shortest的AAC尾包截短", { skip: process.env.LIP_SYNC_LEGACY_MUX_DIAGNOSTIC !== "1" }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lip-sync-mux-test-"));
  const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg", ffprobe = process.env.FFPROBE_PATH || "ffprobe";
  const run = (args, options = {}) => execFileSync(ffmpeg, ["-v", "error", "-n", ...args], { windowsHide: true, timeout: 20000, ...options });
  try {
    for (const duration of [0.2, 2.99, 3, 3.001]) {
      const frames = runInNewContext(patch()["206"].inputs.expression, { a: duration, ceil: Math.ceil });
      const input = path.join(root, `${duration}-video.mp4`), output = path.join(root, `${duration}-mux.mp4`);
      // 仅 CPU 色块与波形管道，沿用 VHS 的 AAC / apad / shortest；不会提交 ComfyUI。
      run(["-f", "lavfi", "-i", "color=c=blue:s=64x64:r=24", "-frames:v", String(frames), "-c:v", "libx264", "-bf", "3", "-pix_fmt", "yuv420p", input]);
      run(["-i", input, "-ar", "16000", "-ac", "1", "-f", "f32le", "-i", "-", "-c:v", "copy", "-c:a", "aac", "-movflags", "use_metadata_tags", "-af", `apad=whole_dur=${frames / 24 + 1}`, "-shortest", output], { input: Buffer.alloc(Math.round(duration * 16000) * 4) });
      const info = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-count_frames", "-show_entries", "stream=codec_type,duration,nb_frames,nb_read_frames,avg_frame_rate:format=duration", "-of", "json", output], { encoding: "utf8", windowsHide: true, timeout: 20000 }));
      const video = info.streams.find((stream) => stream.codec_type === "video"), audio = info.streams.find((stream) => stream.codec_type === "audio");
      assert.equal(Number(video.nb_frames), frames); assert.equal(Number(video.nb_read_frames), frames); assert.equal(video.avg_frame_rate, "24/1");
      assert.ok(Math.abs(Number(video.duration) - frames / 24) < 0.000001);
      assert.ok(Number(video.duration) + 0.000001 >= duration && Number(video.duration) - duration <= 1 / 24 + 0.000001);
      assert.ok(Number(video.duration) + 0.000001 >= Number(audio.duration));
      // 该回归只保证视频帧覆盖；显式上报当前 ffmpeg 的 AAC 尾包截短，不能把容器时长当音轨时长。
      t.diagnostic(JSON.stringify({ sourceSeconds: duration, frames: Number(video.nb_frames), videoSeconds: Number(video.duration), audioSeconds: Number(audio.duration), containerSeconds: Number(info.format.duration), audioTailShortfall: Math.max(0, duration - Number(audio.duration)) }));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("真实8188只读schema和源哈希：转换一致且图片/视频/截取图静态合法", { skip: process.env.LIP_SYNC_LIVE_SCHEMA !== "1" }, async () => {
  const sourcePath = process.env.LIP_SYNC_SOURCE || "D:/software/ComfyUI_windows_portable/ComfyUI/user/default/workflows/妲己大撒哔-音频驱动Pika_api.json";
  const source = await fs.readFile(sourcePath), ui = JSON.parse(source);
  assert.equal(crypto.createHash("sha256").update(source).digest("hex"), entry.source.sha256);
  assert.equal(ui.nodes.length, 24);
  const response = await fetch("http://127.0.0.1:8188/object_info", { signal: AbortSignal.timeout(20000) }); assert.equal(response.status, 200);
  const info = await response.json();
  assert.deepEqual(info.ImageFromBatch.input.required, { image: ["IMAGE", {}], batch_index: ["INT", { default: 0, min: -16384, max: 16384 }], length: ["INT", { default: 1, min: 1, max: 4096 }] });
  assert.equal(info.ComfyMathExpression.output[1], "INT");
  const converted = convertUiWorkflow(ui, info).workflow;
  assert.deepEqual(Object.keys(template), Object.keys(converted));
  for (const [id, node] of Object.entries(template)) { assert.equal(node.class_type, converted[id].class_type); assert.deepEqual(node.inputs, converted[id].inputs, id); }
  for (const graph of [patch(), ...[0.2, 3, 3.001].map((firstSeconds) => patch(context({ params: { firstSeconds } }))), patch(context({ uploadedImages: [], uploadedVideos: [upload("ref.mp4")], params: { attention: "pytorch attention" } }))]) {
    for (const [id, node] of Object.entries(graph)) {
      const schema = info[node.class_type]; assert.ok(schema, node.class_type);
      const defs = { ...schema.input.required, ...schema.input.optional };
      for (const [name, definition] of Object.entries(schema.input.required || {})) {
        if (definition[0] === "COMFY_AUTOGROW_V3") assert.ok(Object.keys(node.inputs).some((k) => k.startsWith(`${name}.`)), `${id}.${name}`);
        else assert.ok(name in node.inputs, `${id}.${name}`);
      }
      for (const [name, value] of Object.entries(node.inputs)) {
        let definition = defs[name];
        if (!definition && name.includes(".")) {
          const parent = defs[name.split(".")[0]];
          if (parent?.[0] === "COMFY_DYNAMICCOMBO_V3") {
            const selected = parent[1].options.find(option => option.key === node.inputs[name.split(".")[0]]);
            definition = selected?.inputs?.required?.[name.split(".").slice(1).join(".")];
          } else {
            assert.equal(parent?.[0], "COMFY_AUTOGROW_V3", `${id}.${name}`);
            definition = Object.values(parent[1].template.input.required)[0];
          }
        }
        if (!definition) { assert.equal(node.class_type, "VHS_VideoCombine"); assert.ok(["pix_fmt", "crf", "save_metadata", "trim_to_audio"].includes(name)); continue; }
        const [type, options = {}] = definition;
        if (Array.isArray(value)) {
          assert.ok(graph[value[0]], `${id}.${name} 悬空连接`);
          const output = info[graph[value[0]].class_type].output[value[1]];
          assert.ok(String(type).split(",").includes(output), `${id}.${name} ${output} -> ${type}`);
        } else if (!["LoadImage", "LoadAudio", "VHS_LoadVideo"].includes(node.class_type) || !["image", "audio", "video"].includes(name)) {
          if (Array.isArray(type)) assert.ok(type.includes(value), `${id}.${name} ${value}`);
          if (options.options) assert.ok(options.options.some(option => (typeof option === "object" ? option.key : option) === value), `${id}.${name}`);
          if (options.min !== undefined) assert.ok(value >= options.min, `${id}.${name}`);
          if (options.max !== undefined) assert.ok(value <= options.max, `${id}.${name}`);
        }
      }
    }
  }
  assert.equal(crypto.createHash("sha256").update(await fs.readFile(sourcePath)).digest("hex"), entry.source.sha256);
});
