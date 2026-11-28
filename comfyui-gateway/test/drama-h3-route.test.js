import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createGatewayApp, stopGateway } from "../src/server.js";

const H3 = {
  subject_definitions: "subjects",
  summary: "summary",
  retention_analysis: "retention",
  detailed_description: "detail",
  overall_soundscape: "sound",
  non_diegetic_music: "N/A",
};

function replyFor(systemPrompt = "") {
  if (/本次任务类型：h3plan/.test(systemPrompt)) return JSON.stringify({ shots: [{ id: "draft-1", title: "夜访", positive: "岚汐站在门边", duration: 6, dialogue: "", refs: { characters: ["char-1"], scene: "", props: [] }, continuity: { openingState: "岚汐站在门左侧，黑西装和长直发保持，暖光从右侧照来", closingState: "岚汐仍站门左侧，已望向门外，右侧暖光保持", screenDirection: "人在左向右看，门轴线同侧机位" }, h3Prompt: H3 }] });
  if (/本次任务类型：h3/.test(systemPrompt)) return JSON.stringify({ prompts: [{ shotId: "shot-1", ...H3 }] });
  if (/本次任务类型：locks/.test(systemPrompt)) {
    return JSON.stringify({
      pictureOrder: [{ index: 1, name: "岚汐", kind: "characters", assetId: "char-1" }],
      characters: [{ assetId: "char-1", name: "岚汐", speakerId: "S1", outfitLock: "黑色西装", hairLock: "长直发", voiceLock: "低沉女声", positionLock: "坐桌后", faceNote: "" }],
      scenes: [],
      props: [],
    });
  }
  return "{}";
}

/** 最小 ComfyUI 假服务：submit 记住工作流，history 按 system_prompt 回文本。 */
function stubComfy(control = {}) {
  const prompts = new Map();
  const pending = new Set();
  control.release = () => pending.clear();
  return http.createServer((req, res) => {
    const send = (data) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "POST" && req.url === "/prompt") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const id = `p-${prompts.size + 1}`;
        control.calls = (control.calls || 0) + 1;
        prompts.set(id, JSON.parse(body || "{}").prompt || {});
        control.lastWorkflow = prompts.get(id);
        if (control.hold) pending.add(id);
        control.submitted?.(id);
        send({ prompt_id: id, number: prompts.size });
      });
      return;
    }
    if (req.method === "GET" && req.url === "/queue") {
      send({ queue_running: [], queue_pending: [...pending].map((id, index) => [index, id]) });
      return;
    }
    if (req.method === "POST" && req.url === "/queue") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        for (const id of JSON.parse(body || "{}").delete || []) {
          pending.delete(id);
          control.cancelled?.(id);
        }
        send({});
      });
      return;
    }
    if (req.method === "GET" && req.url.startsWith("/history/")) {
      const id = decodeURIComponent(req.url.slice("/history/".length));
      if (pending.has(id)) { send({}); return; }
      const workflow = prompts.get(id) || {};
      const system = workflow?.["3"]?.inputs?.system_prompt || "";
      send({ [id]: { status: { completed: true, status_str: "success" }, outputs: { "4": { text: [control.reply ? control.reply(system, workflow) : replyFor(system)] } } } });
      return;
    }
    send({});
  });
}

