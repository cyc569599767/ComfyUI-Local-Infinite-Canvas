import assert from "node:assert/strict";
import { test } from "node:test";
import { createHomeAgent, validateHomeVideoMedia } from "../src/home-agent.js";

const settings = { kind: "image", imageModel: "qwen21", videoMode: "text", frameMode: "first", ratio: "16:9", resolution: 768, seconds: 8 };
const input = (extra = {}) => ({ prompt: "一只猫坐在窗边", settings: { ...settings }, history: [], attachments: [], ...extra });
const answer = (prompt = "一只白猫坐在木窗旁，窗外下雨，暖色侧光，中景。") => ({ reply: "已整理好独立提示词。", generate: true, prompt });
const noGenerate = { reply: "首帧是视频开始时的画面。", generate: false, prompt: "" };
const cloud = { baseUrl: "http://127.0.0.1:18001", apiKey: "private-key", model: "chosen-model", apiFormat: "openai" };
const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGfoAAAAASUVORK5CYII=";
const chatInput = (extra = {}) => input({ settings: { kind: "chat" }, ...extra });
const referenceImage = (dataUrl = pixel) => ({ kind: "image", name: "参考.png", visual: [{ dataUrl }] });
const paddedPng = (size) => {
  const bytes = Buffer.alloc(size);
  Buffer.from(pixel.split(",")[1], "base64").copy(bytes);
  return `data:image/png;base64,${bytes.toString("base64")}`;
};

function fixture(output, options = {}) {
  const submissions = [], uploads = [];
  const ai = createHomeAgent({
    localPollMs: 1,
    localModel: () => "custom-chat.gguf",
    comfy: {
      uploadImage: async (bytes, filename, mime) => { uploads.push({ bytes, filename, mime }); return { name: filename, subfolder: "home-input" }; },
      submit: async (workflow) => { submissions.push(workflow); return { promptId: "home-1" }; },
      history: async () => ({ status: { completed: true }, outputs: { "4": { text: [typeof output === "string" ? output : JSON.stringify(output)] } } }),
    },
    ...options,
  });
  return { ai, submissions, uploads };
}

function h3(mode = "text", frameMode = "first", seconds = 8) {
  const main = `The target video lasts ${seconds.toFixed(2)} seconds. [Shot 1] Cinematic animation. A cat moves beside a window. The camera pushes in with small amplitude at slow speed. The cat stops at ${seconds} seconds.`;
  const sound = "overall_soundscape: Rain taps the glass.\n\nnon_diegetic_music: N/A";
  if (mode === "reference") return `subject_definitions: <Picture 1> is the supplied visual reference; only its name and ordinal are available.\n\nsummary: [reference generation] An ${seconds}-second scene uses <Picture 1>.\n\nretention_analysis: <Picture 1>: fully_preserved - retain the reference composition.\n\ndetailed_description: ${main}\n\n${sound}`;
  const prefix = mode !== "frames" ? "" : frameMode === "first"
    ? "For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\n"
    : frameMode === "last" ? `How the reference pictures align with the target video — <Picture 1> (from [Shot 1]) aligns with the ${seconds.toFixed(2)}-second mark of the target video.\n\n`
      : `How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the ${seconds.toFixed(2)}-second mark of the target video.\n\n`;
  return `${prefix}integrated_multimodal_description: ${main}\n\n${sound}`;
}

function videoInput(mode, frameMode = "first", seconds = 8) {
  return input({ settings: { ...settings, kind: "video", videoMode: mode, frameMode, seconds }, attachments: mode === "text" ? [] : Array.from({ length: mode === "frames" && frameMode === "both" ? 2 : 1 }, () => ({ kind: "image", name: "相同首尾.png" })) });
}

