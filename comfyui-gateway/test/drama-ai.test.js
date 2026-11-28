import test from "node:test";
import assert from "node:assert/strict";

import { createDramaAi, resolveDramaEngine } from "../src/drama-ai.js";

const cloudFixture = { baseUrl: "https://drama-fixture.invalid/v1", apiKey: "fixture-only-key", model: "fixture-model" };
const storyFixture = { title: "夜行档案", premise: "夜行", synopsis: "林夕调查夜间异象", chapters: [{ seq: 1, title: "夜访", outline: "目标/阻碍/变化/钩子" }] };

function mockCloud(t, replies) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const reply = replies[Math.min(requests.length - 1, replies.length - 1)];
    if (reply instanceof Response) return reply.clone();
    return Response.json({ choices: [{ message: { content: reply.content }, finish_reason: reply.finishReason || "stop" }] });
  });
  return requests;
}

for (const [label, content] of [
  ["忽略思考中的 JSON 示例", '<think>示例：{"chapters":[]}，不要当成答案。</think>\n' + JSON.stringify(storyFixture)],
  ["跳过前言的无效对象", '结构示意 {title, chapters}，结果如下：\n' + JSON.stringify(storyFixture)],
  ["跳过非 JSON 代码块", '```text\n先考虑结构\n```\n```json\n' + JSON.stringify(storyFixture) + '\n```'],
  ["容忍结构尾逗号且不改写字符串", '{"title":"夜行档案","synopsis":"字面量 ,} 与 ,] 保持不变","chapters":[{"seq":1,"title":"夜访","outline":"目标/阻碍/变化/钩子",},],}'],
]) {
  test(`故事设定：${label}`, async () => {
    const result = await aiWith(content).novel({ idea: "夜行" });
    assert.equal(result.title, storyFixture.title);
    assert.equal(result.chapters.length, 1);
    if (label.includes("字符串")) assert.equal(result.synopsis, "字面量 ,} 与 ,] 保持不变");
  });
}

test("本地输出：字符串形式 text 不得只读取首字符", async () => {
  const ai = createDramaAi({ comfy: {
    submit: async () => ({ promptId: "string-text" }),
    history: async () => ({ status: { completed: true }, outputs: { "4": { text: JSON.stringify(storyFixture) } } }),
  } });
  assert.equal((await ai.novel({ idea: "夜行" })).chapters.length, 1);
});

test("云端结构化输出：格式失败只修正一次，模型和故事保持不变", async (t) => {
  const requests = mockCloud(t, [{ content: "下面是故事设定，不是 JSON。" }, { content: JSON.stringify(storyFixture) }]);
  const result = await createDramaAi().novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture });
  assert.equal(result.chapters.length, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].model, requests[0].model);
  assert.equal(requests[1].messages[1].content, requests[0].messages[1].content);
  assert.notEqual(requests[1].messages[0].content, requests[0].messages[0].content);
  assert.equal(requests[1].stream, false);
});

test("云端结构化输出：两次格式失败后停止，不泄露原文", async (t) => {
  const requests = mockCloud(t, [{ content: "private-story-marker 不是 JSON" }]);
  await assert.rejects(() => createDramaAi().novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture }), (error) => {
    assert.equal(error.code, "drama_ai_bad_json");
    assert.equal(error.details.attempts, 2);
    assert.doesNotMatch(JSON.stringify(error.details), /private-story-marker/);
    return true;
  });
  assert.equal(requests.length, 2);
});

test("云端 HTTP400：保留安全请求号，不按 JSON 错误自动重发", async (t) => {
  const requests = mockCloud(t, [new Response(JSON.stringify({ error: { message: "invalid request" } }), {
    status: 400, headers: { "content-type": "application/json", "x-request-id": "req_drama_fixture_001" },
  })]);
  await assert.rejects(() => createDramaAi().novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture }), (error) => {
    assert.equal(error.code, "cloud_api_bad_request");
    assert.equal(error.details.upstreamStatus, 400);
    assert.equal(error.details.upstreamRequestId, "req_drama_fixture_001");
    return true;
  });
  assert.equal(requests.length, 1);
});

test("云端 HTTP429：等待后重试当前请求，成功返回后继续结构解析", async (t) => {
  const rateLimited = () => new Response(JSON.stringify({ error: { message: "rate limited" } }), {
    status: 429, headers: { "content-type": "application/json" },
  });
  const requests = mockCloud(t, [rateLimited(), rateLimited(), { content: JSON.stringify(storyFixture) }]);
  const events = [];
  const result = await createDramaAi({ cloud429RetryDelayMs: 0 }).novel({
    idea: "夜行", engine: "cloud", cloud: cloudFixture, onProgress: (event) => events.push(event),
  });
  assert.equal(result.chapters.length, 1);
  assert.equal(requests.length, 3);
  assert.deepEqual(events.filter((event) => event.phase === "retrying").map((event) => event.attempt), [2, 3]);
  assert.ok(requests.every((request) => request.messages[1].content === requests[0].messages[1].content));
});

test("云端连续五次 HTTP429：等待并停止当前单元，不进入结构纠错重试", async (t) => {
  const rateLimited = () => new Response(JSON.stringify({ error: { message: "rate limited" } }), {
    status: 429, headers: { "content-type": "application/json" },
  });
  const requests = mockCloud(t, [...Array.from({ length: 5 }, rateLimited), { content: JSON.stringify(storyFixture) }]);
  const events = [];
  await assert.rejects(createDramaAi({ cloud429RetryDelayMs: 0 }).novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture, onProgress: (event) => events.push(event) }), (error) => {
    assert.equal(error.code, "drama_ai_cloud_rate_limited");
    assert.equal(error.details.upstreamStatus, 429);
    assert.equal(error.details.consecutive429, 5);
    assert.equal(error.details.maxRetries, 5);
    return true;
  });
  assert.equal(requests.length, 5);
  const retries = events.filter((event) => event.phase === "retrying");
  assert.deepEqual(retries.map((event) => event.attempt), [2, 3, 4, 5]);
  assert.ok(retries.every((event) => event.maxAttempts === 5));
  assert.equal(events.some((event) => event.phase === "parsing"), false);
  assert.ok(requests.every((request) => JSON.stringify(request) === JSON.stringify(requests[0])));
});

test("云端 HTTP429：前四次限流，第五次成功仍正常交付", async (t) => {
  const rateLimited = () => new Response(JSON.stringify({ error: { message: "rate limited" } }), {
    status: 429, headers: { "content-type": "application/json" },
  });
  const requests = mockCloud(t, [...Array.from({ length: 4 }, rateLimited), { content: JSON.stringify(storyFixture) }]);
  const events = [];
  const result = await createDramaAi({ cloud429RetryDelayMs: 0 }).novel({
    idea: "夜行", engine: "cloud", cloud: cloudFixture, onProgress: (event) => events.push(event),
  });
  assert.equal(result.title, storyFixture.title);
  assert.equal(requests.length, 5);
  assert.deepEqual(events.filter((event) => event.phase === "retrying").map((event) => event.attempt), [2, 3, 4, 5]);
});

for (const limit of [1, 2, 10]) {
  test(`云端 HTTP429：自定义连续限流上限 ${limit} 不多发请求`, async (t) => {
    const requests = mockCloud(t, [new Response(JSON.stringify({ error: { message: "rate limited" } }), {
      status: 429, headers: { "content-type": "application/json" },
    })]);
    const events = [];
    await assert.rejects(createDramaAi({ cloud429RetryDelayMs: 0, cloud429MaxRetries: limit }).novel({
      idea: "夜行", engine: "cloud", cloud: cloudFixture, onProgress: (event) => events.push(event),
    }), (error) => {
      assert.equal(error.code, "drama_ai_cloud_rate_limited");
      assert.equal(error.details.consecutive429, limit);
      assert.equal(error.details.maxRetries, limit);
      return true;
    });
    assert.equal(requests.length, limit);
    assert.deepEqual(events.filter((event) => event.phase === "retrying").map((event) => event.attempt), Array.from({ length: limit - 1 }, (_, index) => index + 2));
  });
}

test("云端 HTTP429 等待期间取消：不得发出下一次请求", async (t) => {
  const rateLimited = new Response(JSON.stringify({ error: { message: "rate limited" } }), {
    status: 429, headers: { "content-type": "application/json" },
  });
  const requests = mockCloud(t, [rateLimited]);
  const controller = new AbortController();
  await assert.rejects(createDramaAi({ cloud429RetryDelayMs: 5000 }).novel({
    idea: "夜行", engine: "cloud", cloud: cloudFixture, signal: controller.signal,
    onProgress: (event) => { if (event.phase === "retrying") controller.abort(); },
  }), { code: "cancelled" });
  assert.equal(requests.length, 1);
});

test("云端空正文：明确报空输出而不是 bad_json，不自动重发", async (t) => {
  const requests = mockCloud(t, [{ content: "" }]);
  await assert.rejects(() => createDramaAi().novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture }), (error) => error.code === "drama_ai_cloud_empty");
  assert.equal(requests.length, 1);
});

test("云端截断：只有思考且正文空时明确报截断，不误报格式", async (t) => {
  mockCloud(t, [{ content: "", finishReason: "length" }]);
  await assert.rejects(() => createDramaAi().novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture }), (error) => error.code === "drama_ai_truncated");
});

test("云端半截 JSON：无完整记录时重试一次，仍截断则保留 finishReason", async (t) => {
  const requests = mockCloud(t, [{ content: '{"title":"半截', finishReason: "length" }]);
  await assert.rejects(() => createDramaAi().novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture }), (error) => {
    assert.equal(error.code, "drama_ai_truncated");
    assert.equal(error.details.finishReason, "length");
    assert.equal(error.details.attempts, 2);
    return true;
  });
  assert.equal(requests.length, 2);
});

test("结构化重试：取消后不得提交第二次请求", async (t) => {
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    controller.abort();
    return Response.json({ choices: [{ message: { content: "非 JSON" }, finish_reason: "stop" }] });
  });
  await assert.rejects(() => createDramaAi().novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture, signal: controller.signal }), (error) => error.code === "cancelled");
  assert.equal(calls, 1);
});

test("云端错误响应：HTTP200 HTML 不进入结构化重试", async (t) => {
  const requests = mockCloud(t, [new Response("<!DOCTYPE html><title>upstream site</title>", {
    headers: { "content-type": "text/html" },
  })]);
  await assert.rejects(() => createDramaAi().novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture }), (error) => {
    assert.equal(error.code, "cloud_api_invalid_response");
    assert.equal(error.details.responseKind, "text/html");
    return true;
  });
  assert.equal(requests.length, 1);
});

test("结构化解析：不提取无关 JSON，也不改写字符串中的思考标签", async () => {
  const story = { ...storyFixture, synopsis: "屏幕上写着 <think>保留剧情</think>" };
  const ai = aiWith('{"analysis":"前言"}\n' + JSON.stringify(story));
  const result = await ai.novel({ idea: "夜行" });
  assert.equal(result.synopsis, story.synopsis);
});