test("漫剧 H3 路由：锁定表 → H3 编译 → 交付校验整条落库", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "drama-h3-route-"));
  const originalBootstrap = process.env.DISABLE_NODE_BOOTSTRAP;
  process.env.DISABLE_NODE_BOOTSTRAP = "1";
  const control = {};
  const comfy = stubComfy(control);
  let gateway; let server;
  try {
    await new Promise((resolve) => comfy.listen(0, "127.0.0.1", resolve));
    gateway = await createGatewayApp({
      desktopDistribution: true,
      comfyUrl: `http://127.0.0.1:${comfy.address().port}`,
      comfyDir: "",
      comfyFrontendDir: "",
      comfyWorkflowsDir: "",
      workflowDir: path.join(temp, "workflows"),
      dataDir: path.join(temp, "data"),
      outputDir: path.join(temp, "outputs"),
      scanOnStart: false,
      watchWorkflows: false,
      updateEnabled: false,
    });
    server = http.createServer(gateway.app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const json = async (url, options, expected = 200) => {
      const response = await fetch(`${base}${url}`, options);
      const data = await response.json();
      assert.equal(response.status, expected, `${url} -> ${JSON.stringify(data)}`);
      return data;
    };
    const post = (url, body) => json(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const put = (url, body) => json(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const created = await json("/api/dramas", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "雾港", idea: "末班车", settings: { musicEnabled: false, aspectRatio: "9:16" } }),
    }, 201);
    const id = created.project.id;
    await put(`/api/dramas/${id}`, {
      assets: { characters: [{ id: "char-1", name: "岚汐", prompt: "黑色西装女性" }], scenes: [], props: [] },
      shots: [{ id: "shot-1", title: "开场", duration: 5, dialogue: "", positive: "岚汐坐在桌后", refs: { characters: ["char-1"], scene: "", props: [] } }],
    });
    assert.equal(created.project.settings.musicEnabled, false);

    const locked = await post(`/api/dramas/${id}/generate`, { step: "locks" });
    assert.equal(locked.locks.characters[0].speakerId, "S1");
    assert.equal(locked.locks.pictureOrder[0].assetId, "char-1");
    assert.equal(locked.project.locks.characters[0].outfitLock, "黑色西装");

    const compiled = await post(`/api/dramas/${id}/generate`, { step: "h3" });
    assert.equal(compiled.compiled, 1);
    assert.equal(compiled.project.shots[0].h3Prompt.non_diegetic_music, "N/A");

    const audit = await json(`/api/dramas/${id}/audit`);
    assert.equal(audit.issues.length, 0, JSON.stringify(audit.issues));
    assert.equal(audit.ok, true);

    await t.test("流式本地生成按顺序推送阶段及最终结果，保留旧JSON协议", async () => {
      const response = await fetch(`${base}/api/dramas/${id}/generate`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ step: "locks", stream: true }),
      });
      assert.match(response.headers.get("content-type"), /application\/x-ndjson/);
      const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(events[0].phase, "preparing");
      for (const phase of ["submitting", "submitted", "received", "parsing", "saving", "completed"]) {
        assert.ok(events.some((event) => event.phase === phase), `missing ${phase}`);
      }
      for (const event of events.filter((event) => event.type === "progress")) {
        assert.equal(event.engine, "local");
        assert.equal(event.step, "locks");
        assert.ok(event.elapsedMs >= 0);
        assert.ok(Number.isFinite(Date.parse(event.at)));
      }
      assert.equal(events.at(-1).type, "result");
      assert.equal(events.at(-1).data.locks.characters[0].speakerId, "S1");
      assert.equal(events.filter((event) => event.type === "result").length, 1);
    });

    await t.test("本地 LLM 配置接口保存后无需重启，下一次生成使用新模型", async () => {
      const initial = await json("/api/settings/local-llm");
      assert.ok(initial.settings.model.endsWith(".gguf"));
      const options = await json("/api/settings/local-llm/models");
      assert.deepEqual(options.models, []);
      for (const model of ["custom/first.gguf", "custom/second.gguf"]) {
        const saved = await put("/api/settings/local-llm", { model });
        assert.deepEqual(saved.settings, { model, mmproj: "None", chatHandler: "None" });
        assert.deepEqual((await json("/api/settings/local-llm")).settings, saved.settings);
        assert.deepEqual(JSON.parse(await fs.readFile(path.join(temp, "data", "local-llm.json"), "utf8")), saved.settings);
        await post(`/api/dramas/${id}/generate`, { step: "locks" });
        assert.equal(control.lastWorkflow["1"].inputs.model, model);
      }
      const rejected = await json("/api/settings/local-llm", {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "../bad.gguf" }),
      }, 400);
      assert.equal(rejected.error.code, "local_llm_invalid_config");
      assert.equal((await json("/api/settings/local-llm")).settings.model, "custom/second.gguf");
    });

    await t.test("流内错误返回结构化终态，不覆盖项目", async () => {
      const before = (await json(`/api/dramas/${id}`)).project;
      const response = await fetch(`${base}/api/dramas/${id}/generate`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ step: "invalid-step", stream: true }),
      });
      const events = (await response.text()).trim().split("\n").map(JSON.parse);
      assert.equal(events.at(-1).type, "error");
      assert.equal(events.at(-1).error.code, "drama_bad_step");
      assert.equal(events.some((event) => event.type === "result"), false);
      assert.deepEqual((await json(`/api/dramas/${id}`)).project, before);
    });

    await t.test("等待期间实时发心跳，断开连接取消本任务且不落库", { timeout: 15000 }, async () => {
      const before = (await json(`/api/dramas/${id}`)).project;
      const controller = new AbortController();
      let submitted;
      let resolveCancel;
      const cancelled = new Promise((resolve) => { resolveCancel = resolve; });
      control.hold = true;
      control.submitted = (value) => { submitted = value; };
      control.cancelled = resolveCancel;
      let reader;
      try {
        const response = await fetch(`${base}/api/dramas/${id}/generate`, {
          method: "POST", headers: { "content-type": "application/json" }, signal: controller.signal,
          body: JSON.stringify({ step: "locks", stream: true }),
        });
        reader = response.body.getReader();
        let received = "";
        const decoder = new TextDecoder();
        let events = [];
        while (!events.some((event) => event.heartbeat)) {
          const chunk = await reader.read();
          assert.equal(chunk.done, false, "生成尚未完成，进度流不应提前结束");
          received += decoder.decode(chunk.value, { stream: true });
          events = received.split("\n").slice(0, -1).map(JSON.parse);
        }
        assert.equal(events[0].phase, "preparing");
        assert.ok(events.some((event) => event.phase === "queued" && event.queuePosition === 1));
        assert.ok(events.find((event) => event.heartbeat).elapsedMs >= 4500);
        assert.equal(events.some((event) => event.type === "result"), false);
        const callsBeforeBusy = control.calls;
        const busy = await json(`/api/dramas/${id}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ step: "locks", incremental: true, stream: true }) }, 409);
        assert.equal(busy.error.code, "drama_generation_busy");
        assert.equal(control.calls, callsBeforeBusy, "同项目并发请求不提交模型");
        controller.abort();
        let timer;
        try {
          const cancelledId = await Promise.race([cancelled, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("未收到任务定向取消")), 5000);
          })]);
          assert.equal(cancelledId, submitted);
        } finally { clearTimeout(timer); }
        assert.deepEqual((await json(`/api/dramas/${id}`)).project, before);
      } finally {
        controller.abort();
        await reader?.cancel().catch(() => {});
        control.hold = false;
        delete control.submitted;
        delete control.cancelled;
      }
    });

    await t.test("精简链路：一次 H3 生成，分镜落地零模型调用且重复执行不丢媒体", async () => {
      await put(`/api/dramas/${id}`, { chapters: [{ id: "plan-ch", seq: 1, title: "夜访", outline: "岚汐查看门口，发现一封信" }] });
      const startCalls = control.calls;
      const missing = await json(`/api/dramas/${id}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ step: "storyboard", chapterId: "plan-ch" }) }, 400);
      assert.equal(missing.error.code, "drama_h3_plan_required");
      assert.equal(control.calls, startCalls);
      const planned = await post(`/api/dramas/${id}/generate`, { step: "h3plan", chapterId: "plan-ch" });
      assert.equal(control.calls, startCalls + 1);
      assert.equal(planned.planned, 1);
      assert.equal(planned.project.chapters[0].h3Plan[0].h3Prompt.summary, H3.summary);
      assert.equal(planned.project.shots.length, 1, "H3 草案不提前改写原镜头");
      const board = await post(`/api/dramas/${id}/generate`, { step: "storyboard", chapterId: "plan-ch" });
      assert.equal(control.calls, startCalls + 1, "生成分镜不再问模型");
      const newShot = board.project.shots.find((shot) => shot.chapterId === "plan-ch");
      assert.ok(newShot.h3Prompt);
      assert.equal(board.project.shots.find((shot) => shot.id === "shot-1").positive, "岚汐坐在桌后", "不覆盖旧镜头");
      await put(`/api/dramas/${id}`, { shots: board.project.shots.map((shot) => shot.id === newShot.id ? { ...shot, imageStorageKey: "image:saved", status: "done" } : shot) });
      const again = await post(`/api/dramas/${id}/generate`, { step: "storyboard", chapterId: "plan-ch", append: true });
      assert.equal(again.project.shots.length, board.project.shots.length);
      assert.equal(again.project.shots.find((shot) => shot.id === newShot.id).imageStorageKey, "image:saved");
      assert.equal(control.calls, startCalls + 1);
      const draftChapters = again.project.chapters;
      const invalid = await put(`/api/dramas/${id}`, { chapters: draftChapters.map((chapter) => ({ ...chapter, h3Plan: chapter.h3Plan.map((shot) => ({ ...shot, h3Prompt: { ...shot.h3Prompt, summary: "" } })) })) });
      const rejected = await json(`/api/dramas/${id}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ step: "storyboard", chapterId: "plan-ch" }) }, 400);
      assert.equal(rejected.error.code, "drama_h3_plan_incomplete");
      assert.deepEqual((await json(`/api/dramas/${id}`)).project.shots, invalid.project.shots, "手动编辑出错不损坏已有镜头");
      assert.equal(control.calls, startCalls + 1);
      await put(`/api/dramas/${id}`, { chapters: draftChapters });
    });

    await t.test("增量单元逐项保存、恢复，旧项目与媒体保持兼容", async () => {
      const fresh = await json("/api/dramas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "增量剧", idea: "书店整理员发现遗失信件" }) }, 201);
      const route = `/api/dramas/${fresh.project.id}`;
      const generate = (body) => post(`${route}/generate`, { incremental: true, ...body });
      const reject = (body, status = 400) => json(`${route}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ incremental: true, ...body }) }, status);
      const diskProject = async () => JSON.parse(await fs.readFile(path.join(temp, "data", "drama-projects.json"), "utf8")).projects.find((project) => project.id === fresh.project.id);
      const partA = "甲".repeat(320) + "。";
      const partB = "乙".repeat(320) + "。";
      try {
        let calls = control.calls;
        control.reply = () => JSON.stringify({ title: "信件", premise: "整理员发现信件", synopsis: "整理员寻找信件主人" });
        const setup = await generate({ step: "novel", chapterCount: 2, style: "水彩", unitCursor: "" });
        assert.equal(control.calls, ++calls);
        assert.equal(setup.project.chapters.length, 0, "设定请求不生成章纲");
        assert.equal(setup.next.step, "chapters");
        assert.equal(setup.next.style, "水彩");
        assert.equal((await diskProject()).synopsis, "整理员寻找信件主人");
        assert.equal((await reject({ step: "novel", unitCursor: "" }, 409)).error.code, "drama_unit_cursor_stale");
        assert.equal(control.calls, calls);
        const resumedSetup = await generate({ step: "novel" });
        assert.equal(resumedSetup.next.step, "chapters");
        assert.equal(control.calls, calls, "恢复不重生成设定");

        control.reply = () => JSON.stringify({ seq: 1, title: "信件", outline: "目标：整理书架；阻碍：发现信封；变化：认出旧地址；章末钩子：听见门铃" });
        const first = await generate(setup.next);
        assert.equal(control.calls, ++calls);
        assert.equal(first.chapters.length, 1);
        assert.equal(first.next.step, "chapters");
        await put(route, { chapters: [{ ...first.chapters[0], content: "已有正文不能覆盖。", status: "written" }] });
        control.reply = () => JSON.stringify({ seq: 2, title: "来客", outline: "目标：寻找失主；阻碍：无人认领；变化：顾客提供线索；章末钩子：找到名字" });
        const second = await generate({ step: "chapters", chapterCount: 9 });
        assert.equal(control.calls, ++calls);
        assert.equal(second.chapters.length, 2, "恢复采用已保存的目标数量");
        assert.equal(second.chapters[0].content, "已有正文不能覆盖。");
        assert.equal(second.next, undefined);
        assert.equal(second.project.textGeneration.chapters.done, true);
        await generate({ step: "chapters", chapterCount: 2 });
        assert.equal(control.calls, calls, "章数已够不再请求模型");

        control.reply = () => partA;
        const partial = await generate({ step: "write", chapterId: "ch-2", targetWords: 800 });
        assert.equal(control.calls, ++calls);
        assert.equal(partial.chapter.content, partA);
        assert.equal(partial.chapter.status, "outlined");
        assert.equal(partial.chapter.writing.done, false);
        assert.equal((await diskProject()).chapters[1].writing.completedParts, 1);
        await put(route, { name: "用户改名", chapters: partial.project.chapters.map((chapter) => chapter.id === "ch-1" ? { ...chapter, title: "用户章名" } : chapter) });
        control.reply = () => "未完成的段落";
        assert.equal((await reject(partial.next, 502)).error.code, "drama_ai_bad_part");
        const afterPartFailure = (await json(route)).project;
        assert.equal(afterPartFailure.chapters[1].content, partA);
        assert.equal(afterPartFailure.chapters[1].writing.completedParts, 1);
        assert.equal(afterPartFailure.generationCheckpoint.cursor, partial.next.unitCursor);
        calls = control.calls;
        control.reply = () => partB;
        const written = await generate({ ...partial.next, targetWords: 6000 });
        assert.equal(control.calls, ++calls);
        assert.equal(written.chapter.content, `${partA}\n\n${partB}`);
        assert.deepEqual(written.chapter.writing, { targetWords: 800, completedParts: 2, totalParts: 2, done: true });
        assert.equal(written.project.name, "用户改名");
        assert.equal(written.project.chapters[0].title, "用户章名");
        assert.equal(written.next, undefined);
        assert.equal((await reject(partial.next, 409)).error.code, "drama_unit_cursor_stale");
        assert.equal(control.calls, calls);
        const resumedDone = await generate({ step: "write", chapterId: "ch-2", resume: true });
        assert.equal(resumedDone.chapter.content, written.chapter.content);
        assert.equal(control.calls, calls);

        control.reply = () => "不完整";
        const rewriteFailure = await reject({ step: "write", chapterId: "ch-1", targetWords: 800 }, 502);
        assert.equal(rewriteFailure.error.code, "drama_ai_bad_part");
        assert.equal((await json(route)).project.chapters[0].content, "已有正文不能覆盖。", "重写首段失败不清空旧文");
        calls = control.calls;

        control.reply = () => JSON.stringify({ done: false, kind: "characters", item: { id: "char-1", name: "整理员", prompt: "穿蓝色工作服的整理员" } });
        const asset1 = await generate({ step: "assets" });
        assert.equal(control.calls, ++calls);
        assert.equal(asset1.project.assets.characters.length, 1);
        assert.equal(asset1.next.step, "assets");
        assert.equal(asset1.project.textGeneration.assets.done, false);
        await put(route, { assets: { characters: asset1.assets.characters.map((asset) => ({ ...asset, storageKey: "img:kept" })) } });
        assert.equal((await reject(asset1.next, 502)).error.code, "drama_ai_bad_asset_unit");
        assert.equal((await json(route)).project.assets.characters.length, 1, "重复素材不得追加");
        assert.equal((await json(route)).project.assets.characters[0].storageKey, "img:kept");
        calls = control.calls;
        control.reply = () => JSON.stringify({ done: true, kind: "scenes", item: { id: "scene-1", name: "书店", prompt: "安静书店全景" } });
        const asset2 = await generate(asset1.next);
        assert.equal(control.calls, ++calls);
        assert.equal(asset2.project.assets.characters[0].storageKey, "img:kept");
        assert.equal(asset2.project.assets.scenes.length, 1);
        assert.equal(asset2.next, undefined);
        assert.equal(asset2.project.textGeneration.assets.done, true);
        await generate({ step: "assets" });
        assert.equal(control.calls, calls);

        const makeShot = (seq) => ({ title: `镜头${seq}`, positive: `整理员在书店的第${seq}个位置`, duration: 6, dialogue: "", refs: { characters: ["char-1"], scene: "scene-1", props: [] }, continuity: { openingState: `整理员在书架第${seq}格前，左侧日光照亮蓝色工作服`, closingState: `整理员完成第${seq}格的整理，仍在书架前，日光与蓝色工作服不变`, screenDirection: "整理员从左向右沿书架移动，机位在书架轴线南侧" }, h3Prompt: { ...H3, detailed_description: `Scene action ${seq}.` } });
        control.reply = () => JSON.stringify({ done: false, shots: [makeShot(1)] });
        const plan1 = await generate({ step: "h3plan", chapterId: "ch-2", targetShotCount: 2 });
        assert.equal(control.calls, ++calls);
        assert.equal(plan1.planned, 1);
        assert.equal(plan1.project.shots.length, 0, "部分草案不能提前落地分镜");
        assert.equal((await diskProject()).chapters[1].h3Generation.done, false);
        assert.deepEqual((await diskProject()).chapters[1].h3Plan[0].continuity, makeShot(1).continuity);
        for (const options of [{}, { legacy: true }, { incremental: false }]) {
          const blocked = await reject({ step: "storyboard", chapterId: "ch-2", ...options });
          assert.equal(blocked.error.code, "drama_h3_plan_incomplete");
        }
        assert.equal(control.calls, calls, "所有分镜入口拒绝未完成草案");
        control.reply = () => JSON.stringify({ done: false, shots: [{ ...makeShot(2), h3Prompt: {} }] });
        assert.equal((await reject(plan1.next, 502)).error.code, "drama_ai_bad_h3_plan");
        assert.equal((await json(route)).project.chapters[1].h3Plan.length, 1, "失败单元保留之前已保存的完整镜头");
        calls = control.calls;
        control.reply = () => JSON.stringify({ done: true, shots: [makeShot(2)] });
        const plan2 = await generate({ step: "h3plan", chapterId: "ch-2", targetShotCount: 10 });
        assert.equal(control.calls, ++calls);
        assert.equal(plan2.planned, 2);
        assert.equal(plan2.chapter.h3Generation.targetShotCount, 2);
        assert.equal(plan2.chapter.h3Plan[1].start, 6);
        assert.equal(plan2.next, undefined);
        await generate({ step: "h3plan", chapterId: "ch-2" });
        assert.equal(control.calls, calls);
        const board = await generate({ step: "storyboard", chapterId: "ch-2" });
        assert.equal(board.project.shots.length, 2);
        assert.deepEqual(board.project.shots.map((shot) => shot.continuity), [makeShot(1).continuity, makeShot(2).continuity]);
        assert.equal(control.calls, calls);

        await put(route, { shots: board.project.shots.map((shot) => ({ ...shot, h3Prompt: null, imageStorageKey: `img:${shot.id}` })) });
        control.reply = () => JSON.stringify({ prompts: [{ shotId: board.project.shots[0].id, ...H3 }] });
        const compiled1 = await generate({ step: "h3", chapterId: "ch-2" });
        assert.equal(control.calls, ++calls);
        assert.equal(compiled1.compiled, 1);
        assert.equal(compiled1.project.shots.filter((shot) => shot.h3Prompt).length, 1);
        assert.equal(compiled1.next.step, "h3");
        control.reply = () => JSON.stringify({ prompts: [{ shotId: board.project.shots[1].id, ...H3 }] });
        const compiled2 = await generate(compiled1.next);
        assert.equal(control.calls, ++calls);
        assert.equal(compiled2.next, undefined);
        assert.equal(compiled2.project.shots[0].imageStorageKey, `img:${board.project.shots[0].id}`);
        await generate({ step: "h3", chapterId: "ch-2" });
        assert.equal(control.calls, calls);
      } finally {
        delete control.reply;
      }
    });

    await t.test("H3 空增量完成确认落盘，不追加尾镜或改写已有正文和媒体", async () => {
      const created = await json("/api/dramas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "已拍完的章节", idea: "整理员归还信件" }) }, 201);
      const route = `/api/dramas/${created.project.id}`;
      const shot = {
        id: "draft-finished", chapterId: "ch-1", title: "归还信件", positive: "整理员在书店柜台归还信件", duration: 6,
        dialogue: "信件还给你。", speakerId: "S1", speakingCharacterId: "char-1",
        refs: { characters: ["char-1"], scene: "scene-1", props: [] },
        continuity: { openingState: "整理员站在柜台左侧，手持信件", closingState: "整理员在柜台左侧放下信件，双手收回", screenDirection: "整理员在左向右看，机位始终在柜台南侧" },
        h3Prompt: { ...H3, subject_definitions: "<Subject 1> 整理员", detailed_description: "[Shot 1] <Subject 1> (S1) says, <d>[Chinese]信件还给你。</d>" },
        imageStorageKey: "image:draft-kept", videoStorageKey: "video:draft-kept",
      };
      const before = (await put(route, {
        chapters: [{ id: "ch-1", seq: 1, outline: "整理员归还信件", content: "整理员说道：“信件还给你。”他放下信件，收回双手。", h3Plan: [shot], h3Generation: { done: false, targetShotCount: 8 } }],
        assets: { characters: [{ id: "char-1", name: "整理员", prompt: "蓝色工作服", storageKey: "image:character-kept" }], scenes: [{ id: "scene-1", name: "书店", prompt: "书店柜台", storageKey: "image:scene-kept" }] },
        shots: [{ ...shot, id: "shot-existing", status: "done", imageStorageKey: "image:shot-kept", videoStorageKey: "video:shot-kept" }],
        generationCheckpoint: { cursor: "before-h3-finish" },
      })).project;
      const input = { incremental: true, step: "h3plan", chapterId: "ch-1", unitCursor: before.generationCheckpoint.cursor };
      const calls = control.calls;
      try {
        control.reply = () => JSON.stringify({ shots: [], done: true });
        const completed = await post(`${route}/generate`, input);
        assert.equal(control.calls, calls + 1);
        assert.equal(completed.planned, 1, "剧情已完成时不为目标镜头数追加静止尾镜");
        assert.equal(completed.next, undefined);
        assert.deepEqual(completed.chapter, { ...before.chapters[0], h3Generation: { done: true, targetShotCount: 8 } });
        assert.deepEqual(completed.project.shots, before.shots);
        assert.deepEqual(completed.project.assets, before.assets);
        assert.ok(completed.project.generationCheckpoint.cursor);
        assert.notEqual(completed.project.generationCheckpoint.cursor, input.unitCursor);
        const disk = JSON.parse(await fs.readFile(path.join(temp, "data", "drama-projects.json"), "utf8")).projects.find((project) => project.id === created.project.id);
        assert.deepEqual(disk, completed.project, "完成标记与新检查点一同落盘");
        assert.deepEqual((await json(route)).project, completed.project);
        const stale = await json(`${route}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }, 409);
        assert.equal(stale.error.code, "drama_unit_cursor_stale");
        const again = await post(`${route}/generate`, { ...input, unitCursor: completed.project.generationCheckpoint.cursor });
        assert.equal(again.planned, 1);
        assert.equal(again.next, undefined);
        assert.deepEqual(again.project, completed.project);
        assert.equal(control.calls, calls + 1, "过期游标和已完成章节均不再调用模型");
      } finally {
        delete control.reply;
      }
    });

    await t.test("H3 空增量不能跳过初始计划、未完成标记或未覆盖内容", async (subtest) => {
      const shot = { id: "draft-1", title: "归还信件", positive: "整理员放下信件", duration: 6, dialogue: "", h3Prompt: H3 };
      for (const scenario of [
        { name: "初始空计划不能直接完成", shots: [], done: true },
        { name: "达到目标镜数仍不能接受 done=false 空数组", shots: [shot], done: false },
        { name: "已有草案缺少完整六段式不能完成", shots: [{ ...shot, h3Prompt: { ...H3, summary: "" } }], done: true },
        { name: "已有草案未覆盖正文对白不能完成", shots: [shot], done: true, content: "整理员说道：“信件还给你。”" },
      ]) {
        await subtest.test(scenario.name, async () => {
          const created = await json("/api/dramas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: scenario.name }) }, 201);
          const route = `/api/dramas/${created.project.id}`;
          const before = (await put(route, {
            chapters: [{ id: "ch-1", seq: 1, content: scenario.content || "整理员归还信件后离开书店。", h3Plan: scenario.shots, h3Generation: { done: false, targetShotCount: 1 } }],
            assets: { characters: [{ id: "char-1", name: "整理员", prompt: "蓝色工作服", storageKey: "image:kept" }] },
            shots: [{ ...shot, id: "shot-kept", chapterId: "ch-1", imageStorageKey: "image:shot-kept", videoStorageKey: "video:shot-kept" }],
            generationCheckpoint: { cursor: "before-h3-rejection" },
          })).project;
          const file = path.join(temp, "data", "drama-projects.json");
          const beforeDisk = await fs.readFile(file, "utf8");
          const calls = control.calls;
          try {
            control.reply = () => JSON.stringify({ shots: [], done: scenario.done });
            const rejected = await json(`${route}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ incremental: true, step: "h3plan", chapterId: "ch-1", unitCursor: before.generationCheckpoint.cursor }) }, 502);
            assert.equal(rejected.error.code, "drama_ai_bad_h3_plan");
            assert.ok(control.calls > calls, "不能仅凭达到目标镜数跳过模型确认");
            assert.deepEqual((await json(route)).project, before, "拒绝空单元不改写完成状态、正文、镜头或检查点");
            assert.equal(await fs.readFile(file, "utf8"), beforeDisk);
          } finally {
            delete control.reply;
          }
        });
      }
    });

    await t.test("显式 restart 恢复手动重排、设定重生成和素材复查，保留所有媒体", async () => {
      const created = await json("/api/dramas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "手动重生成", idea: "书店整理员寻找信件主人" }) }, 201);
      const route = `/api/dramas/${created.project.id}`;
      const generate = (body, expected = 200) => json(`${route}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ incremental: true, ...body }) }, expected);
      const original = (await put(route, {
        synopsis: "旧设定",
        chapters: [1, 2].map((seq) => ({ id: `custom-${seq}`, seq, title: `旧标题${seq}`, outline: `旧章纲${seq}`, content: `旧正文${seq}`, h3Plan: [{ id: `draft-${seq}`, positive: "旧草案", h3Prompt: H3, imageStorageKey: `draft-image:${seq}` }] })),
        assets: { scenes: [{ id: "scene-1", name: "书店", prompt: "安静书店", storageKey: "image:old" }] },
        shots: [{ id: "shot-old", chapterId: "custom-1", positive: "旧镜头", videoStorageKey: "video:old" }],
      })).project;
      const outline = (seq) => JSON.stringify({ seq, title: `新标题${seq}`, outline: "目标：寻找失主；阻碍：无人认领；变化：顾客提供线索；章末钩子：发现回信" });
      let calls = control.calls;
      try {
        control.reply = () => outline(1);
        await generate({ step: "chapters", chapterCount: 2 });
        assert.equal(control.calls, calls);
        const first = await generate({ step: "chapters", chapterCount: 2, restart: true });
        assert.equal(control.calls, ++calls);
        assert.deepEqual(first.project.textGeneration.chapters, { targetCount: 2, done: false, nextSeq: 2, rewrite: true });
        assert.equal(first.next.restart, undefined);
        assert.equal(first.chapters[0].title, "新标题1");
        assert.equal(first.chapters[0].content, "旧正文1");
        assert.deepEqual(first.chapters[0].h3Plan, original.chapters[0].h3Plan);
        assert.deepEqual(first.project.shots, original.shots);
        control.reply = () => outline(2);
        const second = await generate({ step: "chapters", chapterCount: 9 });
        assert.equal(control.calls, ++calls);
        assert.equal(second.chapters.length, 2);
        assert.equal(second.chapters[1].title, "新标题2");
        assert.equal(second.next, undefined);
        const beforeSetup = second.project;
        control.reply = () => JSON.stringify({ title: "模型剧名", premise: "书店来信", synopsis: "整理员按新线索找到失主" });
        const setup = await generate({ step: "novel", restart: true, chapterCount: 2 });
        assert.equal(control.calls, ++calls);
        assert.equal(setup.project.synopsis, "整理员按新线索找到失主");
        assert.deepEqual(setup.project.chapters, beforeSetup.chapters);
        assert.equal(setup.next.restart, true);
        const recoveredSetup = await generate({ step: "novel" });
        assert.equal(control.calls, calls);
        assert.equal(recoveredSetup.next.restart, undefined);
        control.reply = () => outline(1);
        const replan = await generate(setup.next);
        assert.equal(control.calls, ++calls);
        assert.equal(replan.next.restart, undefined);
        control.reply = () => outline(2);
        const finished = await generate(replan.next);
        assert.equal(control.calls, ++calls);
        assert.equal(finished.next, undefined);
        assert.equal(finished.chapters[0].id, "custom-1");
        assert.equal(finished.chapters[0].content, "旧正文1");
        assert.deepEqual(finished.project.shots, original.shots);

        const reset = await generate({ step: "assets", restart: true });
        assert.equal(control.calls, calls, "先持久化复查状态再提取素材");
        assert.deepEqual(reset.assets, original.assets);
        assert.deepEqual(reset.project.textGeneration.assets, { done: false, completedUnits: 0 });
        control.reply = () => JSON.stringify({ done: false, kind: "props", item: { id: "prop-new", name: "信封", prompt: "白色信封" } });
        const asset = await generate(reset.next);
        assert.equal(control.calls, ++calls);
        assert.equal(asset.assets.props.length, 1);
        assert.deepEqual(asset.assets.scenes, original.assets.scenes);
        control.reply = () => JSON.stringify({ done: true });
        const assetsDone = await generate({ step: "assets", restart: true });
        assert.equal(control.calls, ++calls, "partial 不会被再次 reset");
        assert.equal(assetsDone.next, undefined);
        assert.deepEqual(assetsDone.project.textGeneration.assets, { done: true, completedUnits: 2 });
        await generate({ step: "assets" });
        assert.equal(control.calls, calls);
        const resetAgain = await generate({ step: "assets", restart: true });
        assert.equal(control.calls, calls);
        assert.deepEqual(resetAgain.assets, assetsDone.assets);
        await generate(resetAgain.next);
        assert.equal(control.calls, ++calls);
      } finally {
        delete control.reply;
      }
    });

    await t.test("写盘失败经 HTTP 返回后仍保留旧正文，原游标重试不漏首段", async (subtest) => {
      const created = await json("/api/dramas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "写盘恢复", idea: "书店寻信" }) }, 201);
      const route = `/api/dramas/${created.project.id}`;
      const before = (await put(route, { chapters: [{ id: "ch-1", seq: 1, outline: "整理员寻找信件主人", content: "完整旧正文。" }], generationCheckpoint: { cursor: "saved-cursor" } })).project;
      const file = path.join(temp, "data", "drama-projects.json");
      const beforeDisk = await fs.readFile(file, "utf8");
      const rename = fs.rename;
      const failure = subtest.mock.method(fs, "rename", async (from, to) => {
        if (to === file) throw Object.assign(new Error("模拟磁盘空间不足"), { code: "ENOSPC" });
        return rename(from, to);
      });
      const request = { incremental: true, step: "write", chapterId: "ch-1", targetWords: 800, unitCursor: "saved-cursor" };
      const partA = "甲".repeat(320) + "。";
      const partB = "乙".repeat(320) + "。";
      const calls = control.calls;
      try {
        control.reply = () => partA;
        const failed = await json(`${route}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) }, 502);
        assert.equal(failed.error.code, "ENOSPC");
        assert.equal(control.calls, calls + 1);
        assert.deepEqual((await json(route)).project, before);
        assert.equal(await fs.readFile(file, "utf8"), beforeDisk);
        failure.mock.restore();
        const first = await post(`${route}/generate`, request);
        assert.equal(first.chapter.content, partA);
        assert.equal(first.chapter.writing.completedParts, 1);
        assert.notEqual(first.next.unitCursor, request.unitCursor);
        control.reply = () => partB;
        const second = await post(`${route}/generate`, first.next);
        assert.equal(control.calls, calls + 3);
        assert.equal(second.chapter.content, `${partA}\n\n${partB}`);
        assert.equal(second.chapter.writing.done, true);
      } finally {
        failure.mock.restore();
        delete control.reply;
      }
    });

    await t.test("模型等待时保留无关用户编辑，目标正文冲突返回409", async () => {
      const created = await json("/api/dramas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "并发编辑", idea: "书店寻信" }) }, 201);
      const route = `/api/dramas/${created.project.id}`;
      await put(route, { chapters: [{ id: "ch-1", seq: 1, outline: "寻找信件主人" }, { id: "ch-2", seq: 2, outline: "来客回信" }] });
      const generate = (body, expected = 200) => json(`${route}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ incremental: true, step: "write", chapterId: "ch-1", targetWords: 800, ...body }) }, expected);
      try {
        control.hold = true;
        control.reply = () => "丙".repeat(320) + "。";
        let submitted = new Promise((resolve) => { control.submitted = resolve; });
        const pending = generate({});
        await submitted;
        const during = (await json(route)).project;
        await put(route, { name: "用户最新名称", chapters: during.chapters.map((chapter) => ({ ...chapter, title: `用户标题${chapter.seq}` })), assets: { scenes: [{ id: "scene-1", name: "书店", prompt: "用户场景", storageKey: "img:during" }] }, shots: [{ id: "user-shot", chapterId: "ch-2", title: "用户镜头", positive: "用户镜头画面", videoStorageKey: "video:during" }] });
        control.release();
        const saved = await pending;
        assert.equal(saved.project.name, "用户最新名称");
        assert.equal(saved.chapter.title, "用户标题1");
        assert.equal(saved.project.chapters[1].title, "用户标题2");
        assert.equal(saved.project.assets.scenes[0].storageKey, "img:during");
        assert.equal(saved.project.shots[0].videoStorageKey, "video:during");

        control.reply = () => "丁".repeat(320) + "。";
        submitted = new Promise((resolve) => { control.submitted = resolve; });
        const conflicting = generate(saved.next, 409);
        await submitted;
        const before = (await json(route)).project;
        await put(route, { chapters: before.chapters.map((chapter) => chapter.id === "ch-1" ? { ...chapter, content: "用户刚刚修订了正文。" } : chapter) });
        control.release();
        assert.equal((await conflicting).error.code, "drama_generation_conflict");
        const after = (await json(route)).project;
        assert.equal(after.chapters[0].content, "用户刚刚修订了正文。");
        assert.equal(after.chapters[0].writing.completedParts, 1);
      } finally {
        control.release();
        control.hold = false;
        delete control.submitted;
        delete control.reply;
      }
    });

    await t.test("增量上限不伪造完成，旧草案和旧素材不被强制重生成", async () => {
      const created = await json("/api/dramas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "上限", idea: "书店寻信" }) }, 201);
      const route = `/api/dramas/${created.project.id}`;
      const shot = { title: "开场", positive: "书店", duration: 6, h3Prompt: H3 };
      const generate = (body, expected = 200) => json(`${route}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ incremental: true, ...body }) }, expected);
      const legacy = await put(route, { chapters: [{ id: "ch-1", seq: 1, outline: "书店开门", content: "正文。", h3Plan: [shot] }], assets: { scenes: [{ id: "scene-1", name: "书店", prompt: "安静书店", storageKey: "img:legacy" }] } });
      const calls = control.calls;
      assert.equal((await generate({ step: "h3plan", chapterId: "ch-1" })).planned, 1);
      assert.equal((await generate({ step: "assets" })).next, undefined);
      assert.equal((await generate({ step: "novel" })).next, undefined);
      assert.equal(control.calls, calls);
      await put(route, { textGeneration: { assets: { done: false, completedUnits: 100 } }, chapters: [{ ...legacy.project.chapters[0], h3Plan: Array.from({ length: 24 }, (_, index) => ({ ...shot, id: `draft-${index}`, seq: index + 1 })), h3Generation: { done: false, targetShotCount: 24 } }] });
      assert.equal((await generate({ step: "h3plan", chapterId: "ch-1" }, 400)).error.code, "drama_h3_plan_limit");
      assert.equal((await generate({ step: "assets" }, 400)).error.code, "drama_assets_limit");
      assert.equal(control.calls, calls);
      const after = (await json(route)).project;
      assert.equal(after.chapters[0].h3Generation.done, false);
      assert.equal(after.textGeneration.assets.done, false);
      assert.equal(after.assets.scenes[0].storageKey, "img:legacy");
    });

    // 走真实 HTTP 云端分支，验证解析后的章节落库和错误时不覆盖现有作品。
    let cloudCalls = 0;
    let cloudMode = "format-repair";
    const cloudServer = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        cloudCalls += 1;
        const request = JSON.parse(raw);
        assert.equal(request.model, "drama-cloud-fixture");
        assert.equal(request.stream, false);
        if (cloudMode === "html") {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<!DOCTYPE html><title>Not an API response</title>");
          return;
        }
        const content = cloudCalls === 1 ? "错误的非 JSON 正文" : '<think>{"chapters":[]}</think>\n```json\n{"title":"雾港","synopsis":"新的梗概","chapters":[{"seq":1,"title":"夜访","outline":"目标/阻碍/变化/钩子",},],}\n```';
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
      });
    });
    await new Promise((resolve) => cloudServer.listen(0, "127.0.0.1", resolve));
    try {
      const input = { step: "novel", engine: "cloud", cloud: { baseUrl: `http://127.0.0.1:${cloudServer.address().port}/v1`, apiKey: "fixture", model: "drama-cloud-fixture" } };
      const generated = await post(`/api/dramas/${id}/generate`, input);
      assert.equal(cloudCalls, 2);
      assert.equal(generated.project.chapters[0].title, "夜访");
      assert.equal(generated.project.synopsis, "新的梗概");
      assert.equal(generated.project.assets.characters[0].id, "char-1");
      const beforeFailure = (await json(`/api/dramas/${id}`)).project;
      cloudMode = "html";
      const failed = await json(`/api/dramas/${id}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }, 502);
      assert.equal(failed.error.code, "cloud_api_invalid_response");
      assert.equal(failed.error.details.responseKind, "text/html");
      assert.equal(cloudCalls, 3, "协议错误不得再次发起模型调用");
      assert.deepEqual((await json(`/api/dramas/${id}`)).project, beforeFailure);
      await t.test("云端协议错误也通过进度流保留诊断且只提交一次", async () => {
        const response = await fetch(`${base}/api/dramas/${id}/generate`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...input, stream: true }),
        });
        const events = (await response.text()).trim().split("\n").map(JSON.parse);
        assert.ok(events.some((event) => event.phase === "cloud_request"));
        assert.equal(events.at(-1).error.code, "cloud_api_invalid_response");
        assert.equal(events.at(-1).error.details.responseKind, "text/html");
        assert.equal(cloudCalls, 4);
        assert.deepEqual((await json(`/api/dramas/${id}`)).project, beforeFailure);
      });
    } finally {
      await new Promise((resolve) => cloudServer.close(resolve));
    }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (gateway) await stopGateway(gateway);
    await new Promise((resolve) => comfy.close(resolve));
    if (originalBootstrap === undefined) delete process.env.DISABLE_NODE_BOOTSTRAP;
    else process.env.DISABLE_NODE_BOOTSTRAP = originalBootstrap;
    await fs.rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
});