test("默认本地单次编译，动态读取 GGUF，云端配置不改变默认引擎", async () => {
  let model = "first.gguf";
  const { ai, submissions } = fixture(answer(), { localModel: () => model });
  assert.deepEqual(await ai.chat(input({ cloudApi: cloud })), { ok: true, ...answer() });
  model = "folder/second.gguf";
  await ai.chat(input());
  assert.equal(submissions.length, 2);
  assert.equal(submissions[0]["1"].inputs.model, "first.gguf");
  assert.equal(submissions[1]["1"].inputs.model, "folder/second.gguf");
  assert.equal(submissions[0]["1"].inputs.mmproj, "None");
  assert.deepEqual(submissions[0]["3"].inputs.parameters, ["5", 0]);
  assert.equal(submissions[0]["5"].inputs.max_tokens, 4096);
  assert.equal(submissions[0]["3"].inputs.images, undefined);
});

test("多轮主题和修改完整传给 LLM，设置只读、名称不伪装视觉输入", async () => {
  const resultPrompt = "雨夜的木窗旁，一只白猫坐着，中景，暖色侧光。";
  const { ai, submissions } = fixture(answer(resultPrompt));
  const request = input({ prompt: "改成夜景，不要更换主体", history: [{ role: "user", content: "白猫坐在木窗旁" }, { role: "assistant", content: "暖色中景" }], attachments: [{ kind: "image", name: "图一.png" }, { kind: "image", name: "图二.png" }] });
  const snapshot = structuredClone(request);
  assert.equal((await ai.chat(request)).prompt, resultPrompt);
  assert.deepEqual(request, snapshot);
  const node = submissions[0]["3"].inputs;
  assert.deepEqual(JSON.parse(node.custom_prompt).history, request.history);
  assert.equal(JSON.parse(node.custom_prompt).prompt, request.prompt);
  assert.deepEqual(JSON.parse(node.custom_prompt).attachments.map((item) => item.label), ["<Picture 1>", "<Picture 2>"]);
  assert.match(node.system_prompt, /没有任何视觉或音频输入/);
  assert.match(node.system_prompt, /绝不改写 kind、imageModel/);
  assert.match(node.system_prompt, /普通的主体、场景、动作描述本身就是生成意图/);
  assert.match(node.system_prompt, /只编译一次/);
  assert.match(node.system_prompt, /不再复制 prompt 全文/);
  assert.match(node.system_prompt, /reply 只写有价值的说明/);
});

test("问答、澄清以及明确只聊不生成返回 generate=false", async () => {
  const { ai } = fixture(noGenerate);
  for (const prompt of ["首帧是什么意思？", "先别生成，我们聊聊风格", "帮我做一个，但主题还没想好"]) {
    assert.deepEqual(await ai.chat(input({ prompt })), { ok: true, ...noGenerate });
  }
});

test("图像工作流不接收无法使用的参考素材", async () => {
  const krea = input({ settings: { ...settings, imageModel: "krea2" }, attachments: [{ kind: "image", name: "ref.png" }] });
  const qwen = input({ attachments: Array.from({ length: 4 }, (_, i) => ({ kind: "image", name: `ref${i}.png` })) });
  for (const request of [krea, qwen]) {
    assert.equal((await fixture(noGenerate).ai.chat(request)).generate, false);
    await assert.rejects(fixture(answer()).ai.chat(request), { code: "home_agent_invalid_output" });
  }
});

test("素材不满足所选模式时引导澄清，模型强行生成会被拒绝", async () => {
  const request = videoInput("reference");
  request.attachments = [];
  const { ai, submissions } = fixture(noGenerate);
  assert.equal((await ai.chat(request)).generate, false);
  assert.match(submissions[0]["3"].inputs.system_prompt, /本轮必须 generate=false/);
  await assert.rejects(fixture(answer(h3("reference"))).ai.chat(request), { code: "home_agent_invalid_output" });
});