test("素材：只有场景的有效输出仍可用", async () => {
  const result = await aiWith('{"scenes":[{"name":"雨巷","prompt":"空巷"}]}').assets({ idea: "雨巷" });
  assert.equal(result.scenes.length, 1);
  assert.equal(result.characters.length, 0);
});

test("素材：提示词里的 JSON 样例必须闭合", async () => {
  let system;
  const ai = createDramaAi({ comfy: {
    submit: async (workflow) => { system = workflow["3"].inputs.system_prompt; return { promptId: "fixture" }; },
    history: async () => ({ status: { completed: true }, outputs: { "4": { text: ['{"characters":[],"scenes":[],"props":[]}'] } } }),
  } });
  await ai.assets({ idea: "雨巷", music: false });
  const sample = system.split("JSON 结构：")[1].split("\n规则：")[0];
  assert.ok(JSON.parse(sample).props);
});

// 用假 LLM 顶掉本地推理：只验证「提示词组装 + 输出解析 + 字段收敛」，
// 真实推理需要 ComfyUI 和 GGUF 模型，不放进单元测试。
function aiWith(replyText) {
  return createDramaAi({
    comfy: {
      submit: async () => ({ promptId: "p1" }),
      history: async () => ({ status: { completed: true }, outputs: { "4": { text: [replyText] } } }),
      cancel: async () => {},
    },
  });
}

test("故事设定：能从带代码块的回复里抠出章节骨架", async () => {
  const ai = aiWith(
    '好的：\n```json\n{"title":"雾港列车","premise":"末班车乘客消失","synopsis":"售票员找名册",' +
      '"chapters":[{"seq":1,"title":"末班","outline":"目标/阻碍/变化/钩子"},{"seq":2,"title":"名册","outline":"翻出旧册"}]}\n```',
  );
  const data = await ai.novel({ idea: "末班列车穿过浓雾" });
  assert.equal(data.title, "雾港列车");
  assert.equal(data.synopsis, "售票员找名册");
  assert.equal(data.chapters.length, 2);
  assert.equal(data.chapters[0].id, "ch-1");
  assert.equal(data.chapters[0].status, "outlined");
});

test("故事设定：被截断的 JSON 也能抢救出前面完整的章节", async () => {
  const ai = aiWith(
    '{"title":"雾港","synopsis":"梗概","chapters":[{"seq":1,"title":"末班","outline":"纲一"},{"seq":2,"title":"名册","outline":"纲二"},{"seq":3,"tit',
  );
  const data = await ai.novel({ idea: "雾港" });
  assert.equal(data.title, "雾港");
  assert.equal(data.chapters.length, 2);
});

test("故事设定：完全没有 JSON 时报可读错误，不返回半成品", async () => {
  const ai = aiWith("我先讲个故事：从前有座山。");
  await assert.rejects(() => ai.novel({ idea: "山" }), /结构化内容/);
});

test("分镜：镜头挂到指定章节，并按最长秒数裁剪时长", async () => {
  const ai = aiWith(
    JSON.stringify({
      characters: [{ id: "char-1", name: "林玫", role: "主角", appearance: "短发", prompt: "短发风衣女性" }],
      scenes: [{ id: "scene-1", name: "巷口", description: "雨夜", prompt: "雨夜霓虹巷口" }],
      props: [{ id: "prop-1", name: "名册", description: "旧册", prompt: "泛黄名册" }],
      shots: [
        { title: "巷口", duration: 30, positive: "雨夜巷口，霓虹反射积水", videoMode: "图生视频", refs: { characters: ["char-1"], scene: "scene-1", props: [] } },
        { title: "回身", duration: 4, positive: "主角回头特写", refs: { characters: [], scene: "", props: [] } },
        { title: "空镜", duration: 3 },
      ],
    }),
  );
  const board = await ai.storyboard({ chapter: { id: "ch-2", seq: 2, title: "名册", content: "雨声砸在铁皮上" }, maxShotSeconds: 8 });
  assert.equal(board.shots.length, 2, "没有 positive 的镜头要被丢掉");
  assert.equal(board.shots[0].chapterId, "ch-2");
  assert.equal(board.shots[0].duration, 8, "超过上限的时长压到 maxShotSeconds");
  assert.deepEqual(board.shots[0].refs.characters, ["char-1"]);
  assert.equal(board.shots[1].seq, 2);
  assert.equal(board.characters[0].name, "林玫");
  assert.equal(board.characters[0].kind, "characters");
});

test("分镜：章节没内容时直接拒绝，不去问模型", async () => {
  const ai = aiWith("{}");
  await assert.rejects(() => ai.storyboard({ chapter: { id: "ch-1", seq: 1, title: "空章" } }), /还没有内容/);
});

test("分镜：模型一个镜头都没给时抛错，不返回空分镜", async () => {
  const ai = aiWith('{"shots":[]}');
  await assert.rejects(() => ai.storyboard({ chapter: { id: "ch-1", seq: 1, title: "章", content: "正文" } }), /没有返回可用镜头/);
});

test("素材：只抽素材，不产出分镜", async () => {
  const ai = aiWith('{"characters":[{"id":"char-1","name":"售票员","prompt":"蓝制服"}],"scenes":[{"id":"scene-1","name":"车厢","prompt":"空车厢"}],"props":[]}');
  const data = await ai.assets({ idea: "雾港列车" });
  assert.equal(data.characters.length, 1);
  assert.equal(data.scenes[0].name, "车厢");
  assert.equal(data.props.length, 0);
  assert.equal("shots" in data, false);
});

test("素材：开启背景音乐时会解析出 musics，并收敛成音乐素材", async () => {
  const ai = aiWith(
    JSON.stringify({
      characters: [{ id: "char-1", name: "售票员", prompt: "蓝制服" }],
      scenes: [{ id: "scene-1", name: "车厢", prompt: "绿皮车厢" }],
      props: [],
      musics: [{ name: "雾港主题", description: "全片复用", prompt: "低音提琴 + 稀疏钢琴，压抑" }],
    }),
  );
  const data = await ai.assets({ idea: "雾港列车", music: true });
  assert.equal(data.musics.length, 1);
  assert.equal(data.musics[0].kind, "musics");
  assert.equal(data.musics[0].name, "雾港主题");
});

test("素材：关掉背景音乐时不产出 musics 字段", async () => {
  const ai = aiWith(
    JSON.stringify({
      characters: [{ id: "char-1", name: "售票员", prompt: "蓝制服" }],
      scenes: [],
      props: [],
      musics: [{ name: "不该出现", prompt: "低音提琴" }],
    }),
  );
  const data = await ai.assets({ idea: "雾港列车", music: false });
  assert.equal("musics" in data, false);
});

/**
 * 引擎优先级：请求体显式值 > 项目设置 > 本地。
 *
 * 关键在于「显式 local 也必须生效」——只认 cloud 的话，项目设置存了 cloud 时
 * 用户在 Agent 面板切回本地会被悄悄顶成云端，选择器等于失灵。
 */
test("引擎解析：显式 local 覆盖项目设置里的 cloud", () => {
  assert.equal(resolveDramaEngine("local", "cloud"), "local");
  assert.equal(resolveDramaEngine("cloud", "local"), "cloud");
  assert.equal(resolveDramaEngine("LOCAL", "cloud"), "local");
});

test("引擎解析：不传或非法时回落到项目设置", () => {
  assert.equal(resolveDramaEngine(undefined, "cloud"), "cloud");
  assert.equal(resolveDramaEngine("", "local"), "local");
  assert.equal(resolveDramaEngine("weird", "cloud"), "cloud");
  assert.equal(resolveDramaEngine(undefined, undefined), "local");
});

test("分镜：规范字段随镜头收敛，语速由本地重算", async () => {
  const ai = aiWith(
    JSON.stringify({
      characters: [{ id: "char-1", name: "岚汐", prompt: "黑色西装" }],
      scenes: [],
      props: [],
      shots: [
        {
          id: "shot-1",
          title: "质问",
          duration: 8,
          start: 0,
          dialogue: "赵磊——你凭什么坐在这里。",
          pauseSeconds: 0.8,
          speakerId: "S1",
          speakingCharacterId: "char-1",
          positionLock: "坐在办公桌后",
          positive: "女社长坐在桌后冷冷看着对面",
          refs: { characters: ["char-1"], scene: "", props: [] },
        },
      ],
    }),
  );
  const board = await ai.storyboard({ chapter: { id: "ch-1", seq: 1, title: "质问", content: "岚汐开口" } });
  const shot = board.shots[0];
  assert.equal(shot.start, 0);
  assert.equal(shot.speakerId, "S1");
  assert.equal(shot.positionLock, "坐在办公桌后");
  assert.equal(shot.pauseSeconds, 0.8);
  assert.ok(shot.pace > 0, "语速应被本地重算，不采信模型给的错数值");
});

test("锁定表：只保留素材库里真实存在的 id，参考图编号连续", async () => {
  const ai = aiWith(
    JSON.stringify({
      pictureOrder: [
        { index: 1, name: "岚汐", kind: "characters", assetId: "char-1" },
        { index: 2, name: "幽灵", kind: "characters", assetId: "char-999" },
        { index: 3, name: "办公室", kind: "scenes", assetId: "scene-1" },
      ],
      characters: [
        { assetId: "char-1", name: "岚汐", outfitLock: "黑色西装", hairLock: "长直发", voiceLock: "低沉女声", positionLock: "坐桌后", position: "错的字段" },
        { assetId: "char-999", name: "幽灵", outfitLock: "不存在" },
      ],
      scenes: [{ assetId: "scene-1", name: "办公室", layoutLock: "桌子在画面中央" }],
      props: [],
    }),
  );
  const locks = await ai.locks({
    assets: { characters: [{ id: "char-1", name: "岚汐" }], scenes: [{ id: "scene-1", name: "办公室" }], props: [] },
  });
  assert.equal(locks.characters.length, 1);
  assert.equal(locks.characters[0].speakerId, "S1");
  assert.equal(locks.pictureOrder.length, 2);
  assert.deepEqual(locks.pictureOrder.map((item) => item.index), [1, 3]);
});

test("H3 编译：六段式按 shotId 回贴，缺字段的镜头留给下一轮", async () => {
  const good = {
    subject_definitions: "subjects",
    summary: "summary",
    retention_analysis: "retention",
    detailed_description: "detail",
    overall_soundscape: "sound",
    non_diegetic_music: "N/A",
  };
  const ai = aiWith(
    JSON.stringify({
      prompts: [
        { shotId: "shot-1", ...good },
        { shotId: "shot-2", subject_definitions: "只有一段" },
      ],
    }),
  );
  const shots = [
    { id: "shot-1", positive: "岚汐坐在桌后" },
    { id: "shot-2", positive: "赵磊走进办公室" },
  ];
  const result = await ai.h3({ shots, locks: { pictureOrder: [] }, batchSize: 2 });
  assert.equal(result.results.length, 2);
  assert.ok(result.results[0].h3Prompt);
  assert.equal(result.results[1].h3Prompt, null);
  assert.deepEqual(result.missing, ["shot-2"]);
});