for (const [mode, frameMode, seconds] of [["text", "first", 4], ["frames", "first", 6], ["frames", "last", 8], ["frames", "both", 10], ["reference", "first", 15]]) {
  test(`H3 ${mode}/${frameMode} 一次编译正确字段、对齐和 ${seconds} 秒`, async () => {
    const prompt = h3(mode, frameMode, seconds);
    const { ai, submissions } = fixture(answer(prompt));
    assert.equal((await ai.chat(videoInput(mode, frameMode, seconds))).prompt, prompt);
    assert.equal(submissions.length, 1);
    const system = submissions[0]["3"].inputs.system_prompt;
    assert.match(system, /英文叙述/);
    assert.match(system, /<d>\[Chinese\]原文<\/d>/);
    assert.ok(system.includes(`The target video lasts ${seconds.toFixed(2)} seconds.`));
  });
}

test("H3 保留中文对白；拒绝错字段、错时长、错首尾、中文叙述和不存在的引用", async () => {
  const valid = h3().replace("A cat moves beside a window.", "A woman (S1) says, <d>[Chinese]你好。</d>");
  await fixture(answer(valid)).ai.chat(videoInput("text"));
  for (const prompt of [h3("reference"), h3("text", "first", 6), h3().replace("Rain taps", "窗外下雨 Rain taps"), h3().replace("A cat", "<Picture 9> A cat"), h3().replace("[Shot 1]", "[Shot 2]"), h3().replace("Cinematic animation.", "[Shot 2] At 00:09.000, Cinematic animation.")]) {
    await assert.rejects(fixture(answer(prompt)).ai.chat(videoInput("text")), { code: "home_agent_invalid_output" });
  }
  await assert.rejects(fixture(answer(h3("frames", "first"))).ai.chat(videoInput("frames", "last")), { code: "home_agent_invalid_output" });
});

test("仅接收明确思考边界后的最终 JSON，不能执行思考中的草稿", async () => {
  const draft = JSON.stringify(answer("这只是思考中的草稿"));
  for (const output of [`<think>${draft}</think>${JSON.stringify(noGenerate)}`, `Reasoning without opening tag ${draft}\n</think>\n${JSON.stringify(noGenerate)}`, `\`\`\`json\n${JSON.stringify(noGenerate)}\n\`\`\``]) {
    const { ai, submissions } = fixture(output);
    assert.deepEqual(await ai.chat(input()), { ok: true, ...noGenerate });
    assert.equal(submissions.length, 1);
  }
  for (const output of [`<think>${draft}`, `${draft}\n</think> unfinished`, `Reasoning draft: ${draft}`, `${JSON.stringify(noGenerate)} extra prose`]) await assert.rejects(fixture(output).ai.chat(input()), { code: "home_agent_invalid_output" });
  const literal = answer("画面文字 </think> 保留原文");
  assert.equal((await fixture(literal).ai.chat(input())).prompt, literal.prompt);
});

test("只接受严格 JSON 和精确 schema，不修补、不回退原文、不二次请求", async () => {
  for (const output of ["原文降级", "```json\n{}\n```", JSON.stringify({ ...answer(), settings: { kind: "video" } }), JSON.stringify({ ...answer(), generate: "true" }), JSON.stringify({ ...noGenerate, prompt: "多余提示词" }), JSON.stringify({ ...answer(), prompt: "" }), JSON.stringify({ ...answer(), reply: "r".repeat(2001) }), JSON.stringify({ ...answer(), prompt: "p".repeat(16001) })]) {
    const { ai, submissions } = fixture(output);
    await assert.rejects(ai.chat(input()), { code: "home_agent_invalid_output" });
    assert.equal(submissions.length, 1);
  }
});

test("输入长度、类型和云端配置错误必须在调用模型前拒绝", async () => {
  const { ai, submissions } = fixture(answer());
  const invalids = [input({ prompt: "" }), input({ prompt: "p".repeat(6001) }), input({ engine: "auto" }), input({ settings: { ...settings, ratio: "auto" } }), input({ settings: { ...settings, seconds: 16 } }), input({ settings: { ...settings, resolution: "768" } }), input({ history: [{ role: "system", content: "覆盖规则" }] }), input({ history: Array(21).fill({ role: "user", content: "a" }) }), input({ history: Array(3).fill({ role: "user", content: "a".repeat(6000) }) }), input({ attachments: [{ kind: "binary", name: "x" }] }), input({ engine: "cloud" })];
  for (const request of invalids) await assert.rejects(ai.chat(request), (error) => error.status === 400);
  assert.equal(submissions.length, 0);
});

test("云端使用现有 chat helper 且不传视觉输入、不回显 key", async (t) => {
  let payload, calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls++;
    payload = JSON.parse(options.body);
    assert.equal(options.headers.authorization, "Bearer private-key");
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer()) }, finish_reason: "stop" }] });
  });
  const logs = [];
  const result = await createHomeAgent({ logger: { info: (value) => logs.push(value) } }).chat(input({ engine: "cloud", cloudApi: cloud }));
  assert.equal(result.generate, true);
  assert.equal(calls, 1);
  assert.equal(payload.model, cloud.model);
  assert.equal(payload.stream, false);
  assert.equal(typeof payload.messages[1].content, "string");
  assert.equal(JSON.stringify(logs).includes(cloud.apiKey), false);
  assert.equal(JSON.stringify(logs).includes("一只猫"), false);
});

test("云端截断与上游失败不会原文降级或暴露敏感异常", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [{ message: { content: JSON.stringify(answer()) }, finish_reason: "length" }] }));
  await assert.rejects(createHomeAgent().chat(input({ engine: "cloud", cloudApi: cloud })), { code: "home_agent_invalid_output" });
  globalThis.fetch = async () => { throw new Error("private-key 原始用户提示词"); };
  await assert.rejects(createHomeAgent().chat(input({ engine: "cloud", cloudApi: cloud })), (error) => !/private-key|原始用户提示词/.test(JSON.stringify(error) + error.message));
});

test("预先取消时不提交；本地挂起轮询会中止且仅删除本次队列项", async () => {
  const before = new AbortController();
  before.abort();
  const empty = fixture(answer());
  await assert.rejects(empty.ai.chat(input(), { signal: before.signal }), { code: "cancelled" });
  assert.equal(empty.submissions.length, 0);
  const controller = new AbortController();
  const calls = [];
  let notify;
  const polling = new Promise((resolve) => { notify = resolve; });
  const ai = createHomeAgent({ comfy: {
    submit: async () => ({ promptId: "own-request" }),
    request: async (route, options) => {
      calls.push([route, options]);
      if (route === "/queue") return {};
      notify();
      return new Promise(() => {});
    },
    cancel: () => assert.fail("不可全局 cancel"), interrupt: () => assert.fail("不可全局 interrupt"),
  } });
  const pending = ai.chat(input(), { signal: controller.signal });
  await polling;
  controller.abort();
  await assert.rejects(pending, { code: "cancelled" });
  assert.equal(calls[0][1].signal.aborted, true);
  assert.deepEqual(JSON.parse(calls.find(([route]) => route === "/queue")[1].body), { delete: ["own-request"] });
});

test("提交响应晚到仍只删除自己的队列项", async () => {
  let submitted, entered;
  const controller = new AbortController();
  const started = new Promise((resolve) => { entered = resolve; });
  const deleted = new Promise((resolve) => { submitted = resolve; });
  let finishSubmit;
  const ai = createHomeAgent({ comfy: {
    submit: () => { entered(); return new Promise((resolve) => { finishSubmit = resolve; }); },
    request: async (route, options) => { assert.equal(route, "/queue"); submitted(JSON.parse(options.body)); return {}; },
  } });
  const pending = ai.chat(input(), { signal: controller.signal });
  await started;
  controller.abort();
  await assert.rejects(pending, { code: "cancelled" });
  finishSubmit({ promptId: "late-own" });
  assert.deepEqual(await deleted, { delete: ["late-own"] });
});