const h3PlanAssets = {
  characters: [{ id: "char-1", name: "岚汐", description: "长直发，黑色西装", prompt: "黑色西装女子坐在桌后", voice: "低沉女声", url: "private-url", storageKey: "private-storage", locks: "private-locks" }],
  scenes: [{ id: "scene-1", name: "办公室", description: "桌子在中央", prompt: "日光照进办公室" }],
  props: [{ id: "prop-1", name: "笔记本", prompt: "合起的蓝色笔记本" }],
  musics: [{ id: "music-1", prompt: "private-music" }],
};
const h3PlanChapter = { id: "ch-7", seq: 7, title: "等候", outline: "岚汐在办公室等候", content: "岚汐说：请坐。" };
const h3PlanShot = {
  id: "model-id-must-not-leak", title: "请坐", duration: 8, start: 90,
  shotType: "中景", cameraAngle: "平视", storyBeat: "邀请入座", actionProgression: "抬头示意",
  dialogue: "请坐。", speakerId: "S1", speakingCharacterId: "char-1", pauseSeconds: 0, actionSeconds: 1,
  positionLock: "坐在桌后", positive: "长直发黑色西装女子坐在办公室桌后，笔记本放在桌上", negative: "水印",
  continuity: { openingState: "岚汐坐在桌后，蓝色笔记本合起，右侧日光照亮长直发与黑西装", closingState: "岚汐已抬头示意，仍坐在桌后，笔记本合起，右侧日光不变", screenDirection: "岚汐位于画面左侧望向右侧来客，镜头在桌子轴线同侧" },
  refs: { characters: ["char-1"], scene: "scene-1", props: ["prop-1"] },
  h3Prompt: {
    subject_definitions: "<Picture 1> is the entire opening frame of the office. <Subject 1> is the seated woman in a black suit with long straight hair.",
    summary: "[keyframe completion] An eight-second invitation from <Subject 1>, starting from <Picture 1>.",
    retention_analysis: "<Picture 1> ([Shot 1] first frame): fully_preserved - retain office layout, clothing and hair.",
    detailed_description: "Cinematic animation. [Shot 1] Start from <Picture 1>. A slow, small forward dolly holds <Subject 1> (S1), who says in a low female voice, <d>[Chinese]请坐。</d> She stays seated until 8 seconds; no cut to the listener.",
    overall_soundscape: "Quiet office ambience and faint fabric rustling.",
    non_diegetic_music: "N/A",
  },
};

for (const engine of ["local", "cloud"]) {
  test(`H3 规划：${engine} 正常只请求一次，短规范、素材白名单与完整输出`, async (t) => {
    const events = [];
    let requests;
    let ai;
    const reply = JSON.stringify({ shots: [h3PlanShot] });
    if (engine === "cloud") {
      requests = mockCloud(t, [{ content: reply }]);
      ai = createDramaAi();
    } else {
      requests = [];
      ai = createDramaAi({ comfy: {
        submit: async (workflow, { signal }) => {
          assert.ok(signal instanceof AbortSignal);
          requests.push({ messages: [{ content: workflow["3"].inputs.system_prompt }, { content: workflow["3"].inputs.custom_prompt }] });
          return { promptId: "h3-plan" };
        },
        history: async () => completedEntry(reply),
      } });
    }
    const result = await ai.h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets, engine, cloud: cloudFixture, style: "水彩动画", onProgress: (event) => events.push(event) });
    assert.equal(requests.length, 1);
    const [system, input] = requests[0].messages.map((message) => message.content);
    assert.match(system, /本次任务类型：h3plan/);
    assert.ok(system.length >= 1500 && system.length <= 4000, `系统提示词长度 ${system.length}`);
    for (const rule of [/人物三处锁定/, /subject_definitions.*脸.*服装.*发型.*音色.*summary.*detailed_description/, /台词说完前镜头不切/, /听者 lips remain completely closed/, /180度轴线/, /光源方向/, /前4秒内进入/, /正常对话不超过4\.5/, /绝不超过6/, /禁止5字\/秒及以上再叠加气口/, /openingState.*closingState.*screenDirection/]) assert.match(system, rule);
    assert.doesNotMatch(system, /《短剧 H3|交付检查清单|本次任务类型：(locks|storyboard|h3)。/);
    assert.match(system, /预算不足必须多分镜/);
    assert.match(system, /只能引用输入对应类别的真实 ID/);
    assert.match(system, /整张首帧 <Picture 1>/);
    assert.match(system, /主体必须用英文/);
    assert.match(input, /水彩动画/);
    assert.match(input, /低沉女声/);
    assert.match(input, /岚汐说：请坐。/);
    assert.doesNotMatch(input, /private-|storageKey|"locks"|"musics"/);
    const compact = JSON.parse(input.split("现有素材（JSON）：\n")[1].split("\n\n")[0]);
    assert.deepEqual(Object.keys(compact.characters[0]), ["id", "name", "description", "prompt", "voice"]);
    assert.deepEqual(result.shots[0].refs, h3PlanShot.refs);
    assert.deepEqual(result.shots[0].h3Prompt, h3PlanShot.h3Prompt);
    assert.equal(result.shots[0].id, "shot-1");
    assert.equal(result.shots[0].chapterId, "ch-7");
    assert.equal(result.shots[0].start, 0);
    assert.equal(result.shots[0].dialogue, "请坐。");
    assert.equal(result.shots[0].positionLock, h3PlanShot.positionLock);
    assert.equal(result.shots[0].imageStorageKey, "");
    assert.equal(result.shots[0].status, "idle");
    assert.equal(events[0].phase, engine === "cloud" ? "cloud_request" : "submitting");
    assert.equal(events.at(-1).phase, "parsing");
  });
}

for (const [label, change] of [
  ["缺少 H3", { h3Prompt: undefined }],
  ["H3 缺字段", { h3Prompt: { ...h3PlanShot.h3Prompt, summary: "" } }],
  ["H3 字段不是字符串", { h3Prompt: { ...h3PlanShot.h3Prompt, summary: {} } }],
  ["缺首帧提示词", { positive: "" }],
  ["未知角色", { refs: { ...h3PlanShot.refs, characters: ["char-999"] } }],
  ["未知场景", { refs: { ...h3PlanShot.refs, scene: "scene-999" } }],
  ["未知道具", { refs: { ...h3PlanShot.refs, props: ["prop-999"] } }],
  ["引用类别错误", { refs: { ...h3PlanShot.refs, props: ["char-1"] } }],
  ["引用格式错误", { refs: { ...h3PlanShot.refs, characters: "char-1" } }],
  ["说话人未入镜", { refs: { ...h3PlanShot.refs, characters: [] } }],
  ["说话人不存在", { speakingCharacterId: "char-999" }],
  ["引用第二张素材图", { h3Prompt: { ...h3PlanShot.h3Prompt, summary: "Start from <Picture 2>." } }],
  ["引用不存在的音频", { h3Prompt: { ...h3PlanShot.h3Prompt, overall_soundscape: "Copy <Audio 1>." } }],
  ["H3 缩写对白", { dialogue: "请坐。我们慢慢谈。" }],
]) {
  test(`H3 规划：${label}整批拒绝，不保留第一镜或二次编译`, async (t) => {
    const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [h3PlanShot, { ...h3PlanShot, ...change }] }) }]);
    await assert.rejects(createDramaAi().h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture }), { code: "drama_ai_bad_h3_plan" });
    assert.equal(requests.length, 1);
  });
}

const sceneOnlyShot = {
  positive: "安静的办公室", duration: 4, refs: { characters: [], scene: "scene-1", props: [] },
  continuity: { openingState: "办公室空无一人，右侧窗户透入日光，桌面笔记本合起", closingState: "办公室仍空无一人，桌椅、合起笔记本与右侧日光不变", screenDirection: "机位保持桌子轴线南侧，窗户始终在画面右侧" },
  h3Prompt: { ...h3PlanShot.h3Prompt, summary: "[keyframe completion] Hold the empty office from <Picture 1>.", subject_definitions: "<Picture 1> is the complete first frame of the empty office.", detailed_description: "Cinematic animation. [Shot 1] Hold the empty office from <Picture 1> for four seconds.", non_diegetic_music: "A piano score." },
};

test("H3 规划：支持仅场景和章纲，关闭 BGM 强制 N/A，保留环境音", async () => {
  const result = await aiWith(JSON.stringify({ shots: [sceneOnlyShot] })).h3Plan({
    chapter: { id: "ch-empty-office", outline: "办公室空镜" }, assets: { scenes: h3PlanAssets.scenes },
  });
  assert.equal(result.shots[0].chapterId, "ch-empty-office");
  assert.deepEqual(result.shots[0].refs.characters, []);
  assert.equal(result.shots[0].h3Prompt.non_diegetic_music, "N/A");
  assert.equal(result.shots[0].h3Prompt.overall_soundscape, sceneOnlyShot.h3Prompt.overall_soundscape);
  const music = await aiWith(JSON.stringify({ shots: [sceneOnlyShot] })).h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets, musicEnabled: true });
  assert.equal(music.shots[0].h3Prompt.non_diegetic_music, "A piano score.");
});

for (const [limit, duration, expected] of [[1, 1, 4], [60, 60, 15], [8, 30, 8], [6, 1, 4]]) {
  test(`H3 规划：上限 ${limit}、输出 ${duration} 收敛为 ${expected} 秒`, async () => {
    const result = await aiWith(JSON.stringify({ shots: [{ ...sceneOnlyShot, duration }] })).h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets, maxShotSeconds: limit });
    assert.equal(result.shots[0].duration, expected);
  });
}

test("H3 规划：对白预算不足明确要求多分镜，不静默缩写", async () => {
  const dialogue = "这些对白必须原样保留，不能为了塞进四秒钟而缩写或者自动截断。";
  const shot = { ...h3PlanShot, duration: 4, dialogue, h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: `<Subject 1> (S1) says, <d>[Chinese]${dialogue}</d>` } };
  await assert.rejects(aiWith(JSON.stringify({ shots: [shot] })).h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets, maxShotSeconds: 4 }), (error) => {
    assert.equal(error.code, "drama_ai_bad_h3_plan");
    assert.match(error.message, /预算不足.*增加分镜.*不能缩写/);
    return true;
  });
});

test("H3 规划：目标数量不是截断点，保留额外分镜和长对白原文", async () => {
  const dialogue = "请坐" + "。".repeat(1000);
  const shot = { ...h3PlanShot, dialogue, h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: `<Subject 1> (S1) says, <d>[Chinese]${dialogue}</d>` } };
  const result = await aiWith(JSON.stringify({ shots: [shot, h3PlanShot] })).h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets, targetShotCount: 1 });
  assert.equal(result.shots.length, 2);
  assert.deepEqual(result.shots.map((item) => item.id), ["shot-1", "shot-2"]);
  assert.equal(result.shots[1].start, 8);
  assert.equal(result.shots[0].dialogue, dialogue);
});

test("H3 规划：空输出明确拒绝，素材或章节为空不请求模型", async () => {
  await assert.rejects(aiWith('{"shots":[]}').h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets }), { code: "drama_ai_empty_h3_plan" });
  const ai = createDramaAi({ comfy: { submit: async () => assert.fail("输入无效不得请求模型") } });
  await assert.rejects(ai.h3Plan({ chapter: h3PlanChapter }), { code: "drama_assets_required" });
  await assert.rejects(ai.h3Plan({ chapter: {}, assets: h3PlanAssets }), { code: "drama_chapter_empty" });
});

test("H3 规划：只复用一次 JSON 格式重试，重试不引入长规范", async (t) => {
  const requests = mockCloud(t, [{ content: "不是 JSON" }, { content: JSON.stringify({ shots: [h3PlanShot] }) }]);
  const result = await createDramaAi().h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture });
  assert.equal(requests.length, 2);
  assert.equal(result.shots.length, 1);
  assert.match(requests[1].messages[0].content, /上一次没有返回/);
  assert.doesNotMatch(requests[1].messages[0].content, /《短剧 H3/);
});

test("H3 规划：截断整章不落库，避免草案被当成完整章节跳过", async () => {
  const complete = JSON.stringify({ shots: [h3PlanShot] });
  const partial = complete.slice(0, -2) + ',{"title":"下一镜';
  await assert.rejects(aiWith(partial).h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets }), { code: "drama_ai_truncated" });
  const incomplete = '{"shots":[{"positive":"办公室","refs":{"scene":"scene-1"},"h3Prompt":{"summary":"半成品"';
  await assert.rejects(aiWith(incomplete).h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets }), { code: "drama_ai_truncated" });
});

for (const engine of ["local", "cloud"]) {
  test(`H3 规划：${engine} 取消与进度透传，取消后不解析或重试`, async (t) => {
    const controller = new AbortController();
    const events = [];
    let requests = 0;
    let upstreamSignal;
    const ai = engine === "local" ? createDramaAi({ comfy: {
      submit: async (_workflow, { signal }) => { upstreamSignal = signal; requests += 1; controller.abort(); return { promptId: "cancel-plan" }; },
      history: async () => assert.fail("取消后不得查询"),
    } }) : createDramaAi();
    if (engine === "cloud") t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
      upstreamSignal = signal;
      requests += 1;
      controller.abort();
      return Response.json({ choices: [{ message: { content: "非 JSON" }, finish_reason: "stop" }] });
    });
    await assert.rejects(ai.h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets, engine, cloud: cloudFixture, signal: controller.signal, onProgress: (event) => events.push(event) }), { code: "cancelled" });
    assert.equal(requests, 1);
    assert.equal(upstreamSignal.aborted, true);
    assert.ok(events.length > 0);
    assert.ok(!phases(events).some((phase) => ["parsing", "retrying", "received"].includes(phase)));
    await assert.rejects(ai.h3Plan({ chapter: h3PlanChapter, assets: h3PlanAssets, engine, cloud: cloudFixture, signal: controller.signal }), { code: "cancelled" });
    assert.equal(requests, 1);
  });
}

function completedEntry(content = JSON.stringify(storyFixture)) {
  return { status: { completed: true }, outputs: { "4": { text: [content] } } };
}

function phases(events) {
  return events.map((event) => event.phase);
}

test("本地进度：提交、真实排队、加载、推理、读取、接收、解析，阶段不重复且不泄露内容", async () => {
  const events = [];
  let calls = 0;
  let queueCalls = 0;
  let progress = null;
  const ai = createDramaAi({
    localPollMs: 1,
    previewHub: { getProgress: (promptId) => { assert.equal(promptId, "progress-prompt"); return progress; } },
    comfy: {
      submit: async () => {
        assert.deepEqual(phases(events), ["submitting"]);
        return { promptId: "progress-prompt" };
      },
      queue: async ({ signal, timeout }) => {
        queueCalls += 1;
        assert.ok(signal instanceof AbortSignal);
        assert.ok(timeout <= 5000);
        return { queue_running: [[0, "other-running"]], queue_pending: [[50, "other-waiting"], [80, "progress-prompt", { raw: "private-queue-prompt" }]] };
      },
      history: async (promptId, { signal, timeout }) => {
        assert.equal(promptId, "progress-prompt");
        assert.ok(signal instanceof AbortSignal);
        assert.ok(timeout > 0 && timeout <= 5000);
        calls += 1;
        if (calls >= 2) progress = { promptId, state: "running", nodeId: calls === 2 ? "1" : calls <= 4 ? "3" : "4" };
        return calls === 6 ? completedEntry() : null;
      },
    },
  });
  const result = await ai.novel({ idea: "private-story-idea", onProgress: (event) => events.push(event) });
  assert.equal(result.title, storyFixture.title);
  assert.deepEqual(phases(events), ["submitting", "submitted", "queued", "loading_model", "inferencing", "reading_output", "received", "parsing"]);
  assert.equal(events.find((event) => event.phase === "queued").queuePosition, 2);
  assert.equal(events.find((event) => event.phase === "loading_model").nodeId, "1");
  assert.equal(queueCalls, 1, "队列查询不得跟随毫秒级历史轮询");
  assert.doesNotMatch(JSON.stringify(events), /private-|夜行档案|percent|tokensPerSecond|system_prompt/);
  assert.ok(events.every((event) => typeof event.message === "string"));
});

test("本地进度：无 WebSocket 和队列能力时明确等待、未知阶段，不伪造模型进度", async () => {
  const events = [];
  let calls = 0;
  const ai = createDramaAi({ localPollMs: 1, comfy: {
    submit: async () => ({ promptId: "waiting-prompt" }),
    history: async () => ++calls === 4 ? completedEntry() : null,
  } });
  await ai.novel({ idea: "夜行", onProgress: (event) => events.push(event) });
  assert.deepEqual(phases(events), ["submitting", "submitted", "waiting", "received", "parsing"]);
  assert.match(events[2].message, /已提交.*阶段未知/);
});

test("本地进度：队列故障和预览故障降级，不影响生成", async () => {
  const events = [];
  const ai = createDramaAi({ previewHub: { getProgress() { throw new Error("无 WS"); } }, comfy: {
    submit: async () => ({ promptId: "waiting-prompt" }),
    queue: async () => { throw new Error("queue unavailable"); },
    history: async () => completedEntry(),
  } });
  await ai.novel({ idea: "夜行", onProgress: (event) => events.push(event) });
  assert.deepEqual(phases(events), ["submitting", "submitted", "waiting", "received", "parsing"]);
});

test("本地进度：队列每两秒查询，匹配项下标一，不混入其他任务节点", async (t) => {
  let now = 100000;
  t.mock.method(Date, "now", () => now);
  const queueTimes = [];
  const events = [];
  let histories = 0;
  const ai = createDramaAi({ localPollMs: 1,
    previewHub: { getProgress: () => ({ promptId: "other-prompt", nodeId: "3", state: "running" }) },
    comfy: {
      submit: async () => ({ promptId: "own-prompt" }),
      queue: async () => {
        queueTimes.push(now);
        return queueTimes.length === 1
          ? { queue_pending: [[0, "other-prompt"], [999, "own-prompt"]], queue_running: [["own-prompt", "not-ours"]] }
          : { queue_pending: [], queue_running: [[999, "own-prompt"]] };
      },
      history: async () => {
        now += 1000;
        return ++histories === 5 ? completedEntry() : null;
      },
    },
  });
  await ai.novel({ idea: "夜行", onProgress: (event) => events.push(event) });
  assert.deepEqual(queueTimes, [100000, 102000, 104000]);
  assert.deepEqual(phases(events), ["submitting", "submitted", "queued", "running", "received", "parsing"]);
  assert.equal(events[2].queuePosition, 2);
});

test("本地状态请求：使用 request 传入 signal 和五秒内超时，不二次读取 history", async () => {
  const ai = createDramaAi({ comfy: {
    submit: async () => ({ promptId: "p/with space" }),
    history: async () => assert.fail("支持 request 时应显式约束请求超时"),
    request: async (pathname, options) => {
      assert.equal(pathname, "/history/p%2Fwith%20space");
      assert.ok(options.signal instanceof AbortSignal);
      assert.ok(options.timeout > 0 && options.timeout <= 5000);
      return { "p/with space": completedEntry() };
    },
  } });
  assert.equal((await ai.novel({ idea: "夜行" })).title, storyFixture.title);
});

test("进度回调：同步抛错或异步拒绝不影响结果", async () => {
  let calls = 0;
  const result = await aiWith(JSON.stringify(storyFixture)).novel({ idea: "夜行", onProgress: () => {
    if (++calls % 2) throw new Error("通知失败");
    return Promise.reject(new Error("异步通知失败"));
  } });
  assert.equal(result.title, storyFixture.title);
  assert.ok(calls >= 4);
});

test("本地格式重试：每次先接收再解析，仅重试一次且事件不带原始输出", async () => {
  const events = [];
  let submits = 0;
  const ai = createDramaAi({ comfy: {
    submit: async () => ({ promptId: `retry-${++submits}` }),
    history: async () => completedEntry(submits === 1 ? "private-invalid-output" : JSON.stringify(storyFixture)),
  } });
  await ai.novel({ idea: "夜行", onProgress: (event) => events.push(event) });
  assert.deepEqual(phases(events), ["submitting", "submitted", "waiting", "received", "parsing", "retrying", "submitting", "submitted", "waiting", "received", "parsing"]);
  assert.equal(events[5].attempt, 2);
  assert.deepEqual(events.filter((event) => event.phase === "parsing").map((event) => event.attempt), [1, 2]);
  assert.doesNotMatch(JSON.stringify(events), /private-invalid-output/);
});

test("本地取消：提交前已取消不创建任务，也不发送进度", async () => {
  const controller = new AbortController();
  controller.abort();
  const events = [];
  const ai = createDramaAi({ comfy: { submit: async () => assert.fail("取消后不得提交") } });
  await assert.rejects(ai.novel({ idea: "夜行", signal: controller.signal, onProgress: (event) => events.push(event) }), { code: "cancelled" });
  assert.deepEqual(events, []);
});

test("本地取消：submitting 回调取消时不发起提交", async () => {
  const controller = new AbortController();
  const ai = createDramaAi({ comfy: { submit: async () => assert.fail("取消后不得提交") } });
  await assert.rejects(ai.novel({ idea: "夜行", signal: controller.signal, onProgress: () => controller.abort() }), { code: "cancelled" });
});

test("本地取消：历史请求忽略 signal 仍快速结束，取消失败无未处理拒绝", { timeout: 1000 }, async () => {
  const controller = new AbortController();
  const events = [];
  const cancelled = [];
  let requestSignal;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const ai = createDramaAi({ comfy: {
    submit: async () => ({ promptId: "cancel-me" }),
    request: (url, { signal, body }) => {
      if (url === "/queue") { cancelled.push(JSON.parse(body).delete[0]); return Promise.reject(new Error("取消请求失败")); }
      requestSignal = signal;
      started();
      return new Promise(() => {});
    },
    cancel: () => assert.fail("不得使用可能全局打断的旧取消接口"),
    interrupt: () => assert.fail("不得使用全局打断"),
  } });
  const pending = ai.novel({ idea: "夜行", signal: controller.signal, onProgress: (event) => events.push(event) });
  const rejected = assert.rejects(pending, { code: "cancelled" });
  await ready;
  controller.abort();
  await rejected;
  assert.equal(requestSignal.aborted, true);
  assert.deepEqual(cancelled, ["cancel-me"]);
  assert.ok(!phases(events).includes("received"));
});