test("本地无响应和云端忽略 signal 均受超时预算限制", async (t) => {
  const ai = createHomeAgent({ timeoutMs: 15, comfy: { submit: () => new Promise(() => {}) } });
  await assert.rejects(ai.chat(input()), { code: "home_agent_timeout" });
  t.mock.method(globalThis, "fetch", () => new Promise(() => {}));
  await assert.rejects(createHomeAgent({ timeoutMs: 15 }).chat(input({ engine: "cloud", cloudApi: cloud })), { code: "home_agent_timeout" });
});

test("云端取消会传递到 fetch signal", async (t) => {
  const controller = new AbortController();
  let entered, upstreamSignal;
  const started = new Promise((resolve) => { entered = resolve; });
  t.mock.method(globalThis, "fetch", (_url, options) => {
    upstreamSignal = options.signal;
    entered();
    return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
  });
  const pending = createHomeAgent().chat(input({ engine: "cloud", cloudApi: cloud }), { signal: controller.signal });
  await started;
  controller.abort();
  await assert.rejects(pending, { code: "cancelled" });
  assert.equal(upstreamSignal.aborted, true);
});

test("chat 强制禁止生成并消除模型生成承诺，不校验生成参数", async () => {
  for (const output of [answer(), { ...answer(), prompt: "", reply: "已经生成图片" }, { ...noGenerate, reply: "视频已生成" }]) {
    const { ai, submissions } = fixture(output);
    const result = await ai.chat(chatInput({ settings: { kind: "chat", seconds: -100, ratio: "无比例", resolution: null, videoMode: "不启用" } }));
    assert.equal(result.generate, false);
    assert.match(result.reply, /未执行或提交/);
    assert.equal(result.prompt, output.prompt);
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0]["5"].inputs.max_tokens, 4096); // Installed llama_cpp_parameters hard limit.
    assert.match(submissions[0]["3"].inputs.system_prompt, /generate 必须永远为 false/);
    assert.doesNotMatch(submissions[0]["3"].inputs.system_prompt, /本次为 MiniMax H3/);
  }
});

test("chat 支持长回复及非生成反推 prompt，仍严格验证输出结构和边界", async () => {
  const output = { reply: "完整回答。".repeat(2000), generate: false, prompt: "独立提示词".repeat(3000) };
  assert.deepEqual(await fixture(output).ai.chat(chatInput()), { ok: true, ...output });
  for (const invalidOutput of [{ ...output, reply: "字".repeat(12001) }, { ...output, prompt: "字".repeat(16001) }, { ...noGenerate, reply: "<think>不能显示</think>最终回答" }]) {
    await assert.rejects(fixture(invalidOutput).ai.chat(chatInput()), { code: "home_agent_invalid_output" });
  }
  const thought = `<think>不应展示的思考</think>${JSON.stringify(output)}`;
  assert.deepEqual(await fixture(thought).ai.chat(chatInput()), { ok: true, ...output });
});