test("本地取消：不等待挂起的取消请求，不退回 interrupt", { timeout: 1000 }, async () => {
  const controller = new AbortController();
  let cancels = 0;
  const ai = createDramaAi({ comfy: {
    submit: async () => ({ promptId: "cancel-me" }),
    request: async (url) => {
      if (url === "/queue") { cancels += 1; return new Promise(() => {}); }
      controller.abort(); return {};
    },
    cancel: () => assert.fail("不得使用可能全局打断的旧取消接口"),
    interrupt: () => assert.fail("不得全局打断"),
  } });
  await assert.rejects(ai.novel({ idea: "夜行", signal: controller.signal }), { code: "cancelled" });
  assert.equal(cancels, 1);
});

test("本地取消：没有安全取消能力时只停止等待，不误中断别的任务", async () => {
  const controller = new AbortController();
  const ai = createDramaAi({ comfy: {
    submit: async () => ({ promptId: "cancel-me" }),
    history: async () => { controller.abort(); return null; },
    interrupt: () => assert.fail("不能回退到全局打断"),
  } });
  await assert.rejects(ai.novel({ idea: "夜行", signal: controller.signal }), { code: "cancelled" });
});

test("本地取消：提交中取消快速返回，迟到的 promptId 仍按任务取消", { timeout: 1000 }, async () => {
  const controller = new AbortController();
  const cancelled = [];
  let finishSubmit;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const ai = createDramaAi({ comfy: {
    submit: () => { started(); return new Promise((resolve) => { finishSubmit = resolve; }); },
    history: async () => assert.fail("取消后不得查询历史"),
    request: async (url, { body }) => { assert.equal(url, "/queue"); cancelled.push(JSON.parse(body).delete[0]); },
    cancel: () => assert.fail("不得使用全局取消"),
  } });
  const rejected = assert.rejects(ai.novel({ idea: "夜行", signal: controller.signal }), { code: "cancelled" });
  await ready;
  controller.abort();
  await rejected;
  finishSubmit({ promptId: "late-prompt" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(cancelled, ["late-prompt"]);
});

test("本地取消：轮询间隔中取消立即结束且清理监听", { timeout: 1000 }, async () => {
  const controller = new AbortController();
  let queries = 0;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const ai = createDramaAi({ localPollMs: 5000, comfy: {
    submit: async () => ({ promptId: "sleeping" }),
    history: async () => { queries += 1; started(); return null; },
    cancel: async () => {},
  } });
  const rejected = assert.rejects(ai.novel({ idea: "夜行", signal: controller.signal }), { code: "cancelled" });
  await ready;
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await rejected;
  assert.equal(queries, 1);
});

test("本地错误：提交失败保留错误码，不报告已提交或解析", async () => {
  const events = [];
  const ai = createDramaAi({ comfy: { submit: async () => { throw new Error("离线"); } } });
  await assert.rejects(ai.novel({ idea: "夜行", onProgress: (event) => events.push(event) }), { code: "drama_ai_local_submit_failed" });
  assert.deepEqual(phases(events), ["submitting"]);
});

for (const [name, entry, code] of [
  ["执行失败", { status: { status_str: "error", messages: [["execution_error", { exception_message: "模型加载失败" }]] } }, "drama_ai_local_failed"],
  ["空输出", completedEntry(""), "drama_ai_local_empty"],
]) {
  test(`本地错误：${name}不重试、不报告接收或完成`, async () => {
    const events = [];
    let submits = 0;
    const ai = createDramaAi({ comfy: {
      submit: async () => { submits += 1; return { promptId: "error-prompt" }; },
      history: async () => entry,
      cancel: async () => assert.fail("已结束的任务不应再次取消"),
    } });
    await assert.rejects(ai.novel({ idea: "夜行", onProgress: (event) => events.push(event) }), { code });
    assert.equal(submits, 1);
    assert.deepEqual(phases(events), ["submitting", "submitted", "waiting"]);
  });
}

test("本地状态：history 请求有五秒硬上限，超时取消本任务", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let started;
  let requestSignal;
  const ready = new Promise((resolve) => { started = resolve; });
  const cancelled = [];
  const ai = createDramaAi({ comfy: {
    submit: async () => ({ promptId: "timeout-prompt" }),
    request: async (url, { body, signal }) => {
      if (url === "/queue") { cancelled.push(JSON.parse(body).delete[0]); return {}; }
      requestSignal = signal; started(); return new Promise(() => {});
    },
    cancel: () => assert.fail("不得使用全局取消"),
  } });
  const rejected = assert.rejects(ai.novel({ idea: "夜行" }), { code: "drama_ai_local_poll_timeout" });
  await ready;
  t.mock.timers.tick(5001);
  await rejected;
  assert.equal(requestSignal.aborted, true);
  assert.deepEqual(cancelled, ["timeout-prompt"]);
});

test("本地状态：history 失败后清理并终止并行队列监控", async () => {
  let queueSignal;
  const events = [];
  const ai = createDramaAi({ comfy: {
    submit: async () => ({ promptId: "history-error" }),
    queue: ({ signal }) => { queueSignal = signal; return new Promise(() => {}); },
    history: async () => { throw new Error("历史查询失败"); },
    cancel: async () => {},
  } });
  await assert.rejects(ai.novel({ idea: "夜行", onProgress: (event) => events.push(event) }), /历史查询失败/);
  assert.equal(queueSignal.aborted, true);
  assert.deepEqual(phases(events), ["submitting", "submitted"]);
});

test("本地成功：随后取消外部信号不会取消已完成任务", async () => {
  const controller = new AbortController();
  let cancels = 0;
  const ai = createDramaAi({ comfy: {
    submit: async () => ({ promptId: "success" }),
    history: async () => completedEntry(),
    cancel: async () => { cancels += 1; },
  } });
  await ai.novel({ idea: "夜行", signal: controller.signal });
  controller.abort();
  assert.equal(cancels, 0);
});

test("云端进度：请求、接收、解析和格式重试事件不泄露密钥、思考或正文", async (t) => {
  mockCloud(t, [{ content: "private-output" }, { content: `<think>private-reasoning</think>${JSON.stringify(storyFixture)}` }]);
  const events = [];
  await createDramaAi().novel({ idea: "private-idea", engine: "cloud", cloud: cloudFixture, onProgress: (event) => events.push(event) });
  assert.deepEqual(phases(events), ["cloud_request", "received", "parsing", "retrying", "cloud_request", "received", "parsing"]);
  assert.equal(events[0].model, cloudFixture.model);
  assert.doesNotMatch(JSON.stringify(events), /private-|fixture-only-key|夜行档案|baseUrl|apiKey/);
});

test("云端错误：HTTP 失败不发接收、解析或重试事件", async (t) => {
  mockCloud(t, [new Response("失败", { status: 503 })]);
  const events = [];
  await assert.rejects(createDramaAi().novel({ idea: "夜行", engine: "cloud", cloud: cloudFixture, onProgress: (event) => events.push(event) }));
  assert.deepEqual(phases(events), ["cloud_request"]);
});

for (const [method, options, content] of [
  ["chapters", { idea: "夜行" }, JSON.stringify(storyFixture)],
  ["chapterContent", { chapter: { seq: 1, title: "夜访", outline: "目标" } }, "正文"],
  ["storyboard", { chapter: { id: "ch-1", seq: 1, title: "夜访", content: "正文" } }, '{"shots":[{"positive":"雨夜"}]}'],
  ["assets", { idea: "夜行" }, '{"scenes":[]}'],
  ["locks", { assets: { scenes: [{ id: "scene-1", name: "雨巷" }] } }, '{"scenes":[{"assetId":"scene-1","layoutLock":"雨巷"}]}'],
]) {
  test(`方法进度：${method} 一路透传回调`, async () => {
    const events = [];
    await aiWith(content)[method]({ ...options, onProgress: (event) => events.push(event) });
    assert.equal(events[0].phase, "submitting");
    assert.equal(events.at(-1).phase, method === "chapterContent" ? "received" : "parsing");
  });
}

test("H3 进度：按实际批次编号，批内事件带批次，不提前宣称整阶段完成", async () => {
  const events = [];
  const shots = [1, 2, 3].map((index) => ({ id: `shot-${index}`, positive: "雨夜" }));
  await aiWith('{"prompts":[]}').h3({ shots, batchSize: 2, onProgress: (event) => events.push(event) });
  const batches = events.filter((event) => event.phase === "h3_batch");
  assert.deepEqual(batches.map(({ batch, batchCount, batchSize }) => ({ batch, batchCount, batchSize })), [
    { batch: 1, batchCount: 2, batchSize: 2 },
    { batch: 2, batchCount: 2, batchSize: 1 },
  ]);
  assert.ok(events.every((event) => event.batchCount === 2));
  assert.deepEqual(events.filter((event) => event.phase === "received").map((event) => event.batch), [1, 2]);
  assert.ok(!events.some((event) => ["complete", "done", "completed"].includes(event.phase)));
});

for (const [label, change] of [
  ["对白只在旁白中出现", { h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: 'The visible sign reads 请坐。 <Subject 1> (S1) says, <d>[Chinese]你好。</d>' } }],
  ["增加同一人的额外台词", { h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: h3PlanShot.h3Prompt.detailed_description + ' <Subject 1> (S1) says, <d>[Chinese]别走。</d>' } }],
  ["另一 Subject 冒用同一 speakerId", { dialogue: "请坐。别走。", h3Prompt: { ...h3PlanShot.h3Prompt, subject_definitions: h3PlanShot.h3Prompt.subject_definitions + " <Subject 2> is the listener.", detailed_description: h3PlanShot.h3Prompt.detailed_description + ' <Subject 2> (S1) says, <d>[Chinese]别走。</d>' } }],
  ["发声没有绑定 Subject", { h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: '(S1) says, <d>[Chinese]请坐。</d>' } }],
  ["临近台词的角色没有说话人绑定", { h3Prompt: { ...h3PlanShot.h3Prompt, subject_definitions: h3PlanShot.h3Prompt.subject_definitions + " <Subject 2> is the listener.", detailed_description: '<Subject 1> (S1) waits. <Subject 2> says, <d>[Chinese]请坐。</d>' } }],
  ["Subject 未定义", { h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: h3PlanShot.h3Prompt.detailed_description.replace("<Subject 1>", "<Subject 9>") } }],
  ["summary 引用未定义 Subject", { h3Prompt: { ...h3PlanShot.h3Prompt, summary: "[keyframe completion] <Subject 9> waits." } }],
  ["对白缺少语言标签", { h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: '<Subject 1> (S1) says, <d>请坐。</d>' } }],
  ["对白标签没有闭合", { h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: '<Subject 1> (S1) says, <d>[Chinese]请坐。' } }],
  ["无对白仍包含发声台词", { dialogue: "", speakerId: "", speakingCharacterId: "" }],
  ["无对白却声明发声者", { dialogue: "", speakerId: "", speakingCharacterId: "", h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: '<Subject 1> (S1) speaks.' } }],
  ["音效段夹带台词", { h3Prompt: { ...h3PlanShot.h3Prompt, overall_soundscape: '<d>[Chinese]你好。</d>' } }],
  ["批次也不能跳号", { speakerId: "S2", h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: h3PlanShot.h3Prompt.detailed_description.replace("(S1)", "(S2)") } }],
]) {
  for (const method of ["h3Plan", "h3PlanUnit"]) {
    test(`H3 严格对白 ${method}：${label}拒绝`, async (t) => {
      const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [{ ...h3PlanShot, ...change }], done: false }) }]);
      await assert.rejects(createDramaAi()[method]({ chapter: h3PlanChapter, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture }), { code: "drama_ai_bad_h3_plan" });
      assert.equal(requests.length, method === "h3PlanUnit" ? 2 : 1);
    });
  }
}

test("H3 严格对白：同一说话人的多个标签顺序拼接，与原文完全一致即可", async () => {
  const shot = { ...h3PlanShot, dialogue: "请坐。慢慢说。", h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: '<Subject 1> (S1) says, <d>[Chinese]请坐。</d> Then <Subject 1> (S1) says, <d>[Chinese]慢慢说。</d>' } };
  const result = await aiWith(JSON.stringify({ shots: [shot], done: false })).h3PlanUnit({ chapter: h3PlanChapter, assets: h3PlanAssets });
  assert.equal(result.shots[0].dialogue, shot.dialogue);
  assert.deepEqual(result.shots[0].h3Prompt, shot.h3Prompt);
});

test("H3 批次：首次发声顺序分配且角色再次出现沿用原编号", async () => {
  const assets = { ...h3PlanAssets, characters: [...h3PlanAssets.characters, { id: "char-2", name: "助理" }] };
  const shots = [h3PlanShot, nextUnitShot({ speakerId: "S2", speakingCharacterId: "char-2" }), nextUnitShot({ dialogue: "我看到了。" })];
  const result = await aiWith(JSON.stringify({ shots })).h3Plan({ chapter: h3PlanChapter, assets });
  assert.deepEqual(result.shots.map((shot) => shot.speakerId), ["S1", "S2", "S1"]);
  shots[2] = nextUnitShot({ speakerId: "S3", dialogue: "我看到了。" });
  await assert.rejects(aiWith(JSON.stringify({ shots })).h3Plan({ chapter: h3PlanChapter, assets }), /speakerId 映射/);
  shots[1] = nextUnitShot({ speakerId: "S1", speakingCharacterId: "char-2" });
  await assert.rejects(aiWith(JSON.stringify({ shots })).h3Plan({ chapter: h3PlanChapter, assets }), /speakerId 映射/);
});

test("增量 H3：失败候选不能污染重试的说话人映射", async (t) => {
  const assets = { ...h3PlanAssets, characters: [...h3PlanAssets.characters, { id: "char-2", name: "助理" }, { id: "char-3", name: "来客" }] };
  const invalid = { ...nextUnitShot({ speakerId: "S2", speakingCharacterId: "char-2" }), duration: 30 };
  const valid = nextUnitShot({ speakerId: "S2", speakingCharacterId: "char-3", dialogue: "车票在这里。" });
  const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [invalid], done: false }) }, { content: JSON.stringify({ shots: [valid], done: false }) }]);
  const previous = [structuredClone(h3PlanShot)];
  const before = JSON.stringify(previous);
  const result = await createDramaAi().h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: previous }, assets, engine: "cloud", cloud: cloudFixture });
  assert.equal(requests.length, 2);
  assert.equal(result.shots[0].speakerId, "S2");
  assert.equal(result.shots[0].speakingCharacterId, "char-3");
  assert.equal(JSON.stringify(previous), before);
});

for (const continuity of [undefined, null, [], {}, { ...h3PlanShot.continuity, closingState: "" }, { ...h3PlanShot.continuity, openingState: "字".repeat(6001) }]) {
  for (const method of ["h3Plan", "h3PlanUnit"]) {
    test(`H3 连续性 ${method}：新镜拒绝不完整 continuity ${JSON.stringify(continuity)?.slice(0, 80)}`, async () => {
      await assert.rejects(aiWith(JSON.stringify({ shots: [{ ...h3PlanShot, continuity }], done: false }))[method]({ chapter: h3PlanChapter, assets: h3PlanAssets }), { code: "drama_ai_bad_h3_plan" });
    });
  }
}

test("增量 H3：旧镜无 continuity 仍传递完整 H3，不截断上一镜结尾状态", async (t) => {
  const old = { ...h3PlanShot, continuity: undefined, h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: `${h3PlanShot.h3Prompt.detailed_description} ${"lighting continuity ".repeat(400)}END-STATE-MARKER` } };
  const fresh = { ...nextUnitShot(), continuity: { ...h3PlanShot.continuity, openingState: "她保持桌后的座位，接着伸手翻开笔记本" } };
  const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [fresh], done: false }) }]);
  const result = await createDramaAi().h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: [old] }, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture });
  assert.equal(requests.length, 1);
  assert.ok(requests[0].messages[1].content.includes(old.h3Prompt.detailed_description));
  assert.deepEqual(result.shots[0].continuity, fresh.continuity, "开场和上镜结尾可语义衔接，不机械比较字串");
});

test("增量 H3：上一镜长 closingState 完整传递，与返回 continuity 原样保留", async (t) => {
  const old = { ...h3PlanShot, continuity: { ...h3PlanShot.continuity, closingState: `${"人物衣发、道具和日光方向均保持；".repeat(180)}末尾手持笔记本` } };
  const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [nextUnitShot()], done: false }) }]);
  await createDramaAi().h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: [old] }, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture });
  assert.ok(requests[0].messages[1].content.includes(old.continuity.closingState));
});

for (const [dialogue, pauseSeconds, actionSeconds, valid] of [["字".repeat(16), 0.8, 0, false], ["字".repeat(15), 0.8, 0, true], ["字".repeat(24), 0, 0, true], ["字".repeat(25), 0, 0, false], ["字".repeat(17) + "——", 0, 0, false]]) {
  test(`H3 语速：${dialogue.length}字、气口${pauseSeconds}秒${valid ? "可用" : "拒绝"}`, async () => {
    const shot = { ...nextUnitShot({ dialogue }), duration: 4, pauseSeconds, actionSeconds };
    const result = aiWith(JSON.stringify({ shots: [shot], done: false })).h3PlanUnit({ chapter: h3PlanChapter, assets: h3PlanAssets });
    if (valid) assert.equal((await result).shots[0].dialogue, dialogue);
    else await assert.rejects(result, { code: "drama_ai_bad_h3_plan" });
  });
}

for (const content of ['岚汐说：“请坐。”她接着说：“请把车票给我。”', '岚汐：“请坐。”岚汐：“请把车票给我。”', '岚汐说：请坐。岚汐说：请把车票给我。', '“请坐。”岚汐说。“请把车票给我。”她接着说。']) {
  test(`增量 H3：done=true 不能遗漏明确原文对白 ${content}`, async (t) => {
    const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [h3PlanShot], done: true }) }]);
    await assert.rejects(createDramaAi().h3PlanUnit({ chapter: { ...h3PlanChapter, content }, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture }), /明确对白未覆盖/);
    assert.equal(requests.length, 2);
    assert.doesNotMatch(requests[1].messages[0].content, /请把车票给我/, "错误纠正不回显原文");
  });
}

test("增量 H3：done 可纠正为未完成，不代替模型删改对白", async (t) => {
  const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [h3PlanShot], done: true }) }, { content: JSON.stringify({ shots: [h3PlanShot], done: false }) }]);
  const result = await createDramaAi().h3PlanUnit({ chapter: { ...h3PlanChapter, content: '岚汐说：“请坐。”岚汐说：“请把车票给我。”' }, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture });
  assert.equal(requests.length, 2);
  assert.equal(result.done, false);
  assert.equal(result.shots[0].dialogue, h3PlanShot.dialogue);
});

for (const content of ['桌上放着“蓝色笔记本”，封面写着：“归档专用”。岚汐说：“请坐。”', '她翻开小说《等候》，书店展品名为“请把车票给我”。岚汐说：“请坐。”', '她拿起小说“归档”，仔细观察。岚汐说：“请坐。”']) {
  test(`增量 H3：物品引号不误判对白 ${content}`, async () => {
    const result = await aiWith(JSON.stringify({ shots: [h3PlanShot], done: true })).h3PlanUnit({ chapter: { ...h3PlanChapter, content }, assets: h3PlanAssets });
    assert.equal(result.done, true);
  });
}

test("增量 H3：明确长对白可以跨镜保留，不要求每镜包含整句", async () => {
  const first = nextUnitShot({ dialogue: "请把车票" });
  const last = nextUnitShot({ dialogue: "放到桌上。" });
  const result = await aiWith(JSON.stringify({ shots: [last], done: true })).h3PlanUnit({ chapter: { ...h3PlanChapter, content: '岚汐说：“请把车票放到桌上。”', h3Plan: [first] }, assets: h3PlanAssets });
  assert.equal(result.done, true);
});

test("增量 H3：重复原句按次数核对，不因第一遍已覆盖而漏第二遍", async () => {
  const ai = aiWith(JSON.stringify({ shots: [h3PlanShot], done: true }));
  await assert.rejects(ai.h3PlanUnit({ chapter: { ...h3PlanChapter, content: '岚汐说：“请坐。”过了一会她又说：“请坐。”' }, assets: h3PlanAssets }), /明确对白未覆盖/);
});

const setupUnitFixture = { title: "雾港", premise: "售票员追索旧车票", synopsis: "售票员循着旧车票找到多年前的车站记录，逐步还原一次失约。" };
const outlineUnitFixture = { seq: 99, id: "model-chapter", title: "旧车票", outline: "目标：找到车票主人；阻碍：名册缺页；变化：发现手写地址；章末钩子：地址指向旧站台。" };
const partUnitFixture = "林夕沿着回廊向前走，目光扫过窗边的灰尘。".repeat(18);
const assetUnitFixture = { done: false, kind: "characters", item: { id: "char-2", name: "售票员", description: "短发蓝制服", prompt: "短发售票员穿深蓝制服，正面全身，纯色背景", voice: "沉稳男声" } };
const unitCases = [
  ["novelSetup", { idea: "雾港" }, setupUnitFixture, "drama_ai_bad_setup"],
  ["chapterOutline", { idea: "雾港", seq: 2, chapterCount: 6 }, outlineUnitFixture, "drama_ai_bad_outline"],
  ["chapterPart", { chapter: h3PlanChapter }, partUnitFixture, "drama_ai_bad_part"],
  ["h3PlanUnit", { chapter: h3PlanChapter, assets: h3PlanAssets }, { shots: [h3PlanShot], done: false }, "drama_ai_bad_h3_plan"],
  ["assetUnit", { idea: "雾港", assets: h3PlanAssets }, assetUnitFixture, "drama_ai_bad_asset_unit"],
];