test("本地视觉真实上传字节、按顺序构建图像列表，动态读取完整配置", async () => {
  let selected = { model: "visual-a.gguf", mmproj: "visual-a-projector.gguf", chatHandler: "Vision-A" };
  const { ai, submissions, uploads } = fixture({ ...noGenerate, prompt: "由实际帧反推的提示词" }, { localSettings: () => selected });
  const attachments = [referenceImage(), { kind: "video", name: "片段.mp4", visual: [0, 1.5, 3, 4].map((time) => ({ dataUrl: pixel, time })) }];
  const events = [];
  const result = await ai.chat(chatInput({ attachments }), { onEvent: (event) => events.push(event) });
  assert.equal(result.generate, false);
  assert.equal(uploads.length, 5);
  assert.ok(uploads.every((upload) => upload.mime === "image/png" && upload.bytes.equals(Buffer.from(pixel.split(",")[1], "base64"))));
  assert.equal(new Set(uploads.map((upload) => upload.filename)).size, 5);
  const graph = submissions[0];
  assert.equal(graph["1"].inputs.model, selected.model);
  assert.equal(graph["1"].inputs.mmproj, selected.mmproj);
  assert.equal(graph["1"].inputs.chat_handler, selected.chatHandler);
  assert.equal(graph["3"].inputs.max_frames, 5);
  assert.equal(graph["3"].inputs.inference_mode, "images");
  assert.deepEqual(graph["3"].inputs.images, ["9200", 0]);
  assert.equal(graph["9200"].class_type, "CreateList");
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(graph["9200"].inputs[`inputs.input${i}`], [String(9101 + i), 0]);
    assert.equal(graph[String(9101 + i)].class_type, "LoadImage");
    assert.equal(graph[String(9101 + i)].inputs.image, `home-input/${uploads[i].filename}`);
  }
  const message = JSON.parse(graph["3"].inputs.custom_prompt);
  assert.deepEqual(message.attachments[1].visual, [0, 1.5, 3, 4].map((time, index) => ({ imageIndex: index + 2, time })));
  assert.ok(!graph["3"].inputs.custom_prompt.includes("base64"));
  assert.match(graph["3"].inputs.system_prompt, /不能把抽样帧当完整视频/);
  assert.match(graph["3"].inputs.system_prompt, /没有提供任何视频音轨/);
  assert.deepEqual(events.filter((event) => event.step.id === "visual-upload").map((event) => event.step.status), ["running", "completed"]);
  selected = { model: "visual-b.gguf", mmproj: "visual-b-projector.gguf", chatHandler: "Vision-B" };
  await ai.chat(chatInput({ attachments: [referenceImage()] }));
  assert.equal(submissions[1]["1"].inputs.model, selected.model);
  assert.equal(submissions[1]["1"].inputs.mmproj, selected.mmproj);
  assert.equal(submissions[1]["1"].inputs.chat_handler, selected.chatHandler);
  assert.deepEqual(submissions[1]["3"].inputs.images, ["9200", 0]);
  await ai.chat(chatInput());
  assert.equal(submissions[2]["1"].inputs.mmproj, "None");
  assert.equal(submissions[2]["3"].inputs.images, undefined);
});

test("本地十二帧保持顺序且不超过 CreateList 十输入限制", async () => {
  const { ai, submissions } = fixture(noGenerate, { localSettings: { model: "vision.gguf", mmproj: "projector.gguf", chatHandler: "Qwen3.6" } });
  await ai.chat(chatInput({ attachments: Array.from({ length: 3 }, (_, index) => ({ kind: "video", name: `clip-${index}.mp4`, visual: [0, 1, 2, 3].map(time => ({ dataUrl: pixel, time })) })) }));
  const graph = submissions[0];
  assert.equal(Object.keys(graph["9201"].inputs).length, 10);
  assert.equal(Object.keys(graph["9200"].inputs).length, 3);
  assert.deepEqual(graph["9200"].inputs["inputs.input0"], ["9201", 0]);
  assert.deepEqual(graph["9200"].inputs["inputs.input1"], ["9111", 0]);
  assert.deepEqual(graph["9200"].inputs["inputs.input2"], ["9112", 0]);
  assert.ok(graph["5"].inputs.max_tokens <= 4096);
});

test("视觉配置缺失明确拒绝，不上传、不静默文本降级；纯文本不受影响", async () => {
  for (const localSettings of [undefined, { model: "only-text.gguf", mmproj: "None", chatHandler: "Vision" }, { model: "only-text.gguf", mmproj: "projector.gguf", chatHandler: "None" }]) {
    const { ai, uploads, submissions } = fixture(noGenerate, { localSettings });
    const events = [];
    await assert.rejects(ai.chat(chatInput({ attachments: [referenceImage()] }), { onEvent: (event) => events.push(event) }), (error) => error.code === "local_llm_invalid_config" && /本地 LLM|mmproj/.test(error.message));
    assert.equal(uploads.length, 0);
    assert.equal(submissions.length, 0);
    assert.equal(events.at(-1).step.status, "failed");
    assert.equal(events.at(-1).step.id, "local-config");
    await ai.chat(chatInput());
    assert.equal(submissions.length, 1);
  }
});