for (const [method, options, reply, code] of unitCases) {
  const content = typeof reply === "string" ? reply : JSON.stringify(reply);
  test(`增量 ${method}：本地一次只返回一个完整单元，透传进度`, async () => {
    const events = [];
    const result = await aiWith(content)[method]({ ...options, onProgress: (event) => events.push(event) });
    assert.ok(result);
    assert.equal(events[0].phase, "submitting");
    assert.equal(events.at(-1).phase, "parsing");
    assert.equal(events.filter((event) => event.phase === "submitting").length, 1);
  });

  test(`增量 ${method}：完整非空输出的 length 结束原因也必须拒绝`, async (t) => {
    const requests = mockCloud(t, [{ content, finishReason: "length" }]);
    await assert.rejects(createDramaAi()[method]({ ...options, engine: "cloud", cloud: cloudFixture }), (error) => {
      assert.equal(error.code, "drama_ai_truncated");
      assert.equal(error.details.finishReason, "length");
      assert.equal(error.details.attempts, 2);
      assert.doesNotMatch(JSON.stringify(error), /fixture-only-key|售票员|林夕|低沉女声/);
      return true;
    });
    assert.equal(requests.length, 2);
  });

  test(`增量 ${method}：格式错误至多纠正一次，保持请求协议和输入`, async (t) => {
    const requests = mockCloud(t, [{ content: "private-invalid-output" }, { content }]);
    const result = await createDramaAi()[method]({ ...options, engine: "cloud", cloud: cloudFixture });
    assert.ok(result);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].model, cloudFixture.model);
    assert.equal(requests[1].stream, false);
    assert.equal(requests[1].messages[1].content, requests[0].messages[1].content);
    assert.match(requests[1].messages[0].content, /上次单项输出未通过校验/);
    assert.doesNotMatch(requests[1].messages[0].content, /private-invalid-output|fixture-only-key/);
  });

  test(`增量 ${method}：连续坏格式停止重试，错误不含原始内容`, async (t) => {
    const requests = mockCloud(t, [{ content: "private-invalid-output" }]);
    await assert.rejects(createDramaAi()[method]({ ...options, engine: "cloud", cloud: cloudFixture }), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.details.attempts, 2);
      assert.doesNotMatch(JSON.stringify(error), /private-invalid-output|fixture-only-key/);
      return true;
    });
    assert.equal(requests.length, 2);
  });

  test(`增量 ${method}：校验回调取消后不重试`, async (t) => {
    const requests = mockCloud(t, [{ content: "不是正确格式" }]);
    const controller = new AbortController();
    await assert.rejects(createDramaAi()[method]({ ...options, engine: "cloud", cloud: cloudFixture, signal: controller.signal,
      onProgress: (event) => { if (event.phase === "retrying") controller.abort(); },
    }), { code: "cancelled" });
    assert.equal(requests.length, 1);
  });

  test(`增量 ${method}：思考耗尽预算但无正文时只重试当前单元一次`, async (t) => {
    const requests = mockCloud(t, [{ content: "", finishReason: "length" }, { content }]);
    assert.ok(await createDramaAi()[method]({ ...options, engine: "cloud", cloud: cloudFixture }));
    assert.equal(requests.length, 2);
    assert.equal(requests[0].max_tokens, 4096);
    assert.equal(requests[1].max_tokens, 8192);
    assert.equal(requests[1].messages[1].content, requests[0].messages[1].content);
  });

  test(`增量 ${method}：HTTP 错误不按格式失败重发`, async (t) => {
    const requests = mockCloud(t, [new Response(JSON.stringify({ error: { message: "invalid request" } }), { status: 400, headers: { "content-type": "application/json" } })]);
    await assert.rejects(createDramaAi()[method]({ ...options, engine: "cloud", cloud: cloudFixture }), { code: "cloud_api_bad_request" });
    assert.equal(requests.length, 1);
  });
}

test("增量设定：仅返回三个设定字段，不请求章节", async (t) => {
  const requests = mockCloud(t, [{ content: JSON.stringify(setupUnitFixture) }]);
  const result = await createDramaAi().novelSetup({ idea: "旧车票", style: "水彩", engine: "cloud", cloud: cloudFixture });
  assert.deepEqual(result, setupUnitFixture);
  assert.equal(requests.length, 1);
  assert.match(requests[0].messages[0].content, /不生成章节/);
  assert.match(requests[0].messages[0].content, /水彩/);
});

for (const change of [{ chapters: [] }, { synopsis: "" }, { title: {} }]) {
  test(`增量设定：拒绝章节或不完整设定 ${JSON.stringify(change)}`, async () => {
    await assert.rejects(aiWith(JSON.stringify({ ...setupUnitFixture, ...change })).novelSetup({ idea: "旧车票" }), { code: "drama_ai_bad_setup" });
  });
}

test("增量章纲：只写指定章，后端强制 seq/id，已有章节仅传摘要", async (t) => {
  const requests = mockCloud(t, [{ content: JSON.stringify(outlineUnitFixture) }]);
  const result = await createDramaAi().chapterOutline({
    idea: "雾港", synopsis: "寻找旧票主人", seq: 2, chapterCount: 5,
    previousChapters: [{ seq: 1, title: "首章", outline: "首章概要", content: "private-previous-body", h3Plan: [{ positive: "private-old-shot" }] }, { seq: 3, title: "private-future", outline: "未到章节" }],
    engine: "cloud", cloud: cloudFixture,
  });
  assert.deepEqual(result, { id: "ch-2", seq: 2, title: outlineUnitFixture.title, outline: outlineUnitFixture.outline, content: "", status: "outlined", shotCount: 0 });
  assert.match(requests[0].messages[0].content, /第 2\/5 章/);
  assert.match(requests[0].messages[1].content, /首章概要/);
  assert.doesNotMatch(requests[0].messages[1].content, /private-/);
});

for (const outline of ["", "只是章节标题", "目标：找人；阻碍：下雨；变化：找到地址", "目标：；阻碍：下雨；变化：找到地址；钩子：门开了"]) {
  test(`增量章纲：四要素缺失或为空时拒绝 ${outline}`, async () => {
    await assert.rejects(aiWith(JSON.stringify({ ...outlineUnitFixture, outline })).chapterOutline({ idea: "雾港" }), { code: "drama_ai_bad_outline" });
  });
}

test("增量章纲：拒绝多章数组而不是静默取第一章", async () => {
  await assert.rejects(aiWith(JSON.stringify({ chapters: [outlineUnitFixture, outlineUnitFixture] })).chapterOutline({ idea: "雾港" }), { code: "drama_ai_bad_outline" });
});

for (const [targetWords, partIndex, expectedParts, ending] of [[1200, 0, 3, false], [1200, 2, 3, true], [801, 1, 3, false], [300, 0, 1, true]]) {
  test(`增量正文：${targetWords} 字第 ${partIndex} 段按后端预算判断收束`, async (t) => {
    const requests = mockCloud(t, [{ content: `<think>思考不属于正文</think>${partUnitFixture}` }]);
    const previous = "她推开站台侧门，摸到了门背后的铜铃。";
    const result = await createDramaAi().chapterPart({ chapter: { ...h3PlanChapter, content: previous }, targetWords, partIndex, totalParts: 99, engine: "cloud", cloud: cloudFixture });
    assert.equal(result, partUnitFixture);
    assert.match(requests[0].messages[0].content, new RegExp(`partIndex=${partIndex}.*totalParts=${expectedParts}`));
    assert.match(requests[0].messages[0].content, ending ? /这是最后一段/ : /这不是最后一段，不得收束/);
    assert.match(requests[0].messages[1].content, /已有正文（仅作衔接，禁止重复）/);
    assert.ok(requests[0].messages[1].content.includes(previous));
    assert.ok(!result.includes(previous));
  });
}

test("增量正文：重放已有正文和没有句末标点的半截正文都拒绝", async () => {
  await assert.rejects(aiWith(partUnitFixture).chapterPart({ chapter: { ...h3PlanChapter, content: partUnitFixture } }), /重复了已有正文/);
  await assert.rejects(aiWith(partUnitFixture.slice(0, -1)).chapterPart({ chapter: h3PlanChapter }), /完整句子/);
  await assert.rejects(aiWith("字".repeat(800) + "。").chapterPart({ chapter: h3PlanChapter }), /300-450/);
});

test("增量输入：无效序号、空章纲、空设定不调用模型", async () => {
  const ai = createDramaAi({ comfy: { submit: async () => assert.fail("无效输入不能请求模型") } });
  await assert.rejects(ai.novelSetup({ idea: " " }), { code: "drama_idea_required" });
  for (const seq of [-1, 0, 7, 1.5]) await assert.rejects(ai.chapterOutline({ idea: "雾港", seq, chapterCount: 6 }), { code: "drama_chapter_seq_invalid" });
  for (const partIndex of [-1, 3, 0.5]) await assert.rejects(ai.chapterPart({ chapter: h3PlanChapter, targetWords: 1200, partIndex }), { code: "drama_part_index_invalid" });
  await assert.rejects(ai.chapterPart({ chapter: {} }), { code: "drama_outline_required" });
  await assert.rejects(ai.assetUnit({ style: "水彩" }), { code: "drama_idea_required" });
});

function nextUnitShot({ speakerId = "S1", speakingCharacterId = "char-1", dialogue = "请翻到最后一页。" } = {}) {
  return {
    ...h3PlanShot, title: "翻页", storyBeat: "展示线索", actionProgression: "翻开笔记本", positive: "女子指向翻开的笔记本，办公室桌面近景", speakerId, speakingCharacterId, dialogue,
    refs: { ...h3PlanShot.refs, characters: [speakingCharacterId] },
    h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: `Cinematic animation. [Shot 1] Start from <Picture 1>. A slow, small forward dolly follows <Subject 1> (${speakerId}), who opens the notebook and says, <d>[Chinese]${dialogue}</d> She holds it open until 8 seconds.` },
  };
}

test("增量 H3：承接已完成镜头，只返回下一镜，目标镜数不是完成条件", async (t) => {
  const previous = [{ ...h3PlanShot, id: "shot-1", seq: 1, start: 0, imageUrl: "private-frame", imageStorageKey: "private-key" }];
  const before = JSON.stringify(previous);
  const shot = nextUnitShot();
  const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [shot], done: false }) }]);
  const result = await createDramaAi().h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: previous }, assets: h3PlanAssets, targetShotCount: 1, engine: "cloud", cloud: cloudFixture });
  assert.equal(requests.length, 1);
  assert.equal(result.shots.length, 1);
  assert.equal(result.done, false);
  assert.equal(result.shots[0].id, "shot-2");
  assert.equal(result.shots[0].seq, 2);
  assert.equal(result.shots[0].start, 8);
  assert.equal(result.shots[0].speakerId, "S1");
  assert.deepEqual(result.shots[0].h3Prompt, shot.h3Prompt);
  assert.equal(JSON.stringify(previous), before);
  const [system, input] = requests[0].messages.map((message) => message.content);
  assert.match(system, /shots 必须恰好一项/);
  assert.match(system, /整章情节和对白已覆盖/);
  assert.match(system, /目标约 1 镜/);
  assert.match(input, /下一镜 seq=2，start=8/);
  assert.match(input, /邀请入座/);
  assert.doesNotMatch(input, /private-/);
  const transition = JSON.parse(input.split("上一镜完整承接状态与 H3 关键描述（本镜首帧必须承接，不重复上一镜动作；旧镜缺少 continuity 时以 H3 为准）：\n")[1].split("\n\n")[0]);
  assert.deepEqual(transition.continuity, previous[0].continuity);
  assert.deepEqual(transition.h3Prompt, previous[0].h3Prompt);
  assert.deepEqual(result.shots[0].continuity, shot.continuity);
});

test("增量 H3：已有草案覆盖全章可空确认完成，保持镜头不变且不为收尾补拍", async (t) => {
  const previous = [{ ...h3PlanShot, id: "saved", imageUrl: "/files/kept.png" }];
  const before = JSON.stringify(previous);
  const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [], done: true }) }]);
  const result = await createDramaAi().h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: previous }, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture });
  assert.deepEqual(result, { shots: [], done: true });
  assert.equal(JSON.stringify(previous), before);
  assert.equal(requests.length, 1);
  assert.match(requests[0].messages[0].content, /已有镜头已经完整覆盖本章/);
  assert.match(requests[0].messages[0].content, /禁止在章末反复追加/);
});

for (const [label, content, previous, reply] of [
  ["不能空继续", h3PlanChapter.content, [h3PlanShot], { shots: [], done: false }],
  ["已有草案不完整", h3PlanChapter.content, [{ ...h3PlanShot, h3Prompt: { summary: "only" } }], { shots: [], done: true }],
  ["未覆盖明确对白", '岚汐说：“请坐。”岚汐说：“请把车票给我。”', [h3PlanShot], { shots: [], done: true }],
]) {
  test(`增量 H3 空完成：${label}不得提前结束`, async (t) => {
    const requests = mockCloud(t, [{ content: JSON.stringify(reply) }]);
    await assert.rejects(createDramaAi().h3PlanUnit({ chapter: { ...h3PlanChapter, content, h3Plan: previous }, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture }), { code: "drama_ai_bad_h3_plan" });
    assert.equal(requests.length, 2);
  });
}

test("增量 H3：累计时间跨多个镜头，已有 S2 沿用、新角色接续 S3", async (t) => {
  const previous = [{ ...h3PlanShot, id: "shot-1", seq: 1 }, { ...nextUnitShot({ speakerId: "S2", speakingCharacterId: "char-2" }), id: "shot-2", seq: 2, duration: 6 }];
  const assets = { ...h3PlanAssets, characters: [...h3PlanAssets.characters, { id: "char-2", name: "助理" }, { id: "char-3", name: "访客" }] };
  const shot = nextUnitShot({ speakerId: "S2", speakingCharacterId: "char-2", dialogue: "记录就在这里。" });
  const newShot = nextUnitShot({ speakerId: "S3", speakingCharacterId: "char-3", dialogue: "我也带来了车票。" });
  mockCloud(t, [{ content: JSON.stringify({ shots: [shot], done: false }) }, { content: JSON.stringify({ shots: [newShot], done: true }) }]);
  const ai = createDramaAi();
  const result = await ai.h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: previous }, assets, engine: "cloud", cloud: cloudFixture });
  assert.equal(result.shots[0].speakerId, "S2");
  assert.equal(result.shots[0].start, 14);
  assert.equal(result.shots[0].seq, 3);
  const last = await ai.h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: [...previous, ...result.shots] }, assets, engine: "cloud", cloud: cloudFixture });
  assert.equal(last.shots[0].speakerId, "S3");
  assert.equal(last.shots[0].start, 22);
  assert.equal(last.shots[0].seq, 4);
  assert.equal(last.done, true);
});

for (const [label, reply] of [
  ["缺少 done", { shots: [h3PlanShot] }],
  ["done 为字符串", { shots: [h3PlanShot], done: "false" }],
  ["多于一镜", { shots: [h3PlanShot, sceneOnlyShot], done: true }],
  ["空镜头数组", { shots: [], done: true }],
  ["六段式缺字段", { shots: [{ ...h3PlanShot, h3Prompt: { summary: "only" } }], done: false }],
  ["素材 ID 不存在", { shots: [{ ...h3PlanShot, refs: { scene: "scene-999" } }], done: false }],
  ["重置说话人编号", { shots: [nextUnitShot({ speakerId: "S2" })], done: false }],
  ["超时镜头不能裁剪", { shots: [{ ...h3PlanShot, duration: 30 }], done: false }],
  ["动作预算超限", { shots: [{ ...h3PlanShot, actionSeconds: 9 }], done: false }],
  ["情节字段不能静默截短", { shots: [{ ...h3PlanShot, storyBeat: "线索".repeat(500) }], done: false }],
  ["H3 混入另一个说话人", { shots: [{ ...h3PlanShot, h3Prompt: { ...h3PlanShot.h3Prompt, detailed_description: h3PlanShot.h3Prompt.detailed_description + " (S2) speaks." } }], done: false }],
]) {
  test(`增量 H3：${label}至多重试一次`, async (t) => {
    const requests = mockCloud(t, [{ content: JSON.stringify(reply) }]);
    await assert.rejects(createDramaAi().h3PlanUnit({ chapter: h3PlanChapter, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture }), { code: "drama_ai_bad_h3_plan" });
    assert.equal(requests.length, 2);
  });
}

test("增量 H3：重复镜头拒绝且可纠正为下一镜，不按模型 ID 识别", async (t) => {
  const requests = mockCloud(t, [
    { content: JSON.stringify({ shots: [{ ...h3PlanShot, id: "pretend-new-id", title: "另起标题" }], done: false }) },
    { content: JSON.stringify({ shots: [nextUnitShot()], done: true }) },
  ]);
  const result = await createDramaAi().h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: [h3PlanShot] }, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture });
  assert.equal(result.shots[0].id, "shot-2");
  assert.equal(result.done, true);
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages[0].content, /重复了已完成镜头/);
});

test("增量 H3：第24镜未完成时明确报预算耗尽，已达24镜不再请求", async (t) => {
  const previous = Array.from({ length: 23 }, (_, index) => ({ ...sceneOnlyShot, id: `shot-${index + 1}`, seq: index + 1 }));
  const requests = mockCloud(t, [{ content: JSON.stringify({ shots: [h3PlanShot], done: false }) }]);
  const ai = createDramaAi();
  await assert.rejects(ai.h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: previous }, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture }), { code: "drama_ai_shot_limit" });
  assert.equal(requests.length, 1);
  await assert.rejects(ai.h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: [...previous, sceneOnlyShot] }, assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture }), { code: "drama_ai_shot_limit" });
  assert.equal(requests.length, 1);
});

test("增量 H3：第24镜显式完成才可返回，场景空镜不分配说话人", async () => {
  const previous = Array.from({ length: 23 }, (_, index) => ({ ...h3PlanShot, id: `shot-${index + 1}`, seq: index + 1 }));
  const result = await aiWith(JSON.stringify({ shots: [sceneOnlyShot], done: true })).h3PlanUnit({ chapter: { ...h3PlanChapter, h3Plan: previous }, assets: h3PlanAssets });
  assert.equal(result.shots[0].seq, 24);
  assert.equal(result.shots[0].start, 184);
  assert.equal(result.shots[0].speakerId, "");
  assert.equal(result.shots[0].speakingCharacterId, "");
  assert.equal(result.shots[0].h3Prompt.non_diegetic_music, "N/A");
  assert.equal(result.done, true);
});

test("增量 JSON：不能抢救已完成项，也不能从多对象输出里只取第一项", async () => {
  for (const content of [JSON.stringify(assetUnitFixture).slice(0, -1), JSON.stringify(assetUnitFixture) + JSON.stringify({ done: true })]) {
    await assert.rejects(aiWith(content).assetUnit({ idea: "雾港" }), { code: "drama_ai_bad_asset_unit" });
  }
  const partial = JSON.stringify({ shots: [h3PlanShot], done: true }).slice(0, -1);
  await assert.rejects(aiWith(partial).h3PlanUnit({ chapter: h3PlanChapter, assets: h3PlanAssets }), { code: "drama_ai_bad_h3_plan" });
});

test("增量素材：已有项只传短摘要，新增项含完整 prompt 和归一化字段", async (t) => {
  const requests = mockCloud(t, [{ content: JSON.stringify(assetUnitFixture) }]);
  const result = await createDramaAi().assetUnit({ idea: "雾港", assets: h3PlanAssets, engine: "cloud", cloud: cloudFixture });
  assert.equal(result.done, false);
  assert.equal(result.kind, "characters");
  assert.equal(result.item.id, "char-2");
  assert.equal(result.item.prompt, assetUnitFixture.item.prompt);
  assert.equal(result.item.status, "idle");
  assert.equal(result.item.url, "");
  const input = requests[0].messages[1].content;
  assert.match(input, /岚汐/);
  assert.doesNotMatch(input, /private-|黑色西装女子坐在桌后|低沉女声|storageKey/);
  const summary = JSON.parse(input.split("已有素材短摘要（只供去重，不重写）：\n")[1]);
  assert.deepEqual(Object.keys(summary.characters[0]), ["id", "name", "description"]);
});

for (const kind of ["characters", "scenes", "props", "musics"]) {
  test(`增量素材：支持 ${kind} 单项以及携带最后一项的 done`, async () => {
    const result = await aiWith(JSON.stringify({ ...assetUnitFixture, kind, done: true })).assetUnit({ idea: "雾港", music: true });
    assert.equal(result.kind, kind);
    assert.equal(result.item.kind, kind);
    assert.equal(result.done, true);
  });
}

test("增量素材：done=true 可以没有 item，遗漏 ID 时分配未占用 ID", async () => {
  assert.deepEqual(await aiWith('{"done":true}').assetUnit({ idea: "雾港" }), { done: true });
  const result = await aiWith(JSON.stringify({ ...assetUnitFixture, item: { ...assetUnitFixture.item, id: undefined } })).assetUnit({ idea: "雾港", assets: { characters: [{ id: "char-1", name: "站长" }, { id: "char-2", name: "乘客" }] } });
  assert.equal(result.item.id, "char-3");
});

for (const [label, reply, options] of [
  ["重复 ID", { ...assetUnitFixture, item: { ...assetUnitFixture.item, id: "char-1" } }, {}],
  ["重复名称", { ...assetUnitFixture, item: { ...assetUnitFixture.item, name: "岚 汐" } }, {}],
  ["跨类别重复名称", { ...assetUnitFixture, kind: "props", item: { ...assetUnitFixture.item, name: "办公室" } }, {}],
  ["音乐关闭", { ...assetUnitFixture, kind: "musics" }, { music: false }],
  ["缺少 prompt", { ...assetUnitFixture, item: { name: "新人" } }, {}],
  ["缺少 done", { kind: "characters", item: assetUnitFixture.item }, {}],
  ["未结束但没有 item", { done: false }, {}],
  ["数组输出", { ...assetUnitFixture, item: [assetUnitFixture.item] }, {}],
  ["无效类别", { ...assetUnitFixture, kind: "unknown" }, {}],
]) {
  test(`增量素材：${label}拒绝而非静默保存`, async (t) => {
    const requests = mockCloud(t, [{ content: JSON.stringify(reply) }]);
    await assert.rejects(createDramaAi().assetUnit({ idea: "雾港", assets: h3PlanAssets, ...options, engine: "cloud", cloud: cloudFixture }), { code: "drama_ai_bad_asset_unit" });
    assert.equal(requests.length, 2);
  });
}