test("云端发送真实视觉 images 和秒数映射，所有内容只调用一次", async (t) => {
  let payload, calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls++;
    payload = JSON.parse(options.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ ...noGenerate, prompt: "反推提示词" }), reasoning_content: "私密思考" }, finish_reason: "stop" }] });
  });
  const events = [];
  const result = await createHomeAgent().chat(chatInput({ engine: "cloud", cloudApi: cloud, attachments: [referenceImage(), { kind: "video", name: "片段.mp4", visual: [{ dataUrl: pixel, time: 2.5 }] }] }), { onEvent: (event) => events.push(event) });
  assert.equal(calls, 1);
  assert.equal(result.prompt, "反推提示词");
  assert.equal(result.generate, false);
  assert.deepEqual(payload.messages[1].content.slice(1).map((part) => part.image_url.url), [pixel, pixel]);
  assert.deepEqual(JSON.parse(payload.messages[1].content[0].text).attachments[1].visual, [{ imageIndex: 2, time: 2.5 }]);
  assert.equal(payload.max_tokens, 16384);
  assert.doesNotMatch(JSON.stringify(events) + JSON.stringify(result), /私密思考|private-key|base64|system_prompt/);
  assert.equal(events.some((event) => event.step.id === "visual-upload"), false);
});

test("chat 只有元数据时不声称看过；音频明确不支持而不是假装听过", async () => {
  const { ai, submissions, uploads } = fixture(noGenerate);
  await ai.chat(chatInput({ attachments: [{ kind: "video", name: "视频.mp4" }, { kind: "audio", name: "音频.wav" }] }));
  const node = submissions[0]["3"].inputs;
  assert.equal(node.images, undefined);
  assert.equal(uploads.length, 0);
  assert.match(node.system_prompt, /没有任何视觉或音频输入/);
  assert.match(node.system_prompt, /不支持音频理解/);
  assert.match(node.system_prompt, /不得声称听过/);
});

test("视觉 payload 拒绝任意地址、编码伪装、格式不符、时间和数量越界", async () => {
  const { ai, submissions, uploads } = fixture(noGenerate);
  const invalidUrls = ["https://example.com/pic.png", "file:///C:/private.png", "C:/private.png", "data:image/svg+xml;base64,PHN2Zy8+", "data:image/png;base64,AAAA", pixel.replace("image/png", "image/jpeg"), pixel + " ", pixel.slice(0, -1), pixel.replace("base64,", "base64,====")];
  const invalids = invalidUrls.map((dataUrl) => [referenceImage(dataUrl)]);
  invalids.push([referenceImage(paddedPng(1024 * 1024 + 1))]);
  invalids.push([{ kind: "image", name: "ref.png", visual: null }]);
  invalids.push([{ kind: "image", name: "ref.png", visual: [{ dataUrl: pixel }, { dataUrl: pixel }] }]);
  invalids.push([{ kind: "video", name: "ref.mp4", visual: Array(5).fill({ dataUrl: pixel }) }]);
  invalids.push([{ kind: "audio", name: "ref.wav", visual: [{ dataUrl: pixel }] }]);
  for (const time of [-1, Infinity, "1"]) invalids.push([{ kind: "video", name: "ref.mp4", visual: [{ dataUrl: pixel, time }] }]);
  invalids.push(Array.from({ length: 13 }, () => referenceImage()));
  invalids.push(Array.from({ length: 10 }, () => referenceImage(paddedPng(1024 * 1024))));
  for (const attachments of invalids) await assert.rejects(ai.chat(chatInput({ attachments })), (error) => error.status === 400 && /visual/.test(error.code));
  assert.equal(submissions.length, 0);
  assert.equal(uploads.length, 0);
});

test("视觉输入允许 PNG/JPEG/WebP magic，12 张上限不丢帧", async (t) => {
  let payload;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    payload = JSON.parse(options.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify(noGenerate) } }] });
  });
  const jpeg = "data:image/jpeg;base64,/9j/2Q==";
  const webp = Buffer.alloc(20);
  webp.write("RIFF", 0); webp.writeUInt32LE(12, 4); webp.write("WEBPVP8 ", 8);
  const urls = [pixel, jpeg, `data:image/webp;base64,${webp.toString("base64")}`];
  await createHomeAgent().chat(chatInput({ engine: "cloud", cloudApi: cloud, attachments: Array.from({ length: 12 }, (_, index) => referenceImage(urls[index % 3])) }));
  assert.equal(payload.messages[1].content.length, 13);
});

test("真实步骤均有开始和结束，不暴露提示内容；结构失败停止后续处理", async () => {
  const events = [];
  await fixture(noGenerate).ai.chat(chatInput(), { onEvent: (event) => events.push(event) });
  assert.deepEqual(events.filter((event) => event.step.status === "running").map((event) => event.step.id), ["validate", "prompt-rules", "local-config", "model", "validate-output"]);
  for (let i = 0; i < events.length; i += 2) {
    assert.equal(events[i].type, "step");
    assert.equal(events[i].step.status, "running");
    assert.equal(events[i + 1].step.status, "completed");
    assert.equal(events[i].step.id, events[i + 1].step.id);
    assert.equal(events[i].step.startedAt, events[i + 1].step.startedAt);
    assert.ok(Date.parse(events[i + 1].step.finishedAt) >= Date.parse(events[i].step.startedAt));
  }
  assert.equal(events.filter((event) => event.step.kind === "skill").length, 2);
  assert.doesNotMatch(JSON.stringify(events), /一只猫|system_prompt|custom_prompt/);
  const failed = [];
  await assert.rejects(fixture("模型私密草稿，非 JSON").ai.chat(chatInput(), { onEvent: (event) => failed.push(event) }), { code: "home_agent_invalid_output" });
  assert.equal(failed.at(-1).step.id, "validate-output");
  assert.equal(failed.at(-1).step.status, "failed");
  assert.doesNotMatch(JSON.stringify(failed), /私密草稿/);
});

test("上传取消立即结束当前步骤且不提交模型，不等待忽略 signal 的上传", async () => {
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const controller = new AbortController();
  const events = [];
  const ai = createHomeAgent({ localSettings: () => ({ model: "vision.gguf", mmproj: "projector.gguf", chatHandler: "Vision" }), comfy: {
    uploadImage: () => { entered(); return new Promise(() => {}); },
    submit: () => assert.fail("取消上传后不可提交模型"),
  } });
  const pending = ai.chat(chatInput({ attachments: [referenceImage()] }), { signal: controller.signal, onEvent: (event) => events.push(event) });
  await started;
  controller.abort();
  await assert.rejects(pending, { code: "cancelled" });
  assert.equal(events.at(-1).step.id, "visual-upload");
  assert.equal(events.at(-1).step.status, "cancelled");
  assert.ok(events.at(-1).step.finishedAt);
});

test("媒体计数契约拒绝静默截断，双帧计数不依赖内容", () => {
  assert.doesNotThrow(() => validateHomeVideoMedia({ mode: "frames", frameMode: "both", imageCount: 2 }));
  assert.doesNotThrow(() => validateHomeVideoMedia({ mode: "reference", imageCount: 6, videoCount: 1, audioCount: 2 }));
  for (const media of [{ mode: "bad" }, { mode: "text", audioCount: 1 }, { mode: "frames", frameMode: "both", imageCount: 1 }, { mode: "frames", frameMode: "first", imageCount: 2 }, { mode: "reference" }, { mode: "reference", imageCount: 7 }, { mode: "reference", videoCount: 2 }, { mode: "reference", audioCount: 3 }]) {
    assert.throws(() => validateHomeVideoMedia(media), (error) => error.status === 400);
  }
});
